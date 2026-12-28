import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, it, expect } from 'vitest';
import {
  createManualClock,
  createInitialFsrsCardState,
  scheduleFsrsReview,
  getReviewRatingSource,
  type FsrsRating,
  type ReviewQuestion,
  type ReviewQueueSummaryResponse,
  type ReviewSessionResponse,
  type NextReviewQuestionResponse,
  type ReviewUpcomingResponse,
} from '@qiandu/shared';
import { createQianduServer } from '../src/http/server.ts';
import { startLlmUpstreamStub } from '../../../scripts/lib/e2e-stubs.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  const clock = createManualClock('2026-12-10T15:58:00Z');
  const secret = randomUUID();
  const calls = {
    qc: 0,
    generatedVariants: 0,
    keywords: [] as string[][],
    grades: [] as string[][],
    canonicalTerms: {
      grade: [] as Array<string[] | undefined>,
      variantGrade: [] as Array<string[] | undefined>,
    },
  };
  let missAll = false;
  let mixedKeywordMode = false;
  let rejectVariantQuality = false;
  let leakOnlyKeywords = false;
  const upstream = await startLlmUpstreamStub(secret, (prompt) => {
    if (typeof prompt !== 'string' || !prompt.includes('INPUT JSON\n'))
      return {};
    const input = JSON.parse(
      prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
    ) as {
      coverageObjects?: Array<{ objectId: string }>;
      canonicalTerms?: string[];
    };
    const ids = (input.coverageObjects ?? []).map((point) => point.objectId);
    if (prompt.includes('Review keyword extraction v1')) {
      calls.keywords.push(ids);
      if (leakOnlyKeywords) return { keywords: ['AI'] };
      return { keywords: ['虚构', '支持', '主张', '证据', '核心', '需要'] };
    }
    if (prompt.includes('# Review grade')) {
      calls.grades.push(ids);
      calls.canonicalTerms.grade.push(input.canonicalTerms);
    }
    if (prompt.includes('# Review variant grade')) {
      calls.canonicalTerms.variantGrade.push(input.canonicalTerms);
    }
    if (prompt.includes('Review variant quality check v1')) calls.qc++;
    if (prompt.includes('Review variant v2')) {
      calls.generatedVariants++;
      const variantInput = JSON.parse(
        prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
      ) as { objects: Array<{ objectId: string; statement: string }> };
      return {
        stem: '将原理用于新的情境。',
        answerPoints: variantInput.objects.map((point) => ({
          objectId: point.objectId,
          text: '说明' + point.statement,
        })),
        evidenceAnchors: [{ physicalPage: 1, quote: '原文依据。' }],
      };
    }
    if (prompt.includes('Review variant quality check v1'))
      return {
        answerableFromBook: !rejectVariantQuality,
        noAnswerLeakage: true,
      };
    return {
      overallFeedback: '回忆判定完成。',
      pointJudgments: (input.coverageObjects ?? []).map((point) => ({
        objectId: point.objectId,
        verdict: mixedKeywordMode
          ? point.objectId === 'a'
            ? 'hit'
            : 'missed'
          : missAll
            ? 'missed'
            : 'hit',
        feedback: mixedKeywordMode
          ? point.objectId === 'a'
            ? '关键词命中。'
            : '关键词仍遗漏。'
          : missAll
            ? '仍有遗漏。'
            : '命中。',
        verbatimCopyDetected: false,
        evidenceAnchors: [{ physicalPage: 1, quote: '原文依据。' }],
      })),
    };
  });
  cleanup.push(() => upstream.close());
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
  async function request<T = unknown>(
    path: string,
    body?: unknown,
    status = 200,
    method = body ? 'POST' : 'GET',
  ) {
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return JSON.parse(text) as T;
  }
  await request(
    '/v1/providers',
    {
      id: 'local',
      displayName: 'Loop',
      baseUrl: upstream.baseUrl,
      defaultProtocol: 'openai-chat',
      apiKey: secret,
    },
    201,
  );
  await request(
    '/v1/models',
    {
      providerId: 'local',
      modelId: 'memory',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      tier: 'standard',
    },
    201,
  );
  db.exec(
    "UPDATE runtime_settings SET timezone='Asia/Shanghai',daily_new=6,daily_total=6",
  );
  const past = '2026-12-01T12:00:00.000Z';
  function book(id: string, authorized = true) {
    db.prepare(
      `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,created_at,updated_at) VALUES(?,?,?,'x.pdf',1,'books/x.pdf',?,?,?)`,
    ).run(id, id, id, Number(authorized), past, past);
    db.prepare(
      `INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at) VALUES(?,?,0,'章',1,1,'1','1','outline',1,?)`,
    ).run(id, id, past);
    db.prepare(
      `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at) VALUES(? ,1,'native','1','原文依据。','[]',1,5,?)`,
    ).run(id, past);
  }
  book('main');
  function seed(
    ids: string,
    status = 'judged',
    bookId = 'main',
    rating: FsrsRating = 'again',
  ) {
    for (const id of ids) {
      db.prepare(
        `INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,status,created_at,updated_at) VALUES(?,?,?,'claim',?,? ,?,?,?)`,
      ).run(
        id,
        bookId,
        bookId,
        `${id}核心主张需要证据支持`,
        JSON.stringify([{ physicalPage: 1, quote: '原文依据。' }]),
        status,
        past,
        past,
      );
      const { after: scheduled } = scheduleFsrsReview({
        state: createInitialFsrsCardState(past),
        rating,
        targetRetention: 0.8,
        nowIso: past,
      });
      const after = { ...scheduled, reps: 0 };
      db.prepare(
        `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,last_judged_local_day,due_at,last_rating,created_at,updated_at) VALUES(?,?,?,?,'2026-12-01',?,?,?,?)`,
      ).run(
        id,
        bookId,
        id,
        JSON.stringify(after),
        after.due,
        rating,
        past,
        past,
      );
    }
  }
  function cluster(ids: string, importance = 3) {
    db.prepare(
      `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at) VALUES(?,'main','main',0,'论点','[]','[]',?,'[]',?,?,?)`,
    ).run(ids, JSON.stringify([...ids]), importance, past, past);
  }
  const summary = () =>
    request<ReviewQueueSummaryResponse>('/v1/review/summary');
  const start = async () =>
    (
      await request<ReviewSessionResponse>('/v1/review/sessions', {
        requestId: randomUUID(),
      })
    ).session.id;
  const next = (id: string) =>
    request<NextReviewQuestionResponse>('/v1/review/sessions/' + id + '/next', {
      requestId: randomUUID(),
    });
  const submit = async (id: string, question: ReviewQuestion, status = 200) => {
    const path = '/v1/review/sessions/' + id;
    const graded = await request<ReviewSessionResponse>(path + '/grade', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '我记得这个原理。',
    });
    if (graded.session.stage === 'variant')
      await request(path + '/variant', {
        requestId: randomUUID(),
        leaseToken: question.leaseToken,
        answerText: '把这个原理应用到另一个例子。',
      });
    const state = await request<{
      session: {
        draft: NonNullable<ReviewSessionResponse['session']['draft']>;
      };
    }>(path);
    const ratings = state.session.draft.ratings.map((point) => ({
      ...point,
      finalRating: 'easy' as const,
      ratingSource: 'user_self_rated' as const,
    }));
    await request(path + '/rating', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings,
    });
    const preview = await request<{ results: Array<{ stateWrite: boolean }> }>(
      '/v1/review/sessions/' + id + '/submit',
      { requestId: randomUUID(), leaseToken: question.leaseToken, ratings },
      status,
    );
    if (status !== 200) return preview;
    expect(preview.results).toHaveLength(question.coverage.length);
    expect(preview.results.every((result) => !result.stateWrite)).toBe(true);
    return request('/v1/review/sessions/' + id + '/close', {
      requestId: randomUUID(),
    });
  };
  const saveDraft = (id: string, question: ReviewQuestion) =>
    request(
      '/v1/review/sessions/' + id + '/draft',
      {
        requestId: randomUUID(),
        leaseToken: question.leaseToken,
        stage: 'recall',
        draft: {
          answerText: '草稿',
          judgments: [],
          keywords: [],
          keywordAnswerText: '',
          keywordJudgments: [],
          evidence: [],
          variant: null,
          variantQuestionId: null,
          variantFallback: false,
          variantAnswerText: '',
          variantJudgments: [],
          ratings: [],
        },
      },
      200,
      'PATCH',
    );
  return {
    db,
    clock,
    upstream,
    calls,
    request,
    book,
    seed,
    cluster,
    summary,
    start,
    next,
    submit,
    saveDraft,
    setMiss: (value: boolean) => {
      missAll = value;
    },
    setMixedKeywordMode: (value: boolean) => {
      mixedKeywordMode = value;
    },
    setLeakOnlyKeywords: (value: boolean) => {
      leakOnlyKeywords = value;
    },
    rejectVariantQuality: (value: boolean) => {
      rejectVariantQuality = value;
    },
  };
}
it('lists judged items waiting for next-day admission in the upcoming plan without writing state', async () => {
  const { db, seed, request } = await setup();
  seed('a');
  const snapshot = () => ({
    objects: db.prepare('SELECT * FROM knowledge_objects ORDER BY id').all(),
    items: db.prepare('SELECT * FROM review_items ORDER BY id').all(),
    logs: db.prepare('SELECT * FROM review_logs').all(),
    events: db.prepare('SELECT * FROM learning_events').all(),
    sessions: db.prepare('SELECT * FROM review_sessions').all(),
    leases: db.prepare('SELECT * FROM review_leases').all(),
    reservations: db.prepare('SELECT * FROM review_reservations').all(),
  });
  const before = snapshot();
  const plan = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=480',
  );
  expect(plan.localDay).toBe('2026-12-10');
  expect(plan.total).toBe(1);
  expect(plan.counts).toEqual({ tomorrow: 1, next_7_days: 0, later: 0 });
  expect(plan.items).toMatchObject([
    {
      objectId: 'a',
      bookId: 'main',
      bookTitle: 'main',
      chapterId: 'main',
      chapterTitle: '章',
      statement: 'a核心主张需要证据支持',
      status: 'judged',
      dueAt: '2026-12-02T12:00:00.000Z',
      bucket: 'tomorrow',
      waitingForNextDayAdmission: true,
      masteryScore: null,
      masteryColor: 'red',
      needsRelearn: true,
    },
  ]);
  expect(snapshot()).toEqual(before);
});

