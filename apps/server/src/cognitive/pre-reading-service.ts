import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  assertAnswerMode,
  normalizeAnswerMode,
  type PreReadingMapView,
  type PreReadingStanceAnswer,
  type PreReadingStanceKey,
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

const STANCE_KEYS = new Set<string>(['A', 'B', 'C']);

function parseStancePayload(
  raw: string,
): { stanceKey: PreReadingStanceKey; reason: string } | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.stanceKey !== 'string' ||
      !STANCE_KEYS.has(record.stanceKey)
    )
      return null;
    const reason = typeof record.reason === 'string' ? record.reason : '';
    return { stanceKey: record.stanceKey as PreReadingStanceKey, reason };
  } catch {
    return null;
  }
}

export function parsePreReadingMap(raw: unknown): PreReadingMapView | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).schemaVer !== 1 ||
      !Array.isArray((parsed as Record<string, unknown>).questions)
    ) {
      console.warn('[pre-reading] invalid pre_reading_map_json shape');
      return null;
    }
    return parsed as PreReadingMapView;
  } catch (error) {
    console.warn('[pre-reading] failed to parse pre_reading_map_json', error);
    return null;
  }
}

function readPreReadingMap(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): PreReadingMapView | null {
  const row = db
    .prepare(
      'SELECT pre_reading_map_json FROM chapter_prep_states WHERE book_id=? AND chapter_id=?',
    )
    .get(bookId, chapterId) as { pre_reading_map_json?: unknown } | undefined;
  return parsePreReadingMap(row?.pre_reading_map_json);
}

function readLatestStanceAnswer(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): PreReadingStanceAnswer | null {
  const row = db
    .prepare(
      `SELECT answer_text, created_at FROM learning_events
       WHERE book_id=? AND chapter_id=? AND event_type='pre_reading' AND answer_mode='stance_choice'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(bookId, chapterId) as
    { answer_text?: unknown; created_at?: unknown } | undefined;
  if (!row || typeof row.answer_text !== 'string') return null;
  const parsed = parseStancePayload(row.answer_text);
  if (!parsed) return null;
  return {
    stanceKey: parsed.stanceKey,
    reason: parsed.reason,
    answeredAt: String(row.created_at),
  };
}

/**
 * 本章读后是否自动免去 `reclaim`（服务端唯一实现，供读前与读后共用）。
 * 豁免条件：无任何非空 `free_text` 读前事件，且最近一条 `stance_choice` 事件不存在
 * 或为 `stanceKey === 'C'` 且理由为空。
 */
export function isReclaimExempt(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): boolean {
  const rows = db
    .prepare(
      `SELECT answer_mode, answer_text FROM learning_events
       WHERE book_id=? AND chapter_id=? AND event_type='pre_reading'
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(bookId, chapterId) as Array<{
    answer_mode: string;
    answer_text: string;
  }>;
  let latestStance: { answer_text: string } | undefined;
  for (const row of rows) {
    const mode = normalizeAnswerMode(String(row.answer_mode));
    if (mode === 'free_text' && String(row.answer_text ?? '').trim() !== '')
      return false;
    if (!latestStance && mode === 'stance_choice') latestStance = row;
  }
  if (!latestStance) return true;
  const parsed = parseStancePayload(String(latestStance.answer_text ?? ''));
  return Boolean(
    parsed && parsed.stanceKey === 'C' && parsed.reason.trim() === '',
  );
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
        AND event_type='pre_reading' AND question_id=q.id AND answer_mode != 'stance_choice'
        ORDER BY created_at DESC,rowid DESC LIMIT 1) AS guess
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
      map: readPreReadingMap(db, bookId, chapterId),
      stanceAnswer: readLatestStanceAnswer(db, bookId, chapterId),
      reclaimExempt: isReclaimExempt(db, bookId, chapterId),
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
            [input.stance?.key ?? null, input.stance?.reason ?? null],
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
      const isStance = input.action === 'stance';
      const skip = input.action === 'skip';
      const goalOnly =
        input.action === 'submit' &&
        !answers.length &&
        (input.chapterGoal !== undefined || input.useBookGoal === true);
      if (isStance) {
        if (answers.length)
          sessionError(422, 'Stance submission cannot include answers.');
        if (!input.stance) sessionError(422, 'Missing stance selection.');
      }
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
        !isStance &&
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
      const entries = isStance
        ? []
        : answers.map((answer) => {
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
      if (isStance && input.stance) {
        const map = readPreReadingMap(db, bookId, chapterId);
        const snapshot: QuestionSnapshot = {
          questionType: 'pre_reading',
          stem: map?.stance?.stem ?? '',
          answerPoints: [],
          coverageObjectIds: [],
          evidenceAnchors: [],
        };
        insert.run(
          `le_${randomBytes(16).toString('hex')}`,
          bookId,
          chapterId,
          input.sessionId ?? null,
          '[]',
          null,
          JSON.stringify(snapshot),
          1,
          JSON.stringify({
            stanceKey: input.stance.key,
            reason: input.stance.reason?.trim() ?? '',
          }),
          assertAnswerMode('stance_choice'),
          input.requestId,
          hash,
          now,
          now,
          now,
          localDay,
          offset,
        );
        return getChapterPreReading(bookId, chapterId);
      }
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
