import { randomUUID } from 'node:crypto';
import type {
  ClearSoftLandingResponse,
  CognitiveRuntimeSettings,
  PauseVacationResponse,
  PostponeReviewDueRequest,
  PostponeReviewDueResponse,
  ResumeVacationRequest,
  ResumeVacationResponse,
  ReviewFreezeStateView,
} from '@qiandu/shared';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import { withImmediateTransaction } from '../db/database.ts';
import { createJudgmentService } from './fsrs-judgment-kernel.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

const MS_PER_DAY = 86_400_000;
export const SOFT_LANDING_DAYS = 3;
export const MAX_SHIFT_DAYS = 365;

function addLocalDays(localDay: string, days: number): string {
  const base = Date.parse(`${localDay}T00:00:00.000Z`);
  return new Date(base + days * MS_PER_DAY).toISOString().slice(0, 10);
}

export function resolveFreezeState(
  settings: Pick<
    CognitiveRuntimeSettings,
    'dailyNew' | 'vacationPausedAt' | 'backlogSoftLandingUntilDay'
  >,
  localDay: string,
): ReviewFreezeStateView {
  const isSoftLandingActive =
    settings.vacationPausedAt === null &&
    settings.backlogSoftLandingUntilDay !== null &&
    localDay <= settings.backlogSoftLandingUntilDay;
  return {
    vacationPausedAt: settings.vacationPausedAt,
    backlogSoftLandingUntilDay: settings.backlogSoftLandingUntilDay,
    isSoftLandingActive,
    effectiveDailyNew:
      settings.vacationPausedAt !== null || isSoftLandingActive
        ? 0
        : settings.dailyNew,
    configuredDailyNew: settings.dailyNew,
  };
}