it('buckets judged and future scheduled items by local calendar day relative to the local day', async () => {
  const { db, seed, request } = await setup();
  seed('a');
  seed('b', 'scheduled');
  seed('c', 'scheduled');
  seed('d', 'scheduled');
  seed('e', 'scheduled');
  seed('h', 'scheduled');
  seed('f');
  seed('g');
  const setDue = db.prepare(
    'UPDATE review_items SET due_at=? WHERE knowledge_object_id=?',
  );
  setDue.run('2026-12-11T06:00:00.000Z', 'b');
  setDue.run('2026-12-16T12:00:00.000Z', 'c');
  setDue.run('2026-12-25T12:00:00.000Z', 'd');
  setDue.run('2026-12-10T12:00:00.000Z', 'e');
  setDue.run('2026-12-10T15:59:00.000Z', 'h');
  setDue.run('2026-12-14T12:00:00.000Z', 'f');
  setDue.run('2026-12-21T12:00:00.000Z', 'g');
  const plan = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=480',
  );
  expect(plan.localDay).toBe('2026-12-10');
  expect(plan.total).toBe(6);
  expect(plan.counts).toEqual({ tomorrow: 2, next_7_days: 2, later: 2 });
  expect(
    plan.items.map(
      ({ objectId, status, bucket, dueAt, waitingForNextDayAdmission }) => ({
        objectId,
        status,
        bucket,
        dueAt,
        waitingForNextDayAdmission,
      }),
    ),
  ).toEqual([
    {
      objectId: 'a',
      status: 'judged',
      bucket: 'tomorrow',
      dueAt: '2026-12-02T12:00:00.000Z',
      waitingForNextDayAdmission: true,
    },
    {
      objectId: 'b',
      status: 'scheduled',
      bucket: 'tomorrow',
      dueAt: '2026-12-11T06:00:00.000Z',
      waitingForNextDayAdmission: false,
    },
    {
      objectId: 'f',
      status: 'judged',
      bucket: 'next_7_days',
      dueAt: '2026-12-14T12:00:00.000Z',
      waitingForNextDayAdmission: true,
    },
    {
      objectId: 'c',
      status: 'scheduled',
      bucket: 'next_7_days',
      dueAt: '2026-12-16T12:00:00.000Z',
      waitingForNextDayAdmission: false,
    },
    {
      objectId: 'g',
      status: 'judged',
      bucket: 'later',
      dueAt: '2026-12-21T12:00:00.000Z',
      waitingForNextDayAdmission: true,
    },
    {
      objectId: 'd',
      status: 'scheduled',
      bucket: 'later',
      dueAt: '2026-12-25T12:00:00.000Z',
      waitingForNextDayAdmission: false,
    },
  ]);
});

it('excludes inactive, unauthorized, deleted, reflective, orphaned and non-content objects from the upcoming plan', async () => {
  const { db, seed, book, request } = await setup();
  seed('k');
  seed('d', 'disabled');
  seed('p', 'paused_quota');
  seed('c', 'candidate');
  book('private', false);
  seed('x', 'judged', 'private');
  book('deleted');
  seed('y', 'judged', 'deleted');
  db.prepare(
    "UPDATE books SET deleted_at='2026-12-09T00:00:00.000Z' WHERE id='deleted'",
  ).run();
  book('reflective');
  seed('z', 'judged', 'reflective');
  db.prepare(
    "UPDATE books SET reading_mode='reflective' WHERE id='reflective'",
  ).run();
  seed('o');
  db.prepare("UPDATE knowledge_objects SET is_orphaned=1 WHERE id='o'").run();
  book('notes');
  db.prepare(
    "UPDATE book_chapters SET section_kind='back_matter' WHERE id='notes'",
  ).run();
  seed('n', 'judged', 'notes');
  const plan = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=480',
  );
  expect(plan.localDay).toBe('2026-12-10');
  expect(plan.total).toBe(1);
  expect(plan.counts).toEqual({ tomorrow: 1, next_7_days: 0, later: 0 });
  expect(plan.items.map((item) => item.objectId)).toEqual(['k']);
});

it('validates upcoming query parameters and caps the returned items while reporting totals', async () => {
  const { seed, request } = await setup();
  seed('abcde');
  for (const query of [
    '?foo=1',
    '?tzOffset=abc',
    '?tzOffset=1.5',
    '?tzOffset=841',
    '?tzOffset=-841',
    '?tzOffset=0&tzOffset=60',
    '?limit=0',
    '?limit=-1',
    '?limit=1.5',
    '?limit=abc',
    '?limit=201',
    '?limit=10&limit=20',
    '?tzOffset=480&extra=1',
  ]) {
    const response = await request<{ error: { code: string } }>(
      '/v1/review/upcoming' + query,
      undefined,
      400,
    );
    expect(response.error.code, query).toBe('VALIDATION_ERROR');
  }
  const limited = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?limit=2',
  );
  expect(limited.total).toBe(5);
  expect(limited.counts).toEqual({ tomorrow: 5, next_7_days: 0, later: 0 });
  expect(limited.items).toHaveLength(2);
  expect(limited.items.map((item) => item.objectId)).toEqual(['a', 'b']);
  const capped = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?limit=200',
  );
  expect(capped.items).toHaveLength(5);
});

