import { randomBytes } from 'node:crypto';
import type {
  LearningSessionRecord,
  StartLearningSessionRequest,
  UpdateLearningSessionRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  activeBook,
  checkChapter,
  sessionError,
  type SessionContext,
} from './reading-progress-service.ts';

const selectSession = `SELECT ls.id, ls.book_id AS bookId, ls.chapter_id AS chapterId, ls.mode, ls.stage, ls.status,
  ls.resume_payload_json AS resumePayload, ls.started_at AS startedAt, ls.updated_at AS updatedAt, ls.closed_at AS closedAt
  FROM learning_sessions ls JOIN books ON books.id=ls.book_id WHERE books.deleted_at IS NULL`;

export function createLearningSessionService({ db, clock }: SessionContext) {
  function readSession(
    filter: string,
    id: string,
  ): LearningSessionRecord | null {
    const row = db.prepare(`${selectSession} AND ${filter}`).get(id) as
      | (Omit<LearningSessionRecord, 'resumePayload'> & {
          resumePayload: string | null;
        })
      | undefined;
    return row
      ? {
          ...row,
          resumePayload: row.resumePayload
            ? JSON.parse(row.resumePayload)
            : null,
        }
      : null;
  }

  function getActiveSession(bookId: string) {
    activeBook(db, bookId);
    return readSession(
      "ls.book_id=? AND ls.status='active' ORDER BY ls.updated_at DESC, ls.rowid DESC LIMIT 1",
      bookId,
    );
  }

  function writeSessionInTx(
    sessionId: string,
    input: UpdateLearningSessionRequest,
    expectedBookId?: string,
  ) {
    const current = readSession('ls.id=?', sessionId);
    if (!current) sessionError(404, 'Session not found.');
    if (expectedBookId && current.bookId !== expectedBookId)
      sessionError(422, 'Session belongs to another book.');
    if (current.status === 'closed')
      sessionError(409, 'Session already closed.');
    checkChapter(db, current.bookId, input.chapterId);
    const now = clock.toIsoString();
    const chapterId =
      input.chapterId === undefined ? current.chapterId : input.chapterId;
    const payload =
      input.resumePayload === undefined
        ? chapterId === current.chapterId
          ? current.resumePayload
          : null
        : input.resumePayload;
    const next: LearningSessionRecord = {
      ...current,
      chapterId,
      stage: input.stage ?? current.stage,
      resumePayload: payload,
      status: input.close ? 'closed' : 'active',
      updatedAt: now,
      closedAt: input.close ? now : null,
    };
    db.prepare(
      `UPDATE learning_sessions SET chapter_id=?,stage=?,resume_payload_json=?,status=?,updated_at=?,closed_at=? WHERE id=?`,
    ).run(
      chapterId,
      next.stage,
      payload ? JSON.stringify(payload) : null,
      next.status,
      now,
      next.closedAt,
      sessionId,
    );
    return next;
  }

  function startOrResumeSessionInTx(
    input: StartLearningSessionRequest & { bookId: string },
  ): LearningSessionRecord {
    if (!db.isTransaction) throw new Error('Expected a session transaction.');
    const { bookId, stage, chapterId = null, resumePayload = null } = input;
    const book = activeBook(db, bookId);
    checkChapter(db, bookId, chapterId);
    const current = getActiveSession(bookId);
    if (current) return writeSessionInTx(current.id, input);
    const id = `ls_${randomBytes(16).toString('hex')}`;
    const now = clock.toIsoString();
    const mode = input.mode ?? book.reading_mode;
    db.prepare(
      `INSERT INTO learning_sessions (id,book_id,chapter_id,mode,stage,resume_payload_json,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      bookId,
      chapterId,
      mode,
      stage,
      resumePayload ? JSON.stringify(resumePayload) : null,
      now,
      now,
    );
    return {
      id,
      bookId,
      chapterId,
      mode,
      stage,
      resumePayload,
      status: 'active',
      startedAt: now,
      updatedAt: now,
      closedAt: null,
    };
  }
  return {
    getActiveSession,
    startOrResumeSessionInTx,
    startOrResumeSession: (
      input: StartLearningSessionRequest & { bookId: string },
    ) => withImmediateTransaction(db, () => startOrResumeSessionInTx(input)),
    writeSessionInTx,
    updateOrCloseSession: (id: string, input: UpdateLearningSessionRequest) =>
      withImmediateTransaction(db, () => writeSessionInTx(id, input)),
  };
}
