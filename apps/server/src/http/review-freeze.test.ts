import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COGNITIVE_API_ROUTES,
  REVIEW_API_ROUTES,
  createInitialFsrsCardState,
  createManualClock,
  scheduleFsrsReview,
  type ClearSoftLandingResponse,
  type CognitiveRuntimeSettings,
  type NextReviewQuestionResponse,
  type PauseVacationResponse,
  type PostponeReviewDueResponse,
  type ResumeVacationResponse,
  type ReviewQueueSummaryResponse,
  type ReviewSessionResponse,
} from '@qiandu/shared';
import { startLlmUpstreamStub } from '../../../../scripts/lib/e2e-stubs.ts';
import {
  MAX_SHIFT_DAYS,
  SOFT_LANDING_DAYS,
} from '../cognitive/review-freeze-service.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(initialIso = '2026-12-10T02:00:00.000Z') {
  const root = mkdtempSync(join(tmpdir(), 'review-freeze-'));
  const clock = createManualClock(initialIso);
  const server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    purgeSweepIntervalMs: 0,
  });
  cleanup.push(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const db = server.getDatabase()!.db;

  async function request<T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' = 'GET',
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const response = await fetch(`${url}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await response.json()) as T;
    return { status: response.status, data };
  }

  function seedBookAndObject(opts: {
    bookId: string;
    chapterId?: string;
    objectId: string;
    status: 'judged' | 'scheduled';
    dueAt: string;
    judgedDay?: string;
    withReviewHistory?: boolean;
    postponedUntilAt?: string | null;
    statement?: string;
  }) {
    const nowIso = clock.toIsoString();
    const chapterId = opts.chapterId ?? `${opts.bookId}-ch1`;
    db.prepare(
      `INSERT OR IGNORE INTO books(id, file_hash, title, reading_mode, allow_outbound_content, original_filename, file_size_bytes, original_pdf_path, created_at, updated_at)
       VALUES (?, ?, ?, 'cognitive', 1, 'test.pdf', 100, 'books/test.pdf', ?, ?)`,
    ).run(
      opts.bookId,
      `sha-${opts.bookId}`,
      `Book ${opts.bookId}`,
      nowIso,
      nowIso,
    );
    db.prepare(
      `INSERT OR IGNORE INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
       VALUES (?, ?, 0, '第一章', 1, 5, '1', '5', 'outline', 1, ?)`,
    ).run(chapterId, opts.bookId, nowIso);
    db.prepare(
      `INSERT OR IGNORE INTO book_pages(book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
       VALUES (?, 1, 'native', '1', '原文依据。', '[]', 1, 5, ?)`,
    ).run(opts.bookId, nowIso);
    db.prepare(
      `INSERT INTO knowledge_objects(id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'claim', ?, ?, ?, 1, 0, 3, ?, ?)`,
    ).run(
      opts.objectId,
      opts.bookId,
      chapterId,
      opts.statement ?? `Statement ${opts.objectId}`,
      JSON.stringify([{ physicalPage: 1, quote: '原文依据。' }]),
      opts.status,
      nowIso,
      nowIso,
    );
    const baseState = createInitialFsrsCardState('2026-12-01T00:00:00.000Z');
    const fsrsState = scheduleFsrsReview({
      state: baseState,
      rating: 'again',
      targetRetention: 0.8,
      nowIso: '2026-12-01T08:00:00.000Z',
    }).after;
    const itemId = `item-${opts.objectId}`;
    db.prepare(
      `INSERT INTO review_items(id, book_id, knowledge_object_id, fsrs_state_json, last_judged_local_day, due_at, postponed_until_at, last_verdict, last_rating, consecutive_easy, is_stabilized, first_reviewed_at, state_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 7, ?, ?)`,
    ).run(
      itemId,
      opts.bookId,
      opts.objectId,
      JSON.stringify(fsrsState),
      opts.judgedDay ?? '2026-12-05',
      opts.dueAt,
      opts.postponedUntilAt ?? null,
      opts.withReviewHistory ? 'missed' : 'partial',
      opts.withReviewHistory ? 'again' : 'hard',
      opts.withReviewHistory ? '2026-12-01T08:00:00.000Z' : null,
      nowIso,
      nowIso,
    );
    return { itemId, fsrsStateJson: JSON.stringify(fsrsState) };
  }

  async function enableReviewModel() {
    const secret = randomUUID();
    const upstream = await startLlmUpstreamStub(secret, () => ({}));
    cleanup.push(() => upstream.close());
    await request('/v1/providers', 'POST', {
      id: 'local',
      kind: 'http',
      displayName: 'Loop',
      baseUrl: upstream.baseUrl,
      defaultProtocol: 'openai-chat',
      apiKey: secret,
    });
    await request('/v1/models', 'POST', {
      providerId: 'local',
      modelId: 'memory',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      tier: 'standard',
    });
  }

  return { clock, db, url, request, seedBookAndObject, enableReviewModel };
}

describe('review freeze (vacation pause, postpone, soft landing)', () => {
  it('exposes vacationPausedAt and backlogSoftLandingUntilDay read-only and preserves them across PATCH /v1/settings/cognitive', async () => {
    const { db, request } = await setup();
    const initial = await request<CognitiveRuntimeSettings>(
      COGNITIVE_API_ROUTES.settings,
    );
    expect(initial.status).toBe(200);
    expect(initial.data.vacationPausedAt).toBeNull();
    expect(initial.data.backlogSoftLandingUntilDay).toBeNull();

    db.prepare(
      'UPDATE runtime_settings SET vacation_paused_at = ?, backlog_soft_landing_until_day = ? WHERE id = 1',
    ).run('2026-12-10T01:00:00.000Z', '2026-12-15');

    const rejected1 = await request(COGNITIVE_API_ROUTES.settings, 'PATCH', {
      vacationPausedAt: null,
    });
    expect(rejected1.status).toBe(400);
    const rejected2 = await request(COGNITIVE_API_ROUTES.settings, 'PATCH', {
      backlogSoftLandingUntilDay: null,
    });
    expect(rejected2.status).toBe(400);

    const patched = await request<CognitiveRuntimeSettings>(
      COGNITIVE_API_ROUTES.settings,
      'PATCH',
      { dailyNew: 12 },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.dailyNew).toBe(12);
    expect(patched.data.vacationPausedAt).toBe('2026-12-10T01:00:00.000Z');
    expect(patched.data.backlogSoftLandingUntilDay).toBe('2026-12-15');
  });

  it('pauses, shifts due_at after 5 days, postpones by book for 7 days, and keeps fsrs_state_json, last_verdict, last_rating, state_version byte-identical with zero new review_logs', async () => {
    const { clock, db, request, seedBookAndObject } = await setup(
      '2026-12-10T02:00:00.000Z',
    );
    const a = seedBookAndObject({
      bookId: 'book-a',
      objectId: 'obj-a1',
      status: 'scheduled',
      dueAt: '2026-12-09T10:00:00.000Z',
      withReviewHistory: true,
    });
    const b = seedBookAndObject({
      bookId: 'book-b',
      objectId: 'obj-b1',
      status: 'scheduled',
      dueAt: '2026-12-12T10:00:00.000Z',
      withReviewHistory: true,
    });

    const snapshotStmt = db.prepare(
      'SELECT id, due_at, postponed_until_at, fsrs_state_json, last_verdict, last_rating, state_version FROM review_items ORDER BY id',
    );
    const beforeRows = snapshotStmt.all() as Array<Record<string, unknown>>;
    const beforeLogs = Number(
      db.prepare('SELECT count(*) AS n FROM review_logs').get()!.n,
    );

    // Resume before pause -> 409
    const resumeNotActive = await request(
      REVIEW_API_ROUTES.vacationResume,
      'POST',
      { localDay: '2026-12-10', tzOffsetMinutes: 0 },
    );
    expect(resumeNotActive.status).toBe(409);

    // Pause vacation
    const paused = await request<PauseVacationResponse>(
      REVIEW_API_ROUTES.vacationPause,
      'POST',
      { note: 'trip' },
    );
    expect(paused.status).toBe(200);
    expect(paused.data.vacationPausedAt).toBe('2026-12-10T02:00:00.000Z');
    expect(paused.data.freezeState.vacationPausedAt).toBe(
      '2026-12-10T02:00:00.000Z',
    );
    expect(paused.data.freezeState.effectiveDailyNew).toBe(0);

    // Duplicate pause -> 409
    const dupPause = await request(REVIEW_API_ROUTES.vacationPause, 'POST', {});
    expect(dupPause.status).toBe(409);

    // Advance clock 5 days and resume
    clock.set('2026-12-15T02:00:00.000Z');
    const resumed = await request<ResumeVacationResponse>(
      REVIEW_API_ROUTES.vacationResume,
      'POST',
      { localDay: '2026-12-15', tzOffsetMinutes: 0, note: 'back' },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.data.shiftedDays).toBe(5);
    expect(resumed.data.affectedItems).toBe(2);
    // Inclusive 3 days (SOFT_LANDING_DAYS = 3): 2026-12-15, 16, 17
    expect(SOFT_LANDING_DAYS).toBe(3);
    expect(MAX_SHIFT_DAYS).toBe(365);
    expect(resumed.data.backlogSoftLandingUntilDay).toBe('2026-12-17');
    expect(resumed.data.freezeState.isSoftLandingActive).toBe(true);
    expect(resumed.data.freezeState.effectiveDailyNew).toBe(0);

    // Verify due_at shifted by 5 days
    const afterResumeA = db
      .prepare('SELECT due_at FROM review_items WHERE id = ?')
      .get(a.itemId)!;
    const afterResumeB = db
      .prepare('SELECT due_at FROM review_items WHERE id = ?')
      .get(b.itemId)!;
    expect(afterResumeA.due_at).toBe('2026-12-14T10:00:00.000Z');
    expect(afterResumeB.due_at).toBe('2026-12-17T10:00:00.000Z');

    // Postpone book-a by 7 days
    const postponed = await request<PostponeReviewDueResponse>(
      REVIEW_API_ROUTES.postponeDue,
      'POST',
      {
        scope: 'book',
        bookId: 'book-a',
        days: 7,
        localDay: '2026-12-15',
        tzOffsetMinutes: 0,
        note: 'defer book-a',
      },
    );
    expect(postponed.status).toBe(200);
    expect(postponed.data.postponedUntilAt).toBe('2026-12-22T02:00:00.000Z');
    expect(postponed.data.affectedItems).toBe(1);

    const afterPostponeA = db
      .prepare(
        'SELECT due_at, postponed_until_at FROM review_items WHERE id = ?',
      )
      .get(a.itemId)!;
    expect(afterPostponeA.due_at).toBe('2026-12-22T02:00:00.000Z');
    expect(afterPostponeA.postponed_until_at).toBe('2026-12-22T02:00:00.000Z');

    // book-b untouched by book-a postpone
    const afterPostponeB = db
      .prepare(
        'SELECT due_at, postponed_until_at FROM review_items WHERE id = ?',
      )
      .get(b.itemId)!;
    expect(afterPostponeB.due_at).toBe('2026-12-17T10:00:00.000Z');
    expect(afterPostponeB.postponed_until_at).toBeNull();

    // Byte-level invariance on fsrs_state_json, last_verdict, last_rating, state_version
    const afterRows = snapshotStmt.all() as Array<Record<string, unknown>>;
    expect(afterRows.length).toBe(beforeRows.length);
    for (let i = 0; i < beforeRows.length; i++) {
      expect(afterRows[i]!.fsrs_state_json).toBe(
        beforeRows[i]!.fsrs_state_json,
      );
      expect(afterRows[i]!.last_verdict).toBe(beforeRows[i]!.last_verdict);
      expect(afterRows[i]!.last_rating).toBe(beforeRows[i]!.last_rating);
      expect(afterRows[i]!.state_version).toBe(beforeRows[i]!.state_version);
    }

    // Zero new review_logs
    const afterLogs = Number(
      db.prepare('SELECT count(*) AS n FROM review_logs').get()!.n,
    );
    expect(afterLogs).toBe(beforeLogs);

    // Exactly 3 audit rows in review_freeze_logs
    const freezeLogs = db
      .prepare(
        'SELECT action_kind, scope, book_id, shifted_days, affected_items, note FROM review_freeze_logs ORDER BY created_at, rowid',
      )
      .all();
    expect(freezeLogs).toEqual([
      {
        action_kind: 'pause_start',
        scope: 'all',
        book_id: null,
        shifted_days: 0,
        affected_items: 0,
        note: 'trip',
      },
      {
        action_kind: 'pause_resume',
        scope: 'all',
        book_id: null,
        shifted_days: 5,
        affected_items: 2,
        note: 'back',
      },
      {
        action_kind: 'postpone_due',
        scope: 'book',
        book_id: 'book-a',
        shifted_days: 7,
        affected_items: 1,
        note: 'defer book-a',
      },
    ]);
  });

  it('caps shifted_days at 365 when resuming after 500 days and skips soft landing when paused/resumed same day', async () => {
    const { clock, db, request, seedBookAndObject } = await setup(
      '2026-12-10T02:00:00.000Z',
    );
    const item = seedBookAndObject({
      bookId: 'book-cap',
      objectId: 'obj-cap',
      status: 'scheduled',
      dueAt: '2026-12-10T00:00:00.000Z',
      withReviewHistory: true,
    });

    // Same-day pause & resume: shiftedDays = 0, no soft landing
    expect(
      (await request(REVIEW_API_ROUTES.vacationPause, 'POST', {})).status,
    ).toBe(200);
    clock.set('2026-12-10T04:00:00.000Z');
    const sameDay = await request<ResumeVacationResponse>(
      REVIEW_API_ROUTES.vacationResume,
      'POST',
      { localDay: '2026-12-10', tzOffsetMinutes: 0 },
    );
    expect(sameDay.status).toBe(200);
    expect(sameDay.data.shiftedDays).toBe(0);
    expect(sameDay.data.affectedItems).toBe(0);
    expect(sameDay.data.backlogSoftLandingUntilDay).toBeNull();
    expect(sameDay.data.freezeState.isSoftLandingActive).toBe(false);

    // Pause and advance 500 days -> capped at 365
    expect(
      (await request(REVIEW_API_ROUTES.vacationPause, 'POST', {})).status,
    ).toBe(200);
    clock.set(
      new Date(
        Date.parse('2026-12-10T04:00:00.000Z') + 500 * 86_400_000,
      ).toISOString(),
    );
    const capped = await request<ResumeVacationResponse>(
      REVIEW_API_ROUTES.vacationResume,
      'POST',
      { localDay: '2028-04-23', tzOffsetMinutes: 0 },
    );
    expect(capped.status).toBe(200);
    expect(capped.data.shiftedDays).toBe(365);
    expect(capped.data.affectedItems).toBe(1);
    const expectedDue = new Date(
      Date.parse('2026-12-10T00:00:00.000Z') + 365 * 86_400_000,
    ).toISOString();
    expect(
      db
        .prepare('SELECT due_at FROM review_items WHERE id = ?')
        .get(item.itemId)!.due_at,
    ).toBe(expectedDue);
  });

  it('returns empty queue and refuses to issue leases during vacation pause', async () => {
    const { request, seedBookAndObject, enableReviewModel, db } = await setup(
      '2026-12-10T02:00:00.000Z',
    );
    await enableReviewModel();
    seedBookAndObject({
      bookId: 'book-vac',
      objectId: 'obj-vac-due',
      status: 'scheduled',
      dueAt: '2026-12-08T00:00:00.000Z',
      withReviewHistory: true,
    });
    seedBookAndObject({
      bookId: 'book-vac',
      objectId: 'obj-vac-new',
      status: 'judged',
      dueAt: '2026-12-09T00:00:00.000Z',
      judgedDay: '2026-12-05',
      withReviewHistory: false,
    });

    await request(REVIEW_API_ROUTES.vacationPause, 'POST', {});
    const summary = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(summary.status).toBe(200);
    expect(summary.data.dueCount).toBe(0);
    expect(summary.data.newCount).toBe(0);
    expect(summary.data.groupCount).toBe(0);
    expect(summary.data.waitingCount).toBe(0);
    expect(summary.data.freezeState.vacationPausedAt).toBe(
      '2026-12-10T02:00:00.000Z',
    );
    expect(summary.data.freezeState.effectiveDailyNew).toBe(0);

    const session = await request<ReviewSessionResponse>(
      REVIEW_API_ROUTES.sessions,
      'POST',
      { requestId: 'req-start-vac' },
    );
    expect(session.status).toBe(200);
    const next = await request<NextReviewQuestionResponse>(
      `/v1/review/sessions/${session.data.session.id}/next`,
      'POST',
      { requestId: 'req-next-vac' },
    );
    expect(next.status).toBe(200);
    expect(next.data.question).toBeNull();
    expect(
      Number(db.prepare('SELECT count(*) AS n FROM review_leases').get()!.n),
    ).toBe(0);
  });

  it('enforces Q15A soft landing for 3 inclusive days without rewriting daily_new, skips dailyNew=5 exception, and auto-recovers on day 4 or via clear-soft-landing', async () => {
    const { clock, request, seedBookAndObject, enableReviewModel, db } =
      await setup('2026-12-10T02:00:00.000Z');
    await enableReviewModel();
    // Set daily_new = 5 specifically to confirm soft landing skips the dailyNew===5 branch!
    await request(COGNITIVE_API_ROUTES.settings, 'PATCH', {
      dailyNew: 5,
      dailyTotal: 20,
      timezone: 'UTC',
    });
    seedBookAndObject({
      bookId: 'book-sl',
      objectId: 'obj-overdue',
      status: 'scheduled',
      dueAt: '2026-12-08T00:00:00.000Z',
      withReviewHistory: true,
    });
    seedBookAndObject({
      bookId: 'book-sl',
      objectId: 'obj-new-pool',
      status: 'judged',
      dueAt: '2026-12-09T00:00:00.000Z',
      judgedDay: '2026-12-05',
      withReviewHistory: false,
    });

    await request(REVIEW_API_ROUTES.vacationPause, 'POST', {});
    clock.set('2026-12-12T02:00:00.000Z');
    const resumed = await request<ResumeVacationResponse>(
      REVIEW_API_ROUTES.vacationResume,
      'POST',
      { localDay: '2026-12-12', tzOffsetMinutes: 0 },
    );
    expect(resumed.data.backlogSoftLandingUntilDay).toBe('2026-12-14');

    // Day 1 (2026-12-12): soft landing active, 0 new admitted, overdue old item served, configured dailyNew preserved
    const day1 = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(day1.data.freezeState.isSoftLandingActive).toBe(true);
    expect(day1.data.freezeState.effectiveDailyNew).toBe(0);
    expect(day1.data.freezeState.configuredDailyNew).toBe(5);
    expect(day1.data.dueCount).toBe(1);
    expect(day1.data.newCount).toBe(0);
    expect(day1.data.waitingCount).toBe(1);
    expect(day1.data.remainingNew).toBe(0);
    const settingsDuring = await request<CognitiveRuntimeSettings>(
      COGNITIVE_API_ROUTES.settings,
    );
    expect(settingsDuring.data.dailyNew).toBe(5);

    // Day 3 (2026-12-14): still active (inclusive boundary)
    clock.set('2026-12-14T12:00:00.000Z');
    const day3 = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(day3.data.freezeState.isSoftLandingActive).toBe(true);
    expect(day3.data.freezeState.effectiveDailyNew).toBe(0);
    expect(day3.data.newCount).toBe(0);
    expect(day3.data.waitingCount).toBe(1);
    expect(
      db
        .prepare('SELECT status FROM knowledge_objects WHERE id = ?')
        .get('obj-new-pool')!.status,
    ).toBe('judged');

    // Day 4 (2026-12-15): auto-recovers and admits the new point
    clock.set('2026-12-15T01:00:00.000Z');
    const day4 = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(day4.data.freezeState.isSoftLandingActive).toBe(false);
    expect(day4.data.freezeState.effectiveDailyNew).toBe(5);
    expect(day4.data.newCount).toBe(1);
    expect(day4.data.waitingCount).toBe(0);

    // Explicit clear-soft-landing endpoint
    await request(REVIEW_API_ROUTES.vacationPause, 'POST', {});
    clock.set('2026-12-17T01:00:00.000Z');
    await request(REVIEW_API_ROUTES.vacationResume, 'POST', {
      localDay: '2026-12-17',
      tzOffsetMinutes: 0,
    });
    const cleared = await request<ClearSoftLandingResponse>(
      REVIEW_API_ROUTES.vacationClearSoftLanding,
      'POST',
      {},
    );
    expect(cleared.status).toBe(200);
    expect(cleared.data.cleared).toBe(true);
    expect(cleared.data.freezeState.isSoftLandingActive).toBe(false);
    expect(cleared.data.freezeState.backlogSoftLandingUntilDay).toBeNull();
  });

  it('auto-expires postponed_until_at by comparing now without background writeback and supports scope=objects', async () => {
    const { clock, request, seedBookAndObject, enableReviewModel, db } =
      await setup('2026-12-10T02:00:00.000Z');
    await enableReviewModel();
    seedBookAndObject({
      bookId: 'book-p',
      objectId: 'obj-p1',
      status: 'scheduled',
      dueAt: '2026-12-09T00:00:00.000Z',
      withReviewHistory: true,
    });
    seedBookAndObject({
      bookId: 'book-p',
      objectId: 'obj-p2',
      status: 'scheduled',
      dueAt: '2026-12-09T00:00:00.000Z',
      withReviewHistory: true,
    });

    // Reject invalid postpone payloads
    expect(
      (
        await request(REVIEW_API_ROUTES.postponeDue, 'POST', {
          scope: 'book',
          bookId: 'book-p',
          days: 0,
          localDay: '2026-12-10',
          tzOffsetMinutes: 0,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(REVIEW_API_ROUTES.postponeDue, 'POST', {
          scope: 'objects',
          bookId: 'book-p',
          objectIds: [],
          days: 3,
          localDay: '2026-12-10',
          tzOffsetMinutes: 0,
        })
      ).status,
    ).toBe(400);

    // Postpone only obj-p1 by 3 days
    const postponed = await request<PostponeReviewDueResponse>(
      REVIEW_API_ROUTES.postponeDue,
      'POST',
      {
        scope: 'objects',
        bookId: 'book-p',
        objectIds: ['obj-p1'],
        days: 3,
        localDay: '2026-12-10',
        tzOffsetMinutes: 0,
      },
    );
    expect(postponed.status).toBe(200);
    expect(postponed.data.affectedItems).toBe(1);

    // Day 2 (2026-12-12): only obj-p2 is due (obj-p1 is postponed)
    clock.set('2026-12-12T02:00:00.000Z');
    const day2 = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(day2.data.dueCount).toBe(1);

    // Day 4 (2026-12-14): obj-p1 automatically re-enters queue without clearing postponed_until_at
    clock.set('2026-12-14T02:00:00.000Z');
    const day4 = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(day4.data.dueCount).toBe(2);
    expect(
      db
        .prepare('SELECT postponed_until_at FROM review_items WHERE id = ?')
        .get('item-obj-p1')!.postponed_until_at,
    ).toBe('2026-12-13T02:00:00.000Z');

    // Also verifies postponed_until_at alone blocks dequeue even when due_at <= now
    db.prepare(
      'UPDATE review_items SET due_at = ?, postponed_until_at = ? WHERE id = ?',
    ).run(
      '2026-12-10T00:00:00.000Z',
      '2026-12-16T00:00:00.000Z',
      'item-obj-p1',
    );
    const blocked = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(blocked.data.dueCount).toBe(1);
    clock.set('2026-12-16T00:00:00.000Z');
    const unblocked = await request<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
    );
    expect(unblocked.data.dueCount).toBe(2);
  });
});