it('buckets by the requested timezone offset and computes mastery live for clock and retention changes', async () => {
  const { db, seed, request, clock } = await setup();
  seed('a', 'judged', 'main', 'good');
  const t0 = '2026-12-10T15:58:00.000Z';
  const state = {
    ...createInitialFsrsCardState(t0),
    stability: 1,
    lastReview: t0,
  };
  db.prepare(
    'UPDATE review_items SET fsrs_state_json=?,due_at=? WHERE knowledge_object_id=?',
  ).run(JSON.stringify(state), '2026-12-11T20:00:00.000Z', 'a');
  const utc = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=0',
  );
  expect(utc.localDay).toBe('2026-12-10');
  expect(utc.items[0]).toMatchObject({
    bucket: 'tomorrow',
    dueAt: '2026-12-11T20:00:00.000Z',
    masteryScore: 100,
    masteryColor: 'green',
    needsRelearn: false,
  });
  const shanghai = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=480',
  );
  expect(shanghai.localDay).toBe('2026-12-10');
  expect(shanghai.items[0]).toMatchObject({
    bucket: 'next_7_days',
    dueAt: '2026-12-11T20:00:00.000Z',
    masteryScore: 100,
    masteryColor: 'green',
  });
  clock.advanceBy(2 * 86_400_000);
  const twoDays = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=0',
  );
  expect(twoDays.items[0]).toMatchObject({
    status: 'judged',
    dueAt: '2026-12-11T20:00:00.000Z',
    masteryScore: 85,
    masteryColor: 'green',
  });
  await request(
    '/v1/settings/cognitive',
    { targetRetention: 0.9 },
    200,
    'PATCH',
  );
  const strict = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=0',
  );
  expect(strict.items[0]).toMatchObject({
    masteryScore: 85,
    masteryColor: 'yellow',
  });
  clock.advanceBy(12 * 86_400_000);
  const late = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=0',
  );
  expect(late.items[0]).toMatchObject({
    masteryScore: 66,
    masteryColor: 'red',
  });
  await request(
    '/v1/settings/cognitive',
    { targetRetention: 0.8 },
    200,
    'PATCH',
  );
  const relaxed = await request<ReviewUpcomingResponse>(
    '/v1/review/upcoming?tzOffset=0',
  );
  expect(relaxed.items[0]).toMatchObject({
    masteryScore: 66,
    masteryColor: 'yellow',
  });
});

it('projects again as needs relearn and restores live retrieval after later good, hard and easy reviews', async () => {
  for (const finalRating of ['good', 'hard', 'easy'] as const) {
    const { seed, request, start, next } = await setup();
    seed('a');
    const initial = await request<ReviewUpcomingResponse>(
      '/v1/review/upcoming?tzOffset=480',
    );
    expect(initial.items, finalRating).toMatchObject([
      {
        objectId: 'a',
        needsRelearn: true,
        masteryScore: null,
        masteryColor: 'red',
      },
    ]);

    const id = await start();
    const { question } = await next(id);
    expect(question?.coverage.map((point) => point.objectId)).toEqual(['a']);
    const path = '/v1/review/sessions/' + id;
    await request(path + '/grade', {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
      answerText: '我记得这个原理。',
    });
    await request(path + '/variant', {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
      answerText: '把这个原理应用到另一个例子。',
    });
    const { session } = await request<ReviewSessionResponse>(path);
    const ratings = session.draft!.ratings.map((point) => ({
      ...point,
      finalRating,
      ratingSource: getReviewRatingSource(finalRating, point.suggestedRating),
    }));
    await request(path + '/rating', {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
      ratings,
    });
    await request(path + '/submit', {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
      ratings,
    });
    await request(path + '/close', { requestId: randomUUID() });

    const restored = await request<ReviewUpcomingResponse>(
      '/v1/review/upcoming?tzOffset=480',
    );
    const item = restored.items.find((entry) => entry.objectId === 'a');
    expect(item, finalRating).toMatchObject({
      status: 'scheduled',
      needsRelearn: false,
      masteryScore: 100,
      masteryColor: 'green',
    });
  }
});

it('keeps upcoming strictly read-only with judged pools and expired leases', async () => {
  const { db, seed, start, next, clock, request } = await setup();
  seed('b', 'scheduled');
  db.exec(
    "UPDATE review_items SET due_at='2026-12-01T00:00:00.000Z' WHERE knowledge_object_id='b'",
  );
  const sessionId = await start();
  const { question } = await next(sessionId);
  expect(question?.coverage.map((point) => point.objectId)).toEqual(['b']);
  seed('a');
  clock.advanceBy(600_000);
  const tables = [
    'knowledge_objects',
    'review_items',
    'review_leases',
    'review_reservations',
    'review_sessions',
    'learning_events',
    'review_logs',
    'review_deferrals',
  ] as const;
  const snapshot = () =>
    Object.fromEntries(
      tables.map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    );
  const before = snapshot();
  expect(db.prepare('SELECT count(*) AS n FROM review_leases').get()!.n).toBe(
    1,
  );
  expect(
    Number(
      db.prepare('SELECT count(*) AS n FROM review_reservations').get()!.n,
    ),
  ).toBeGreaterThan(0);
  const plan = await request<ReviewUpcomingResponse>('/v1/review/upcoming');
  expect(plan.items.map((item) => item.objectId)).toEqual(['a']);
  expect(plan.items[0]).toMatchObject({
    status: 'judged',
    bucket: 'tomorrow',
    waitingForNextDayAdmission: true,
  });
  expect(snapshot()).toEqual(before);
});

