import { createHash, randomBytes } from 'node:crypto';
import {
  assertAnswerMode,
  type PreReadingStateResponse,
  type QuestionSnapshot,
  type SubmitPreReadingRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { createLearningSessionService } from './learning-session-service.ts';
import {
  activeBook,
  checkChapter,
  createReadingProgressService,
  sessionError,
  type SessionContext,
} from './reading-progress-service.ts';

interface PreparedQuestion {
  id: string;
  version: number;
  snapshot: QuestionSnapshot;
  existingAnswer?: string;
}

export function createPreReadingService(context: SessionContext) {
  const { db, clock } = context;
  const progress = createReadingProgressService(context);
  const sessions = createLearningSessionService(context);

  function preparedQuestions(
    bookId: string,
    chapterId: string,
  ): PreparedQuestion[] {
    const rows = db
      .prepare(
        `SELECT q.id,stem,question_version,answer_points_json,coverage_object_ids_json,evidence_anchors_json,
      (SELECT answer_text FROM learning_events WHERE book_id=q.book_id AND chapter_id=q.chapter_id
        AND event_type='pre_reading' AND question_id=q.id ORDER BY created_at DESC,rowid DESC LIMIT 1) AS guess
      FROM questions q JOIN book_chapters ch ON ch.id=q.chapter_id AND ch.book_id=q.book_id AND ${ACTIVE_CHAPTER_SQL}
      WHERE q.book_id=? AND q.chapter_id=? AND q.question_type='pre_reading' AND q.qc_status='passed'
      ORDER BY q.created_at, q.rowid`,
      )
      .all(bookId, chapterId);
    return rows.map((row) => ({
      id: String(row.id),
      version: Number(row.question_version),
      snapshot: {
        questionType: 'pre_reading',
        stem: String(row.stem),
        coverageObjectIds: JSON.parse(String(row.coverage_object_ids_json)),
        evidenceAnchors: JSON.parse(String(row.evidence_anchors_json)),
        answerPoints: JSON.parse(String(row.answer_points_json)),
      },
      existingAnswer: row.guess == null ? undefined : String(row.guess),
    }));
  }

  function getChapterPreReading(
    bookId: string,
    chapterId: string,
  ): PreReadingStateResponse {
    const book = activeBook(db, bookId);
    checkChapter(db, bookId, chapterId, 404);
    const state = progress.getProgress(bookId).chapterStates[chapterId];
    return {
      bookId,
      chapterId,
      bookGoal: book.reading_goal,
      chapterGoal: state?.chapterGoal ?? null,
      preReadingStatus: state?.preReadingStatus ?? 'not_started',
      questions: preparedQuestions(bookId, chapterId).map(
        ({ id, snapshot, existingAnswer }) => ({
          questionId: id,
          stem: snapshot.stem,
          evidenceAnchors: snapshot.evidenceAnchors,
          coverageObjectIds: snapshot.coverageObjectIds,
          existingAnswer,
        }),
      ),
    };
  }

  function submitChapterPreReading(
    bookId: string,
    chapterId: string,
    input: SubmitPreReadingRequest,
  ): PreReadingStateResponse {
    return withImmediateTransaction(db, () => {
      activeBook(db, bookId);
      checkChapter(db, bookId, chapterId, 404);
      if (!input.requestId.trim()) sessionError(400, 'Missing request ID.');
      const answers = input.answers ?? [];
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            bookId,
            chapterId,
            input.sessionId,
            input.action,
            input.chapterGoal,
            input.chapterGoal !== undefined,
            input.useBookGoal,
            input.localDay,
            input.tzOffset,
            answers.map((answer) => [answer.questionId, answer.answerText]),
          ]),
        )
        .digest('hex');
      const replay = db
        .prepare('SELECT payload_hash FROM learning_events WHERE request_id=?')
        .get(input.requestId);
      if (replay) {
        if (replay.payload_hash !== hash)
          sessionError(
            409,
            'Request ID already used for a different submission.',
          );
        return getChapterPreReading(bookId, chapterId);
      }
      const questions = preparedQuestions(bookId, chapterId);
      const skip = input.action === 'skip';
      const goalOnly =
        !skip &&
        !answers.length &&
        (input.chapterGoal !== undefined || input.useBookGoal === true);
      if (skip && answers.length)
        sessionError(422, 'Skipped questions cannot have answers.');
      if (
        skip &&
        questions.some((question) => question.existingAnswer !== undefined)
      )
        sessionError(
          409,
          'Cannot skip pre-reading after questions have been answered.',
        );
      if (
        !skip &&
        !goalOnly &&
        (!answers.length ||
          new Set(answers.map((answer) => answer.questionId)).size !==
            answers.length)
      )
        sessionError(
          422,
          'Provide at least one non-empty answer with unique question IDs.',
        );
      const entries = answers.map((answer) => {
        const question = questions.find(
          (item) => item.id === answer.questionId,
        );
        if (!question || !answer.answerText.trim())
          sessionError(422, 'Invalid question or empty answer.');
        if (question.existingAnswer !== undefined)
          sessionError(409, 'Question already answered.');
        return { question, text: answer.answerText };
      });
      const previous = progress.getProgress(bookId).chapterStates[chapterId];
      const chapterGoal = input.useBookGoal
        ? null
        : input.chapterGoal === undefined
          ? (previous?.chapterGoal ?? null)
          : input.chapterGoal?.trim() || null;
      const preReadingStatus = goalOnly
        ? (previous?.preReadingStatus ?? 'not_started')
        : skip
          ? 'skipped'
          : 'completed';
      progress.writeProgressInTx(bookId, {
        ...(!goalOnly && { currentChapterId: chapterId, lastStage: 'reading' }),
        chapterId,
        chapterState: { chapterGoal, preReadingStatus },
      });
      if (input.sessionId)
        sessions.writeSessionInTx(
          input.sessionId,
          goalOnly
            ? { chapterId }
            : {
                chapterId,
                stage: 'reading',
                resumePayload: { preReadingStatus },
              },
          bookId,
        );
      const now = clock.toIsoString();
      const offset = input.tzOffset ?? 0;
      const localDay =
        input.localDay ??
        new Date(Date.parse(now) + offset * 60000).toISOString().slice(0, 10);
      const insert =
        db.prepare(`INSERT INTO learning_events (id,book_id,chapter_id,session_id,event_type,trigger_reason,
        object_ids_json,question_id,question_snapshot_json,question_version,answer_text,answer_mode,state_write,
        model_suggested_rating,final_rating,request_id,payload_hash,started_at,submitted_at,created_at,local_day,tz_offset)
        VALUES (?,?,?,?,'pre_reading','manual',?,?,?,?,?,?,0,NULL,NULL,?,?,?,?,?,?,?)`);
      const events =
        skip || goalOnly ? [{ question: null, text: '' }] : entries;
      events.forEach(({ question, text }, index) => {
        const snapshot: QuestionSnapshot = question?.snapshot ?? {
          questionType: 'pre_reading',
          stem: '',
          answerPoints: [],
          coverageObjectIds: [],
          evidenceAnchors: [],
        };
        insert.run(
          `le_${randomBytes(16).toString('hex')}`,
          bookId,
          chapterId,
          input.sessionId ?? null,
          JSON.stringify(snapshot.coverageObjectIds),
          question?.id ?? null,
          JSON.stringify(snapshot),
          question?.version ?? 1,
          text,
          assertAnswerMode(goalOnly ? 'goal' : skip ? 'skipped' : 'free_text'),
          index === 0 ? input.requestId : null,
          hash,
          now,
          now,
          now,
          localDay,
          offset,
        );
      });
      return getChapterPreReading(bookId, chapterId);
    });
  }
  return { getChapterPreReading, submitChapterPreReading };
}
