import { sessionError } from './reading-progress-service.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { ReviewQuestion } from '@qiandu/shared';

export function createReviewLedger(db: DatabaseSync) {
  function expire(now: string) {
    db.prepare(
      `DELETE FROM review_reservations AS r WHERE consumed_at IS NULL AND EXISTS (
 SELECT 1 FROM review_leases l WHERE l.object_id=r.object_id AND l.session_id=r.session_id AND l.token=r.token AND l.expires_at<=?)`,
    ).run(now);
    db.prepare('DELETE FROM review_leases WHERE expires_at<=?').run(now);
  }
  function balance(day: string, dailyNew: number, dailyTotal: number) {
    const row = db
      .prepare(
        `SELECT count(*) FILTER (WHERE kind='new') AS added,count(*) FILTER (WHERE kind='total') AS total FROM review_reservations WHERE local_day=?`,
      )
      .get(day)!;
    return {
      remainingNew: Math.max(0, dailyNew - Number(row.added)),
      remainingTotal: Math.max(0, dailyTotal - Number(row.total)),
    };
  }
  function reserve(
    sessionId: string,
    question: ReviewQuestion,
    newIds: Set<string>,
  ) {
    const { bookId, leaseToken, localDay, leaseExpiresAt } = question;
    const lease = db.prepare(
      `INSERT INTO review_leases(book_id,object_id,session_id,token,expires_at,state_version,item_version) VALUES (?,?,?,?,?,?,?)`,
    );
    const reservePoint = db.prepare(
      `INSERT INTO review_reservations(book_id,object_id,local_day,kind,session_id,token) VALUES (?,?,?,?,?,?)`,
    );
    for (const { objectId, stateVersion, itemVersion } of question.coverage) {
      lease.run(
        bookId,
        objectId,
        sessionId,
        leaseToken,
        leaseExpiresAt,
        stateVersion,
        itemVersion,
      );
      reservePoint.run(
        bookId,
        objectId,
        localDay,
        'total',
        sessionId,
        leaseToken,
      );
      if (newIds.has(objectId))
        reservePoint.run(
          bookId,
          objectId,
          localDay,
          'new',
          sessionId,
          leaseToken,
        );
    }
  }
  function release(id: string, token: string) {
    db.prepare(
      'DELETE FROM review_reservations WHERE session_id=? AND token=? AND consumed_at IS NULL',
    ).run(id, token);
    db.prepare('DELETE FROM review_leases WHERE session_id=? AND token=?').run(
      id,
      token,
    );
  }
  function consume(
    id: string,
    question: ReviewQuestion,
    now: string,
    day: string,
  ) {
    expire(now);
    const result = db
      .prepare(
        'UPDATE review_reservations SET consumed_at=? WHERE session_id=? AND token=? AND consumed_at IS NULL',
      )
      .run(now, id, question.leaseToken);
    if (Number(result.changes) === 0) {
      const bookId = question.bookId;
      const quota = db
        .prepare(
          'SELECT daily_new AS dailyNew,daily_total AS dailyTotal FROM runtime_settings WHERE id=1',
        )
        .get() as { dailyNew: number; dailyTotal: number };
      const counts = db
        .prepare(
          `SELECT count(*) FILTER (WHERE kind='new') AS added,count(*) FILTER (WHERE kind='total') AS total FROM review_reservations WHERE local_day=?`,
        )
        .get(day) as { added: number; total: number };
      const existing = db.prepare(
        'SELECT 1 AS held FROM review_reservations WHERE local_day=? AND object_id=? AND kind=?',
      );
      const unreserved = question.coverage.filter(
        (point) => !existing.get(day, point.objectId, 'total'),
      );
      if (
        Number(counts.total) + unreserved.length > quota.dailyTotal ||
        Number(counts.added) +
          question.coverage.filter(
            (point) => point.isNew && !existing.get(day, point.objectId, 'new'),
          ).length >
          quota.dailyNew
      )
        sessionError(409, 'Review quota is no longer available.');
      for (const point of question.coverage) {
        if (existing.get(day, point.objectId, 'total')) {
          const kinds = point.isNew ? ['total', 'new'] : ['total'];
          const transfer = db.prepare(
            'UPDATE review_reservations SET session_id=?,token=?,consumed_at=? WHERE local_day=? AND object_id=? AND kind=? AND consumed_at IS NULL',
          );
          for (const kind of kinds)
            transfer.run(
              id,
              question.leaseToken,
              now,
              day,
              point.objectId,
              kind,
            );
          continue;
        }
        db.prepare(
          'INSERT INTO review_reservations(book_id,object_id,local_day,kind,session_id,token,consumed_at) VALUES (?,?,?,?,?,?,?)',
        ).run(
          bookId,
          point.objectId,
          day,
          'total',
          id,
          question.leaseToken,
          now,
        );
        if (point.isNew)
          db.prepare(
            'INSERT INTO review_reservations(book_id,object_id,local_day,kind,session_id,token,consumed_at) VALUES (?,?,?,?,?,?,?)',
          ).run(
            bookId,
            point.objectId,
            day,
            'new',
            id,
            question.leaseToken,
            now,
          );
      }
    }
    release(id, question.leaseToken);
  }
  return { expire, balance, reserve, release, consume };
}