it('admits a whole mixed cluster once, counts only due low-R points and stops before the next cluster', async () => {
  const { db, seed, cluster, summary, book } = await setup();
  seed('abcdefgh');
  cluster('abcd', 5);
  cluster('efg');
  book('private', false);
  seed('x', 'scheduled', 'private');
  db.exec(`UPDATE review_items SET due_at='2027-01-01' WHERE id='a';
 UPDATE review_items SET fsrs_state_json=json_set(fsrs_state_json,'$.stability',500) WHERE id='b';
 UPDATE review_items SET last_judged_local_day='2026-12-10' WHERE id='h'`);
  const today = await summary();
  expect(today).toEqual({
    localDay: '2026-12-10',
    dueCount: 2,
    newCount: 2,
    groupCount: 1,
    waitingCount: 4,
    backlogCount: 0,
    unauthorizedCount: 1,
    remainingNew: 6,
    remainingTotal: 6,
    freezeState: {
      vacationPausedAt: null,
      backlogSoftLandingUntilDay: null,
      isSoftLandingActive: false,
      effectiveDailyNew: 6,
      configuredDailyNew: 6,
    },
  });
  expect(await summary()).toEqual(today);
  expect(
    db
      .prepare(
        "SELECT id FROM knowledge_objects WHERE status='scheduled' ORDER BY id",
      )
      .all()
      .map((row) => row.id),
  ).toEqual([...'abcdx']);
});
it('truncates only at five, limits concurrent delivery by point, resumes one question and refunds leases at ten minutes', async () => {
  const { db, seed, cluster, summary, start, next, clock } = await setup();
  clock.set('2026-12-10T12:00:00Z');
  db.exec('UPDATE runtime_settings SET daily_new=5,daily_total=5');
  seed('abcdef');
  cluster('abcdef');
  seed('gh', 'scheduled');
  expect(await summary()).toMatchObject({
    dueCount: 5,
    newCount: 5,
    groupCount: 1,
    backlogCount: 2,
    waitingCount: 1,
  });
  const ids = await Promise.all([start(), start(), start()]);
  const replies = await Promise.all(ids.map(next));
  const index = replies.findIndex((reply) => reply.question);
  const question = replies[index]!.question!;
  expect(question.snapshot.coverageObjectIds).toEqual([...'abcde']);
  expect(question.coverage[0]).toMatchObject({
    stateVersion: 2,
    itemVersion: 1,
  });
  expect(replies.filter((reply) => reply.question)).toHaveLength(1);
  expect(replies.find((reply) => !reply.question)).toMatchObject({
    notice: '这个点正在另一台设备上复习',
  });
  expect((await next(ids[index]!)).question).toEqual(question);
  clock.advanceBy(599999);
  expect(await summary()).toMatchObject({
    remainingNew: 0,
    remainingTotal: 0,
    backlogCount: 2,
  });
  clock.advanceBy(1);
  expect(await summary()).toMatchObject({
    remainingNew: 5,
    remainingTotal: 5,
    dueCount: 5,
  });
});
it('keeps a truncated cluster reviewable when deferred members rejoin the next day', async () => {
  const { db, seed, cluster, summary, start, next, request, clock, submit } =
    await setup();
  db.exec('UPDATE runtime_settings SET daily_new=5,daily_total=5');
  seed('abcdef');
  cluster('abcdef');
  const session = await start();
  const first = (await next(session)).question!;
  expect(first.snapshot.coverageObjectIds).toEqual([...'abcde']);
  await request('/v1/review/sessions/' + session + '/defer', {
    requestId: randomUUID(),
    leaseToken: first.leaseToken,
  });
  clock.advanceBy(86400000);
  expect(await summary()).toMatchObject({
    dueCount: 5,
    waitingCount: 0,
    backlogCount: 1,
  });
  const second = (await next(session)).question!;
  expect(second.snapshot.coverageObjectIds).toEqual([...'abcde']);
  await submit(session, second);
  clock.advanceBy(86400000);
  expect(
    (await next(await start())).question?.snapshot.coverageObjectIds,
  ).toEqual(['f']);
});
it('does not accept client-authored judgments or ratings before the server completes the review flow', async () => {
  const { seed, start, next, request } = await setup();
  seed('abc', 'scheduled');
  const sessionId = await start();
  const { question } = await next(sessionId);
  expect(question).not.toBeNull();
  const response = await request<{ error: { code: string } }>(
    `/v1/review/sessions/${sessionId}/submit`,
    {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
      ratings: question!.coverage.map(({ objectId }) => ({
        objectId,
        verdict: 'hit',
        suggestedRating: 'good',
        finalRating: 'easy',
        ratingSource: 'user_self_rated',
      })),
    },
    409,
  );
  expect(response.error.code).toBe('SUBMISSION_CONFLICT');
});
it('uses canonicalTerms fallback without leaking a short single-term answer', async () => {
  const { db, seed, start, next, request, setMiss, setLeakOnlyKeywords } =
    await setup();
  seed('a', 'scheduled');
  setMiss(true);
  setLeakOnlyKeywords(true);
  db.exec("UPDATE knowledge_objects SET statement='AI'");
  const id = await start();
  const question = (await next(id)).question!;
  const { session } = await request<ReviewSessionResponse>(
    '/v1/review/sessions/' + id + '/grade',
    {
      leaseToken: question.leaseToken,
      requestId: randomUUID(),
      answerText: '想不起来',
    },
  );
  expect(session.draft?.keywords).toEqual(['原文依据']);
  expect(session.draft?.keywords).not.toContain('AI');
});
it('skips the variant for a mature all-hit review and reveals a mental flash without model calls', async () => {
  const { db, seed, start, next, request, calls } = await setup();
  seed('a', 'scheduled');
  const matureItem = db
    .prepare(
      'SELECT id,fsrs_state_json FROM review_items WHERE knowledge_object_id=?',
    )
    .get('a') as { id: string; fsrs_state_json: string };
  const matureState = JSON.parse(matureItem.fsrs_state_json) as {
    reps: number;
  };
  matureState.reps = 1;
  db.prepare('UPDATE review_items SET fsrs_state_json=? WHERE id=?').run(
    JSON.stringify(matureState),
    matureItem.id,
  );
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  const before = calls.generatedVariants;
  const graded = await request<ReviewSessionResponse>(path + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '记得。',
  });
  expect(graded.session.stage).toBe('rating');
  expect(graded.session.draft?.variantSkippedByMastery).toBe(true);
  expect(calls.generatedVariants).toBe(before);
  seed('b', 'scheduled');
  const mentalId = await start();
  const mentalQuestion = (await next(mentalId)).question!;
  const modelCalls = calls.grades.length + calls.generatedVariants;
  const revealed = await request<ReviewSessionResponse>(
    '/v1/review/sessions/' + mentalId + '/mental-reveal',
    { requestId: randomUUID(), leaseToken: mentalQuestion.leaseToken },
  );
  expect(revealed.session.stage).toBe('rating');
  expect(revealed.session.draft?.interactionMode).toBe('mental_flash');
  expect(calls.grades.length + calls.generatedVariants).toBe(modelCalls);
  const event = db
    .prepare(
      'SELECT answer_mode,answer_text FROM learning_events WHERE review_session_id=?',
    )
    .get(mentalId) as { answer_mode: string; answer_text: string };
  expect(event).toEqual({ answer_mode: 'mental_self_check', answer_text: '' });
  const mentalRatings = revealed.session.draft!.ratings.map((rating) => ({
    ...rating,
    finalRating: 'good' as const,
  }));
  await request('/v1/review/sessions/' + mentalId + '/rating', {
    requestId: randomUUID(),
    leaseToken: mentalQuestion.leaseToken,
    ratings: mentalRatings,
  });
  await request('/v1/review/sessions/' + mentalId + '/submit', {
    requestId: randomUUID(),
    leaseToken: mentalQuestion.leaseToken,
    ratings: mentalRatings,
  });
  await request('/v1/review/sessions/' + mentalId + '/close', {
    requestId: randomUUID(),
  });
  const savedEvent = db
    .prepare(
      'SELECT id,answer_mode,answer_text FROM learning_events WHERE review_session_id=?',
    )
    .get(mentalId) as { id: string; answer_mode: string; answer_text: string };
  expect(savedEvent).toMatchObject({
    answer_mode: 'mental_self_check',
    answer_text: '',
  });
  expect(
    db
      .prepare(
        'SELECT rating_source FROM review_logs WHERE learning_event_id=?',
      )
      .get(savedEvent.id),
  ).toEqual({ rating_source: 'user_self_rated' });
  expect(
    db
      .prepare(
        'SELECT last_verdict FROM review_items WHERE knowledge_object_id=?',
      )
      .get(mentalQuestion.coverage[0]!.objectId),
  ).toEqual({ last_verdict: 'hit' });
});
it('keeps a first-review all-hit item in the variant stage', async () => {
  const { db, seed, start, next, request } = await setup();
  seed('a', 'scheduled');
  const item = db
    .prepare(
      'SELECT id,fsrs_state_json FROM review_items WHERE knowledge_object_id=?',
    )
    .get('a') as { id: string; fsrs_state_json: string };
  const state = JSON.parse(item.fsrs_state_json) as { reps: number };
  state.reps = 0;
  db.prepare('UPDATE review_items SET fsrs_state_json=? WHERE id=?').run(
    JSON.stringify(state),
    item.id,
  );
  const id = await start();
  const question = (await next(id)).question!;
  const result = await request<ReviewSessionResponse>(
    '/v1/review/sessions/' + id + '/grade',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '想起来。',
    },
  );
  expect(result.session.stage).toBe('variant');
  expect(result.session.draft?.variantSkippedByMastery).toBeUndefined();
});
it('keeps a mixed mature and first-review group in the variant stage', async () => {
  const { db, seed, cluster, start, next, request } = await setup();
  seed('ab', 'scheduled');
  cluster('ab');
  const item = db
    .prepare(
      'SELECT id,knowledge_object_id,fsrs_state_json FROM review_items ORDER BY knowledge_object_id',
    )
    .all() as Array<{
    id: string;
    knowledge_object_id: string;
    fsrs_state_json: string;
  }>;
  for (const row of item) {
    const state = JSON.parse(row.fsrs_state_json) as { reps: number };
    db.prepare('UPDATE review_items SET fsrs_state_json=? WHERE id=?').run(
      JSON.stringify({
        ...state,
        reps: row.knowledge_object_id === 'a' ? 2 : 0,
      }),
      row.id,
    );
  }
  const id = await start();
  const question = (await next(id)).question!;
  expect(question.coverage.map((point) => point.reps)).toEqual([2, 0]);
  const result = await request<ReviewSessionResponse>(
    '/v1/review/sessions/' + id + '/grade',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '都记得。',
    },
  );
  expect(result.session.stage).toBe('variant');
});
it('rejects mental reveal outside recall stage', async () => {
  const { seed, start, next, request, setMiss } = await setup();
  seed('a', 'scheduled');
  setMiss(true);
  const id = await start();
  const question = (await next(id)).question!;
  await request('/v1/review/sessions/' + id + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '暂时想不起来。',
  });
  const response = await request<{ error: { code: string } }>(
    '/v1/review/sessions/' + id + '/mental-reveal',
    { requestId: randomUUID(), leaseToken: question.leaseToken },
    409,
  );
  expect(response.error.code).toBe('SUBMISSION_CONFLICT');
});
it('keeps an imperfect mature recall in the keyword recovery stage', async () => {
  const { db, seed, start, next, request, setMiss } = await setup();
  seed('a', 'scheduled');
  const item = db
    .prepare(
      'SELECT id,fsrs_state_json FROM review_items WHERE knowledge_object_id=?',
    )
    .get('a') as { id: string; fsrs_state_json: string };
  const state = JSON.parse(item.fsrs_state_json) as { reps: number };
  db.prepare('UPDATE review_items SET fsrs_state_json=? WHERE id=?').run(
    JSON.stringify({ ...state, reps: 2 }),
    item.id,
  );
  setMiss(true);
  const id = await start();
  const question = (await next(id)).question!;
  const result = await request<ReviewSessionResponse>(
    '/v1/review/sessions/' + id + '/grade',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '想不起来。',
    },
  );
  expect(result.session.stage).toBe('keywords');
  expect(result.session.draft?.variantSkippedByMastery).toBeUndefined();
});
it('stores an again mental self-rating as missed and increments lapses', async () => {
  const { db, seed, start, next, request } = await setup();
  seed('a', 'scheduled');
  const id = await start();
  const question = (await next(id)).question!;
  const item = db
    .prepare(
      'SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id=?',
    )
    .get('a') as { fsrs_state_json: string };
  const before = JSON.parse(item.fsrs_state_json) as { lapses: number };
  const path = '/v1/review/sessions/' + id;
  const revealed = await request<ReviewSessionResponse>(
    path + '/mental-reveal',
    { requestId: randomUUID(), leaseToken: question.leaseToken },
  );
  const ratings = revealed.session.draft!.ratings.map((rating) => ({
    ...rating,
    finalRating: 'again' as const,
  }));
  const saved = await request<ReviewSessionResponse>(path + '/rating', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    ratings,
  });
  const finalRatings = saved.session.draft!.ratings;
  await request(path + '/submit', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    ratings: finalRatings,
  });
  await request(path + '/close', { requestId: randomUUID() });
  expect(
    db
      .prepare(
        'SELECT last_verdict FROM review_items WHERE knowledge_object_id=?',
      )
      .get('a'),
  ).toEqual({ last_verdict: 'missed' });
  const afterRow = db
    .prepare(
      'SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id=?',
    )
    .get('a') as { fsrs_state_json: string };
  expect(
    (JSON.parse(afterRow.fsrs_state_json) as { lapses: number }).lapses,
  ).toBe(before.lapses + 1);
});
it('keeps recovery in the server ordered stages and derives keywords from saved answer points', async () => {
  const { seed, start, next, request, setMiss } = await setup();
  setMiss(true);
  seed('a', 'scheduled');
  const id = await start();
  const question = (await next(id)).question!;
  await request('/v1/review/sessions/' + id + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '我暂时想不起来。',
  });
  const resumed = await request<{ session: ReviewSessionResponse['session'] }>(
    '/v1/review/sessions/' + id,
  );
  expect(resumed.session.stage).toBe('keywords');
  expect(resumed.session.draft?.keywords.length).toBeGreaterThanOrEqual(1);
  expect(resumed.session.draft?.keywords.length).toBeLessThanOrEqual(6);
  await request(
    '/v1/review/sessions/' + id + '/variant',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '跳过关键词',
    },
    409,
  );
  expect(resumed.session.draft?.keywords.join(' ')).not.toContain(
    '暂时想不起来',
  );
});
it('falls back to the original prompt when a generated variant fails the quality gate', async () => {
  const { seed, start, next, request, calls, rejectVariantQuality } =
    await setup();
  rejectVariantQuality(true);
  seed('a', 'scheduled');
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  await request(path + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '我记得。',
  });
  await request(path + '/variant', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '补充新例子。',
  });
  const recovered = await request<{
    session: ReviewSessionResponse['session'];
  }>(path);
  expect(calls.qc).toBeGreaterThan(0);
  expect(recovered.session.draft?.variantFallback).toBe(true);
  expect(recovered.session.stage).toBe('rating');
  expect(recovered.session.draft?.variant?.stem).toBe(question.snapshot.stem);
});
it.each([0, 600000])(
  'commits the latest preview after %i ms and charges only valid reservations',
  async (delay) => {
    const { db, seed, start, next, request, clock } = await setup();
    seed('a', 'scheduled');
    const id = await start();
    const question = (await next(id)).question!;
    const path = '/v1/review/sessions/' + id;
    await request(path + '/grade', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '已回忆。',
    });
    await request(path + '/variant', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '新情境解释。',
    });
    let recovered = await request<{
      session: ReviewSessionResponse['session'];
    }>(path);
    const initial = recovered.session.draft!.ratings.map((item) => ({
      ...item,
      finalRating: 'good' as const,
      ratingSource: 'user_confirmed' as const,
    }));
    await request(path + '/rating', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings: initial,
    });
    const preview = await request<{
      session: ReviewSessionResponse['session'];
      results: Array<{ stateWrite: boolean }>;
    }>(path + '/submit', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings: initial,
    });
    expect(preview.session.stage).toBe('complete');
    expect(preview.results).toHaveLength(1);
    expect(preview.results.every((result) => !result.stateWrite)).toBe(true);
    expect(db.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(
      0,
    );
    const revised = initial.map((item) => ({
      ...item,
      finalRating: 'again' as const,
      ratingSource: 'user_downgraded' as const,
    }));
    await request(path + '/rating', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings: revised,
    });
    recovered = await request<{ session: ReviewSessionResponse['session'] }>(
      path,
    );
    expect(recovered.session.stage).toBe('complete');
    expect(recovered.session.draft?.ratings[0]?.finalRating).toBe('again');
    clock.advanceBy(delay);
    const closed = await request<{
      session: ReviewSessionResponse['session'];
      results: readonly { finalRating: string; stateWrite: boolean }[];
    }>(path + '/close', { requestId: randomUUID() });
    expect(
      db
        .prepare(
          'SELECT local_day FROM review_reservations WHERE consumed_at IS NOT NULL',
        )
        .all(),
    ).toEqual(
      Array(2).fill({ local_day: delay ? '2026-12-11' : '2026-12-10' }),
    );
    expect(closed.results[0]).toMatchObject({
      finalRating: 'again',
      stateWrite: true,
    });
    expect(db.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(
      1,
    );
    expect(
      (await request<{ session: null }>('/v1/review/sessions/active')).session,
    ).toBeNull();
  },
);
it.each(['submit', 'rating', 'close'])(
  'clears a conflicted review at %s and records only the failed event',
  async (step) => {
    const { db, seed, start, next, request } = await setup();
    seed('a', 'scheduled');
    const id = await start();
    const question = (await next(id)).question!;
    const path = '/v1/review/sessions/' + id;
    await request(path + '/grade', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '回忆',
    });
    await request(path + '/variant', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '变式',
    });
    const recovered = await request<ReviewSessionResponse>(path);
    const ratings = recovered.session.draft!.ratings.map((rating) => ({
      ...rating,
      finalRating: 'good' as const,
      ratingSource: 'user_confirmed' as const,
    }));
    await request(path + '/rating', {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings,
    });
    if (step !== 'submit')
      await request(path + '/submit', {
        requestId: randomUUID(),
        leaseToken: question.leaseToken,
        ratings,
      });
    db.prepare(
      'UPDATE knowledge_objects SET state_version=state_version+1 WHERE id=?',
    ).run('a');
    const response = await request<{ error: { code: string } }>(
      path + '/' + step,
      step === 'close'
        ? { requestId: randomUUID() }
        : { requestId: randomUUID(), leaseToken: question.leaseToken, ratings },
      409,
    );
    expect(response.error.code).toBe('SUBMISSION_CONFLICT');
    const active = await request<{ session: ReviewSessionResponse['session'] }>(
      '/v1/review/sessions/active',
    );
    expect(active.session).toMatchObject({
      id,
      closedAt: null,
      current: null,
      stage: null,
    });
    expect(db.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(
      0,
    );
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM learning_events WHERE review_session_id=? AND event_type='review' AND confirmed_at IS NOT NULL AND state_write=0",
        )
        .get(id)?.n,
    ).toBe(1);
    expect(
      db
        .prepare('SELECT count(*) AS n FROM review_leases WHERE session_id=?')
        .get(id)?.n,
    ).toBe(0);
    expect(
      db
        .prepare(
          'SELECT count(*) AS n FROM review_reservations WHERE session_id=?',
        )
        .get(id)?.n,
    ).toBe(0);
    await request(path + '/close', { requestId: randomUUID() });
    expect(
      (await request<ReviewSessionResponse>(path)).session.closedAt,
    ).toBeTruthy();
  },
);
it('defers the assigned DAG group for this local day without rewriting FSRS or logging, then releases on close', async () => {
  const { db, seed, cluster, summary, start, next, clock, request } =
    await setup();
  seed('abcde', 'scheduled');
  cluster('abc');
  cluster('cde', 5);
  db.exec("UPDATE review_items SET due_at='2026-12-01' WHERE id='a'");
  const id = await start();
  const path = '/v1/review/sessions/' + id;
  const { question } = await next(id);
  expect(question?.snapshot.coverageObjectIds).toEqual([...'abc']);
  const items = () => db.prepare('SELECT * FROM review_items').all();
  const before = items();
  expect(
    await request(path + '/defer', {
      requestId: randomUUID(),
      leaseToken: question!.leaseToken,
    }),
  ).toEqual({ localDay: '2026-12-10' });
  expect(await summary()).toMatchObject({
    remainingNew: 6,
    remainingTotal: 6,
    dueCount: 2,
    groupCount: 1,
  });
  expect(items()).toEqual(before);
  expect(db.prepare('SELECT * FROM review_logs').all()).toHaveLength(0);
  clock.advanceBy(120000);
  expect(await summary()).toMatchObject({ dueCount: 5, groupCount: 2 });
  expect((await next(id)).question?.snapshot.coverageObjectIds).toEqual([
    ...'abc',
  ]);
  await request(path + '/close', { requestId: randomUUID() });
  expect(await summary()).toMatchObject({ remainingNew: 6, dueCount: 5 });
  await request(path + '/next', { requestId: randomUUID() }, 409);
});
it('settles an unexpired reservation against the issue day across midnight, schedules at answer time, charges returning points only against total', async () => {
  const { db, seed, summary, start, next, clock, submit, request, upstream } =
    await setup();
  seed('a');
  const id = await start();
  const question = (await next(id)).question!;
  clock.advanceBy(240000);
  expect(await submit(id, question)).toMatchObject({
    results: [
      {
        objectId: 'a',
        stateWrite: true,
        finalRating: 'easy',
        ratingSource: 'user_self_rated',
      },
    ],
  });
  expect(upstream.getChatRequestCount()).toBeGreaterThan(0);
  expect(
    db
      .prepare(
        "SELECT stem,used_count,qc_status FROM questions WHERE question_type='variant'",
      )
      .all(),
  ).toEqual([
    { stem: '将原理用于新的情境。', used_count: 1, qc_status: 'passed' },
  ]);
  expect(await summary()).toMatchObject({
    localDay: '2026-12-11',
    remainingNew: 6,
    remainingTotal: 6,
    dueCount: 0,
  });
  expect(
    db.prepare('SELECT local_day,consumed_at FROM review_reservations').all(),
  ).toEqual(
    Array(2).fill({
      local_day: '2026-12-10',
      consumed_at: clock.toIsoString(),
    }),
  );
  expect(db.prepare('SELECT local_day FROM review_logs').all()).toEqual([
    { local_day: '2026-12-11' },
  ]);
  await request(
    '/v1/review/sessions/' + id + '/submit',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings: [
        {
          objectId: 'a',
          verdict: 'hit',
          suggestedRating: 'good',
          finalRating: 'easy',
          ratingSource: 'user_self_rated',
        },
      ],
    },
    409,
  );
  clock.advanceBy(1000 * 86400000);
  expect(await summary()).toMatchObject({ dueCount: 1, newCount: 0 });
  const following = await start();
  expect((await next(following)).summary).toMatchObject({
    remainingNew: 6,
    remainingTotal: 5,
  });
});
it('reclaims available quota for a slow answer after midnight even after another session rents the point', async () => {
  const { db, seed, start, next, clock, submit, summary } = await setup();
  seed('a');
  const id = await start();
  const q = (await next(id)).question!;
  clock.advanceBy(660000);
  expect(await summary()).toMatchObject({ remainingNew: 6, dueCount: 1 });
  const other = await start();
  const newer = (await next(other)).question!;
  expect(newer.coverage[0]?.objectId).toBe(q.coverage[0]?.objectId);
  await submit(id, q);
  expect(await summary()).toMatchObject({ remainingNew: 5, remainingTotal: 5 });
  expect(
    db.prepare('SELECT session_id,token FROM review_leases').all(),
  ).toEqual([{ session_id: other, token: newer.leaseToken }]);
  const committed = db.prepare('SELECT * FROM review_items').all();
  await submit(other, newer, 409);
  expect(db.prepare('SELECT * FROM review_items').all()).toEqual(committed);
  expect(db.prepare('SELECT review_item_id FROM review_logs').all()).toEqual([
    { review_item_id: 'a' },
  ]);
  expect(
    db
      .prepare(
        'SELECT local_day,kind,consumed_at FROM review_reservations ORDER BY kind',
      )
      .all(),
  ).toEqual([
    { local_day: '2026-12-11', kind: 'new', consumed_at: clock.toIsoString() },
    {
      local_day: '2026-12-11',
      kind: 'total',
      consumed_at: clock.toIsoString(),
    },
  ]);
});
it('persists and resumes the current question and draft without requesting a second queue item', async () => {
  const { db, seed, start, next, saveDraft } = await setup();
  seed('a');
  const id = await start();
  const question = (await next(id)).question!;
  const saved = await saveDraft(id, question);
  expect(saved).toMatchObject({
    session: {
      current: question,
      stage: 'recall',
      draft: { answerText: '草稿' },
    },
  });
  expect((await next(id)).question).toEqual(question);
  expect(
    db
      .prepare(
        'SELECT count(*) AS n FROM learning_events WHERE review_session_id=?',
      )
      .get(id)?.n,
  ).toBe(1);
});
it('permanently rejects edits and grading after a review session is closed', async () => {
  const { seed, start, next, request } = await setup();
  seed('a', 'scheduled');
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  await request(path + '/close', { requestId: randomUUID() });
  await request(
    path + '/draft',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      stage: 'recall',
      draft: { answerText: '晚到草稿' },
    },
    409,
    'PATCH',
  );
  await request(
    path + '/grade',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      answerText: '迟到答案',
    },
    409,
  );
});
it('rejects malformed draft stages and answers before saving', async () => {
  const { seed, start, next, request } = await setup();
  seed('a');
  const id = await start();
  const { leaseToken } = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  for (const input of [
    { stage: ['recall'], draft: { answerText: 'x' } },
    { draft: { answerText: {} } },
    { draft: { variantAnswerText: 42 } },
    { draft: { keywordAnswerText: 'x'.repeat(12001) } },
  ]) {
    const result = await request<{ error: { code: string } }>(
      path + '/draft',
      { requestId: randomUUID(), leaseToken, stage: 'recall', ...input },
      400,
      'PATCH',
    );
    expect(result.error.code).toBe('VALIDATION_ERROR');
  }
  expect(
    (await request<ReviewSessionResponse>(path)).session.draft?.answerText,
  ).toBe('');
});
it('blocks both recovery and settlement of a removed book after revocation', async () => {
  const { db, seed, start, next, request } = await setup();
  seed('a');
  const id = await start();
  const question = (await next(id)).question!;
  db.prepare(
    "UPDATE books SET deleted_at='2026-12-10T16:00:00Z' WHERE id='main'",
  ).run();
  await request('/v1/review/sessions/' + id, undefined, 404);
  await request(
    '/v1/review/sessions/' + id + '/close',
    { requestId: randomUUID() },
    404,
  );
  await request(
    '/v1/review/sessions/' + id + '/submit',
    {
      requestId: randomUUID(),
      leaseToken: question.leaseToken,
      ratings: [
        {
          objectId: 'a',
          verdict: 'hit',
          suggestedRating: 'good',
          finalRating: 'easy',
          ratingSource: 'user_self_rated',
        },
      ],
    },
    404,
  );
  expect(
    db
      .prepare(
        "SELECT state_version FROM review_items WHERE knowledge_object_id='a'",
      )
      .all(),
  ).toEqual([{ state_version: 1 }]);
});