export function createReviewFreezeService(
  runtime: PrepRuntime,
  capabilities: CapabilitiesService,
) {
  const { db, clock } = runtime;
  const { timing } = createJudgmentService(runtime);

  function pauseVacation(note?: string): PauseVacationResponse {
    return withImmediateTransaction(db, () => {
      const current = capabilities.getCognitiveSettings();
      if (current.vacationPausedAt !== null) {
        sessionError(409, 'Vacation mode is already active.');
      }
      const nowIso = clock.toIsoString();
      db.prepare(
        'UPDATE runtime_settings SET vacation_paused_at = ?, updated_at = ? WHERE id = 1',
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO review_freeze_logs (id, action_kind, scope, book_id, shifted_days, affected_items, note, created_at)
         VALUES (?, 'pause_start', 'all', NULL, 0, 0, ?, ?)`,
      ).run(randomUUID(), note ?? null, nowIso);
      const { localDay } = timing({});
      const updated = capabilities.getCognitiveSettings();
      return {
        vacationPausedAt: nowIso,
        freezeState: resolveFreezeState(updated, localDay),
      };
    });
  }

  function resumeVacation(
    input: ResumeVacationRequest,
  ): ResumeVacationResponse {
    return withImmediateTransaction(db, () => {
      const current = capabilities.getCognitiveSettings();
      if (current.vacationPausedAt === null) {
        sessionError(409, 'Vacation mode is not active.');
      }
      const nowIso = clock.toIsoString();
      const nowMs = Date.parse(nowIso);
      const rawDays = Math.max(
        0,
        Math.round((nowMs - Date.parse(current.vacationPausedAt)) / MS_PER_DAY),
      );
      const shiftedDays = Math.min(MAX_SHIFT_DAYS, rawDays);
      let affectedItems = 0;

      if (shiftedDays > 0) {
        const shiftMs = shiftedDays * MS_PER_DAY;
        const rows = db
          .prepare(
            'SELECT id, due_at AS dueAt, postponed_until_at AS postponedUntilAt FROM review_items WHERE due_at IS NOT NULL',
          )
          .all() as Array<{
          id: string;
          dueAt: string;
          postponedUntilAt: string | null;
        }>;
        const update = db.prepare(
          'UPDATE review_items SET due_at = ?, postponed_until_at = ?, updated_at = ? WHERE id = ?',
        );
        for (const row of rows) {
          const nextDueAt = new Date(
            Date.parse(row.dueAt) + shiftMs,
          ).toISOString();
          const nextPostponedUntilAt =
            row.postponedUntilAt !== null && row.postponedUntilAt > nowIso
              ? new Date(
                  Date.parse(row.postponedUntilAt) + shiftMs,
                ).toISOString()
              : row.postponedUntilAt;
          update.run(nextDueAt, nextPostponedUntilAt, nowIso, row.id);
          affectedItems++;
        }
      }

      // Inclusive SOFT_LANDING_DAYS window: recovery day counts as day 1,
      // e.g. resuming on 2026-12-26 sets untilDay = 2026-12-28 (days 26, 27, 28).
      // Same-day pause & resume (shiftedDays === 0) skips soft landing.
      const backlogSoftLandingUntilDay =
        shiftedDays >= 1 && !input.clearSoftLanding
          ? addLocalDays(input.localDay, SOFT_LANDING_DAYS - 1)
          : null;

      db.prepare(
        'UPDATE runtime_settings SET vacation_paused_at = NULL, backlog_soft_landing_until_day = ?, updated_at = ? WHERE id = 1',
      ).run(backlogSoftLandingUntilDay, nowIso);
      db.prepare(
        `INSERT INTO review_freeze_logs (id, action_kind, scope, book_id, shifted_days, affected_items, note, created_at)
         VALUES (?, 'pause_resume', 'all', NULL, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        shiftedDays,
        affectedItems,
        input.note ?? null,
        nowIso,
      );

      const updated = capabilities.getCognitiveSettings();
      return {
        shiftedDays,
        affectedItems,
        backlogSoftLandingUntilDay,
        freezeState: resolveFreezeState(updated, input.localDay),
      };
    });
  }

  function clearSoftLanding(): ClearSoftLandingResponse {
    return withImmediateTransaction(db, () => {
      const current = capabilities.getCognitiveSettings();
      const cleared = current.backlogSoftLandingUntilDay !== null;
      if (cleared) {
        const nowIso = clock.toIsoString();
        db.prepare(
          'UPDATE runtime_settings SET backlog_soft_landing_until_day = NULL, updated_at = ? WHERE id = 1',
        ).run(nowIso);
      }
      const { localDay } = timing({});
      const updated = capabilities.getCognitiveSettings();
      return {
        cleared,
        freezeState: resolveFreezeState(updated, localDay),
      };
    });
  }

  function postponeDue(
    input: PostponeReviewDueRequest,
  ): PostponeReviewDueResponse {
    return withImmediateTransaction(db, () => {
      const book = db
        .prepare('SELECT id FROM books WHERE id = ? AND deleted_at IS NULL')
        .get(input.bookId);
      if (!book) {
        sessionError(404, 'Book not found.');
      }

      const uniqueObjectIds =
        input.scope === 'objects' ? [...new Set(input.objectIds ?? [])] : [];
      if (input.scope === 'objects') {
        if (!uniqueObjectIds.length) {
          sessionError(400, 'objectIds must be non-empty for scope=objects.');
        }
        const matched = Number(
          db
            .prepare(
              'SELECT count(*) AS n FROM knowledge_objects WHERE book_id = ? AND id IN (SELECT value FROM json_each(?))',
            )
            .get(input.bookId, JSON.stringify(uniqueObjectIds))!.n,
        );
        if (matched !== uniqueObjectIds.length) {
          sessionError(404, 'One or more knowledge objects not found in book.');
        }
      }

      const nowIso = clock.toIsoString();
      const postponedUntilMs = Date.parse(nowIso) + input.days * MS_PER_DAY;
      const postponedUntilAt = new Date(postponedUntilMs).toISOString();

      const rows = (
        input.scope === 'book'
          ? db
              .prepare(
                'SELECT id, due_at AS dueAt FROM review_items WHERE book_id = ? AND due_at IS NOT NULL',
              )
              .all(input.bookId)
          : db
              .prepare(
                'SELECT id, due_at AS dueAt FROM review_items WHERE book_id = ? AND due_at IS NOT NULL AND knowledge_object_id IN (SELECT value FROM json_each(?))',
              )
              .all(input.bookId, JSON.stringify(uniqueObjectIds))
      ) as Array<{ id: string; dueAt: string }>;

      const update = db.prepare(
        'UPDATE review_items SET due_at = ?, postponed_until_at = ?, updated_at = ? WHERE id = ?',
      );
      for (const row of rows) {
        const nextDueAt =
          Date.parse(row.dueAt) > postponedUntilMs
            ? row.dueAt
            : postponedUntilAt;
        update.run(nextDueAt, postponedUntilAt, nowIso, row.id);
      }

      db.prepare(
        `INSERT INTO review_freeze_logs (id, action_kind, scope, book_id, shifted_days, affected_items, note, created_at)
         VALUES (?, 'postpone_due', 'book', ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        input.bookId,
        input.days,
        rows.length,
        input.note ?? null,
        nowIso,
      );

      return {
        postponedUntilAt,
        affectedItems: rows.length,
      };
    });
  }

  return { pauseVacation, resumeVacation, clearSoftLanding, postponeDue };
}