it('keeps answer points out of both closed-book responses and gates recovery', async () => {
  const { db, start, seed, next, request } = await setup();
  seed('a');
  db.exec("UPDATE knowledge_objects SET statement='隐藏答案'");
  const id = await start();
  const { question } = await next(id);
  expect(question).toBeTruthy();
  expect(JSON.stringify(question)).not.toContain('隐藏答案');
  const path = '/v1/review/sessions/' + id;
  expect(JSON.stringify(await request(path))).not.toContain('隐藏答案');
  db.exec('UPDATE books SET allow_outbound_content=0');
  await request(path, undefined, 403);
  db.exec('UPDATE runtime_settings SET ai_enabled=0');
  await request(path, undefined, 503);
});

it('returns knowledge statements and mastery scores for review previews and settlement while keeping active recall blinded', async () => {
  const { db, seed, start, next, request } = await setup();
  seed('a', 'scheduled');
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  expect(JSON.stringify(question)).not.toContain('a核心主张需要证据支持');
  expect(JSON.stringify(await request(path))).not.toContain(
    'a核心主张需要证据支持',
  );
  await request(path + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '已回忆。',
  });
  await request(path + '/variant', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '新情境解释。',
  });
  const { session } = await request<ReviewSessionResponse>(path);
  const ratings = session.draft!.ratings.map((item) => ({
    ...item,
    finalRating: 'good' as const,
    ratingSource: 'user_confirmed' as const,
  }));
  await request(path + '/rating', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    ratings,
  });
  const preview = await request<{
    results: Array<{
      objectId: string;
      statement?: string;
      finalRating: string;
      masteryScore: number | null;
      masteryColor: string;
      stateWrite: boolean;
    }>;
    session: ReviewSessionResponse['session'];
  }>(path + '/submit', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    ratings,
  });
  expect(preview.results).toMatchObject([
    {
      objectId: 'a',
      statement: 'a核心主张需要证据支持',
      finalRating: 'good',
      masteryScore: 100,
      masteryColor: 'green',
      stateWrite: false,
    },
  ]);
  expect(preview.session.draft?.results).toEqual(preview.results);
  const closed = await request<{
    results: Array<{
      objectId: string;
      statement?: string;
      finalRating: string;
      masteryScore: number | null;
      masteryColor: string;
      stateWrite: boolean;
    }>;
  }>(path + '/close', { requestId: randomUUID() });
  expect(closed.results).toMatchObject([
    {
      objectId: 'a',
      statement: 'a核心主张需要证据支持',
      finalRating: 'good',
      masteryScore: 100,
      masteryColor: 'green',
      stateWrite: true,
    },
  ]);
  expect(db.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(1);
});

it('opens a writable recall draft and restores an unanswered question', async () => {
  const { seed, start, next, request } = await setup();
  seed('a');
  const id = await start();
  const { question } = await next(id);
  const { session } = await request<ReviewSessionResponse>(
    '/v1/review/sessions/active',
  );
  expect(session.current).toEqual(question);
  expect(session.draft?.answerText).toBe('');
});

it('shows an unused prepared variant before answering, restores it and generates only after exhaustion', async () => {
  const { db, seed, start, next, request, upstream } = await setup();
  seed('a');
  db.exec(
    `INSERT INTO questions(id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,question_version,qc_status,used_count,created_at) VALUES('prepared','main','main','variant','备课题','[{"objectId":"a","text":"秘密答案"}]','["a"]','[]',1,'passed',0,'2026-01-01')`,
  );
  for (const stem of [
    '备课题',
    '将原理用于新的情境。',
    '请回忆这一部分的核心观点和依据。',
  ]) {
    const id = await start();
    const { leaseToken } = (await next(id)).question!;
    const path = '/v1/review/sessions/' + id;
    const { session } = await request<ReviewSessionResponse>(path + '/grade', {
      requestId: randomUUID(),
      leaseToken,
      answerText: '正确',
    });
    expect(session.stage).toBe('variant');
    expect(session.draft?.keywords).toEqual([]);
    expect(session.draft?.variant?.stem).toBe(stem);
    expect(session.draft?.variant?.answerPoints).toEqual([]);
    expect(
      (await request<ReviewSessionResponse>('/v1/review/sessions/active'))
        .session,
    ).toEqual(session);
    if (stem === '备课题') expect(upstream.getChatRequestCount()).toBe(1);
    await request(path + '/close', { requestId: randomUUID() });
  }
  expect(upstream.getChatRequestCount()).toBeGreaterThanOrEqual(6);
});
it('judges only omitted points from keyword extraction and compares every covered point against the variant answer', async () => {
  const { seed, cluster, start, next, request, calls, setMixedKeywordMode } =
    await setup();
  setMixedKeywordMode(true);
  seed('ab');
  cluster('ab');
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  await request(path + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '我记得',
  });
  await request(path + '/keywords', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '关键词',
  });
  await request(path + '/evidence', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
  });
  await request(path + '/variant', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '新情境',
  });
  expect(calls.keywords).toEqual([['b']]);
  expect(calls.grades).toEqual([['a', 'b'], ['b']]);
  expect(calls.canonicalTerms.grade.length).toBe(2);
  for (const terms of calls.canonicalTerms.grade) {
    expect(Array.isArray(terms)).toBe(true);
    expect(terms!.length).toBeGreaterThan(0);
    expect(terms).toContain('论点');
  }
  expect(calls.canonicalTerms.variantGrade.length).toBeGreaterThan(0);
  for (const terms of calls.canonicalTerms.variantGrade) {
    expect(Array.isArray(terms)).toBe(true);
    expect(terms!.length).toBeGreaterThan(0);
  }
  expect(
    (await request<ReviewSessionResponse>(path)).session.draft?.keywords,
  ).toEqual(['虚构', '支持', '主张', '证据', '核心', '需要']);
  const { session } = await request<ReviewSessionResponse>(path);
  expect(session.draft?.ratings.map((item) => item.objectId).sort()).toEqual([
    'a',
    'b',
  ]);
});
it('shows evidence only for points still missed after keyword retrieval', async () => {
  const { seed, cluster, start, next, request, setMiss, setMixedKeywordMode } =
    await setup();
  setMiss(true);
  seed('ab');
  cluster('ab');
  const id = await start();
  const question = (await next(id)).question!;
  const path = '/v1/review/sessions/' + id;
  await request(path + '/grade', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '初答遗漏',
  });
  setMixedKeywordMode(true);
  await request(path + '/keywords', {
    requestId: randomUUID(),
    leaseToken: question.leaseToken,
    answerText: '混合关键词',
  });
  const { session } = await request<ReviewSessionResponse>(path);
  expect(session.stage).toBe('evidence');
  expect(
    session.draft?.keywordJudgments.map(({ objectId, verdict }) => [
      objectId,
      verdict,
    ]),
  ).toEqual([
    ['a', 'hit'],
    ['b', 'missed'],
  ]);
});

it('keeps the real review queue within daily budgets through a fourteen-day synthetic soak', async () => {
  const { db, clock, seed, cluster, summary, start, next, submit, upstream } =
    await setup();
  const dailyNew = 6;
  const dailyTotal = 9;
  db.prepare('UPDATE runtime_settings SET daily_new=?,daily_total=?').run(
    dailyNew,
    dailyTotal,
  );
  // Two overdue groups predate the admission window. Thirteen days of new
  // admissions keep a one-day backlog until the final catch-up day.
  seed('abcdef', 'scheduled');
  cluster('abc', 5);
  cluster('def', 4);
  const pool = Array.from({ length: 78 }, (_, i) =>
    String.fromCharCode(0x4e00 + i),
  ).join('');
  seed(pool);
  for (let i = 0; i < pool.length; i += 3) cluster(pool.slice(i, i + 3));

  // A returning group reaches its third Easy during the soak. Use real
  // historical intervals since three Easy reviews normally take years.
  seed('xyz', 'scheduled');
  cluster('xyz');
  let state = createInitialFsrsCardState('2021-12-01T12:00:00Z');
  for (const rating of ['good', 'easy', 'easy'] as const)
    state = scheduleFsrsReview({ state, rating, nowIso: state.due }).after;
  expect(state.scheduledDays).toBeGreaterThan(90);
  expect(
    db
      .prepare(
        `UPDATE review_items SET fsrs_state_json=?, due_at=?, last_judged_local_day=?,
    last_rating='easy',first_reviewed_at=?,consecutive_easy=2 WHERE id IN ('x','y','z')`,
      )
      .run(
        JSON.stringify(state),
        state.due,
        state.lastReview!.slice(0, 10),
        state.lastReview,
      ).changes,
  ).toBe(3);
  const states =
    db.prepare(`SELECT k.id,k.status,k.state_version AS version,i.state_version AS itemVersion,
    i.consecutive_easy,i.is_stabilized,json_extract(i.fsrs_state_json,'$.scheduledDays') AS days
    FROM knowledge_objects k JOIN review_items i ON i.knowledge_object_id=k.id`);
  const reviewed = new Set<string>();
  const scheduled = new Set('abcdefxyz');
  for (let day = 0; day < 14; day++) {
    const today = await summary();
    const added = Math.min(dailyNew, pool.length - day * dailyNew);
    expect(today).toMatchObject({
      localDay: clock.toIsoString().slice(0, 10),
      remainingNew: dailyNew,
      remainingTotal: dailyTotal,
      dueCount: day === 0 ? 9 : 6,
      newCount: 6,
      waitingCount: pool.length - day * dailyNew - added,
      backlogCount: day === 13 ? 0 : 6,
    });
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS n FROM review_items WHERE admitted_local_day=?',
        )
        .get(today.localDay)?.n,
    ).toBe(added);
    for (const row of db
      .prepare(
        'SELECT knowledge_object_id FROM review_items WHERE admitted_local_day=?',
      )
      .all(today.localDay)) {
      const id = String(row.knowledge_object_id);
      expect(scheduled.has(id)).toBe(false);
      scheduled.add(id);
    }
    const served = new Set<string>();
    for (let group = 0; group < today.groupCount; group++) {
      const sessionId = await start();
      const { question } = await next(sessionId);
      expect(question?.coverage).toHaveLength(3);
      for (const point of question!.coverage) {
        expect(reviewed.has(point.objectId)).toBe(false);
        served.add(point.objectId);
        reviewed.add(point.objectId);
      }
      await submit(sessionId, question!);
    }
    expect(served.size).toBe(today.dueCount);
    const reservations = db
      .prepare(
        `SELECT count(*) FILTER(WHERE kind='new') AS fresh,
      count(*) FILTER(WHERE kind='total') AS total, count(*) FILTER(WHERE consumed_at IS NULL) AS held
      FROM review_reservations WHERE local_day=?`,
      )
      .get(today.localDay)!;
    expect(reservations.fresh).toBeLessThanOrEqual(dailyNew);
    expect(reservations.total).toBeLessThanOrEqual(dailyTotal);
    expect(reservations).toEqual({
      fresh: today.newCount,
      total: served.size,
      held: 0,
    });
    expect(
      db
        .prepare('SELECT review_item_id FROM review_logs WHERE local_day=?')
        .all(today.localDay)
        .map((row) => row.review_item_id)
        .sort(),
    ).toEqual([...served].sort());
    expect(await summary()).toMatchObject({
      dueCount: 0,
      remainingNew: 0,
      remainingTotal: dailyTotal - served.size,
      backlogCount: today.backlogCount,
    });
    const rows = states.all();
    expect(rows).toHaveLength(87);
    expect(rows.filter((row) => row.status === 'judged')).toHaveLength(
      today.waitingCount,
    );
    for (const row of rows) {
      const id = String(row.id);
      const written = Number(reviewed.has(id));
      const admitted = pool.includes(id) && scheduled.has(id);
      expect(row.status).toBe(scheduled.has(id) ? 'scheduled' : 'judged');
      expect(row.version).toBe(1 + Number(admitted) + written);
      expect(row.itemVersion).toBe(1 + written);
      expect(row.consecutive_easy).toBe(('xyz'.includes(id) ? 2 : 0) + written);
      expect(row.is_stabilized).toBe(
        Number(Number(row.consecutive_easy) >= 3 && Number(row.days) > 90),
      );
    }
    expect(rows.filter((row) => row.is_stabilized)).toHaveLength(3);
    if (day < 13) clock.advanceBy(86_400_000);
  }
  expect(reviewed.size).toBe(87);
  expect(upstream.getChatRequestCount()).toBeGreaterThan(0);
}, 30000);
