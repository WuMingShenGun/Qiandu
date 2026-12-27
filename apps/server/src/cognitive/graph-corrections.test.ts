import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildBookGraphRoute,
  buildGraphCorrectionsRoute,
  buildHiddenGraphItemsRoute,
  buildResolveGraphCorrectionRoute,
  createInitialFsrsCardState,
  createManualClock,
  scheduleFsrsReview,
  type ApplyGraphCorrectionRequest,
  type ApplyGraphCorrectionResponse,
  type BookGraphResponse,
  type FsrsCardState,
  type HiddenGraphItemsResponse,
  type QuoteAnchor,
  type ResolveMergeCorrectionResponse,
  type ReviewQueueSummaryResponse,
} from '@qiandu/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createQianduServer } from '../http/server.ts';
import { computeActiveL2Denominator } from './book-quota.ts';
import { storeExtraction } from './prep-artifacts.ts';
import { clearPrepHistory } from './prep-rerun.ts';
import { readPost } from './post-reading-store.ts';
import type { BookChapterSummary } from '@qiandu/shared';

const BOOK_ID = 'book-gc';
const CHAPTER_ID = 'ch-1';

// Deterministic 400-char page text where every substring slice is unique
const PAGE_TEXT = Array.from(
  { length: 40 },
  (_, i) => `${String(i).padStart(2, '0')}abcdefgh`,
).join('');

function makeAnchor(
  page: number,
  startOffset: number,
  endOffset: number,
  quote?: string,
): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset,
    endOffset,
    contextBefore: PAGE_TEXT.slice(Math.max(0, startOffset - 20), startOffset),
    contextAfter: PAGE_TEXT.slice(endOffset, endOffset + 20),
    quote: quote ?? PAGE_TEXT.slice(startOffset, endOffset),
  };
}

function makeFsrsState(
  stability: number,
  nowIso: string,
  reps = 2,
): FsrsCardState {
  const base = createInitialFsrsCardState(nowIso);
  return {
    ...base,
    stability,
    difficulty: 5,
    elapsedDays: 3,
    scheduledDays: Math.max(1, Math.round(stability)),
    reps,
    state: 2,
    lastReview: '2026-01-01T00:00:00.000Z',
    due: '2026-01-02T00:00:00.000Z',
  };
}

describe('D80 graph corrections server & tiered rerun replay', () => {
  const clock = createManualClock('2026-01-10T00:00:00.000Z');
  let url: string;
  let db: DatabaseSync;

  beforeEach(async () => {
    const root = mkdtempSync(join(tmpdir(), 'graph-corrections-'));
    const server = createQianduServer({
      clock,
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir: root,
      webDistDir: root,
    });
    url = (await server.start()).url;
    db = server.getDatabase()!.db;
    clock.set('2026-01-10T00:00:00.000Z');

    // Configure an active cognitive book with a ready chapter and 100-char page text
    db.exec(`
      INSERT INTO books(id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, allow_outbound_content, reading_mode, created_at, updated_at)
      VALUES ('${BOOK_ID}', 'hash-gc', 'Graph Corrections', 'gc.pdf', 1, 'books/gc.pdf', 1, 'cognitive', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at, section_kind, prep_enabled, prep_start_physical_page, prep_end_physical_page)
      VALUES ('${CHAPTER_ID}', '${BOOK_ID}', 0, 'Chapter One', 1, 3, '1', '3', 'outline', 1, '2026-01-01T00:00:00.000Z', 'content', 1, 1, 3);
      INSERT INTO book_pages(book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, extracted_at)
      VALUES ('${BOOK_ID}', 1, 'native', '1', '${PAGE_TEXT}', '[]', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO chapter_prep_states(book_id, chapter_id, prep_mode, prompt_version, status, total_objects, total_clusters, usable_clusters, prepared_at, updated_at)
      VALUES ('${BOOK_ID}', '${CHAPTER_ID}', 'full', 'v3', 'ready', 3, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);

    // Enable review capability via real provider/model registration
    const provRes = await fetch(url + '/v1/providers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-1',
        displayName: 'Loop',
        baseUrl: 'http://127.0.0.1:9',
        defaultProtocol: 'openai-chat',
        apiKey: 'stub-secret-key-for-test-only',
      }),
    });
    expect(provRes.status).toBe(201);
    const modelRes = await fetch(url + '/v1/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-1',
        modelId: 'stub-model',
        contextWindow: 64000,
        maxOutput: 8192,
        enabled: true,
        tier: 'standard',
      }),
    });
    expect(modelRes.status).toBe(201);
    db.exec(
      "UPDATE runtime_settings SET ai_enabled=1, timezone='UTC', daily_new=10, daily_total=20",
    );

    return async () => {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    };
  });

  function seedObject(
    id: string,
    seq: number,
    anchors: QuoteAnchor[],
    options: {
      bookId?: string;
      chapterId?: string;
      statement?: string;
      status?: 'candidate' | 'judged' | 'scheduled' | 'disabled';
      importance?: number;
      fsrsState?: FsrsCardState;
      dueAt?: string;
      admittedLocalDay?: string | null;
      lastVerdict?: string | null;
    } = {},
  ) {
    const bookId = options.bookId ?? BOOK_ID;
    const chapterId = options.chapterId ?? CHAPTER_ID;
    const statement = options.statement ?? `Statement ${id}`;
    const status = options.status ?? 'candidate';
    const importance = options.importance ?? 4;
    db.prepare(
      `INSERT INTO knowledge_objects(id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'claim', ?, ?, ?, ?, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(
      id,
      bookId,
      chapterId,
      seq,
      statement,
      JSON.stringify(anchors),
      status,
      importance,
    );
    if (options.fsrsState) {
      const itemId = `ri-${id}`;
      db.prepare(
        `INSERT INTO review_items(id, book_id, knowledge_object_id, fsrs_state_json, due_at, last_verdict, last_rating, admitted_local_day, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'good', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run(
        itemId,
        bookId,
        id,
        JSON.stringify(options.fsrsState),
        options.dueAt ?? '2026-01-02T00:00:00.000Z',
        options.lastVerdict ?? 'hit',
        options.admittedLocalDay === undefined
          ? '2026-01-01'
          : options.admittedLocalDay,
      );
      return itemId;
    }
    return null;
  }

  function seedCluster(
    id: string,
    seq: number,
    childIds: string[],
    anchors: QuoteAnchor[],
    options: {
      bookId?: string;
      chapterId?: string;
      claim?: string;
      stale?: number;
    } = {},
  ) {
    db.prepare(
      `INSERT INTO argument_clusters(id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, 4, ?, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(
      id,
      options.bookId ?? BOOK_ID,
      options.chapterId ?? CHAPTER_ID,
      seq,
      options.claim ?? `Claim ${id}`,
      JSON.stringify(anchors),
      JSON.stringify(childIds),
      JSON.stringify(
        childIds.map((childId) => ({
          id: childId,
          statement: `Snap ${childId}`,
        })),
      ),
      options.stale ?? 0,
    );
  }

  async function applyCorrection(
    body: ApplyGraphCorrectionRequest,
    expectedStatus = 200,
    bookId = BOOK_ID,
  ) {
    const res = await fetch(url + buildGraphCorrectionsRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(expectedStatus);
    return res.json();
  }

  async function resolveCorrection(
    correctionId: string,
    decision: 'confirm' | 'cancel',
    expectedStatus = 200,
    bookId = BOOK_ID,
  ) {
    const res = await fetch(
      url + buildResolveGraphCorrectionRoute(bookId, correctionId),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision }),
      },
    );
    expect(res.status).toBe(expectedStatus);
    return res.json();
  }

  async function getGraph(bookId = BOOK_ID): Promise<BookGraphResponse> {
    const res = await fetch(url + buildBookGraphRoute(bookId));
    expect(res.status).toBe(200);
    return (await res.json()) as BookGraphResponse;
  }

  async function getHidden(
    bookId = BOOK_ID,
  ): Promise<HiddenGraphItemsResponse> {
    const res = await fetch(url + buildHiddenGraphItemsRoute(bookId));
    expect(res.status).toBe(200);
    return (await res.json()) as HiddenGraphItemsResponse;
  }

  async function getReviewQueue(): Promise<ReviewQueueSummaryResponse> {
    const res = await fetch(url + '/v1/review/summary');
    expect(res.status).toBe(200);
    return (await res.json()) as ReviewQueueSummaryResponse;
  }

  it('hides and restores an L2 node without mutating FSRS state, excluding it from graph, review queue, and dynamic denominator', async () => {
    const scheduled = scheduleFsrsReview({
      state: createInitialFsrsCardState('2026-01-01T00:00:00.000Z'),
      rating: 'good',
      nowIso: '2026-01-01T00:00:00.000Z',
      targetRetention: 0.8,
    }).after;
    const dueState = { ...scheduled, due: '2026-01-02T00:00:00.000Z' };
    seedObject('ko-1', 0, [makeAnchor(1, 0, 100, 'a'.repeat(100))], {
      status: 'scheduled',
      fsrsState: dueState,
      dueAt: '2026-01-02T00:00:00.000Z',
    });
    seedObject('ko-2', 1, [makeAnchor(1, 100, 200, 'a'.repeat(100))], {
      status: 'scheduled',
      fsrsState: dueState,
      dueAt: '2026-01-02T00:00:00.000Z',
    });
    seedObject('ko-3', 2, [makeAnchor(1, 200, 300, 'a'.repeat(100))], {
      status: 'scheduled',
      fsrsState: dueState,
      dueAt: '2026-01-02T00:00:00.000Z',
    });
    seedCluster(
      'cl-1',
      0,
      ['ko-1', 'ko-2', 'ko-3'],
      [makeAnchor(1, 0, 300, 'a'.repeat(300))],
    );

    const originalFsrsJson = String(
      db
        .prepare(
          "SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id='ko-1'",
        )
        .get()!.fsrs_state_json,
    );
    expect(computeActiveL2Denominator(db, BOOK_ID)).toBe(3);
    expect((await getReviewQueue()).dueCount).toBe(3);

    const hiddenRes = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-1',
    })) as ApplyGraphCorrectionResponse;
    expect(hiddenRes.correctionId).toBeTruthy();

    // Graph excludes hidden L2
    const afterHideGraph = await getGraph();
    expect(afterHideGraph.objects.map((o) => o.id)).toEqual(['ko-2', 'ko-3']);

    // Review queue excludes hidden L2
    expect((await getReviewQueue()).dueCount).toBe(2);

    // Dynamic denominator drops by 1
    expect(computeActiveL2Denominator(db, BOOK_ID)).toBe(2);

    // FSRS state is byte-for-byte unchanged
    const hiddenFsrsJson = String(
      db
        .prepare(
          "SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id='ko-1'",
        )
        .get()!.fsrs_state_json,
    );
    expect(hiddenFsrsJson).toBe(originalFsrsJson);

    // Restoring marks correction revoked and restores everything losslessly
    await applyCorrection({
      kind: 'restore_node',
      correctionId: hiddenRes.correctionId!,
    });
    const afterRestoreRow = db
      .prepare(
        'SELECT review_status, revoked_at FROM graph_corrections WHERE id=?',
      )
      .get(hiddenRes.correctionId!) as {
      review_status: string;
      revoked_at: string | null;
    };
    expect(afterRestoreRow.review_status).toBe('revoked');
    expect(afterRestoreRow.revoked_at).toBeTruthy();

    const afterRestoreGraph = await getGraph();
    expect(afterRestoreGraph.objects.map((o) => o.id)).toEqual([
      'ko-1',
      'ko-2',
      'ko-3',
    ]);
    expect((await getReviewQueue()).dueCount).toBe(3);
    expect(computeActiveL2Denominator(db, BOOK_ID)).toBe(3);
  });

  it('supports L1 hide with cascadeChildren true/false and single cascaded L2 restore', async () => {
    seedObject('ko-1', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))]);
    seedObject('ko-2', 1, [makeAnchor(1, 50, 100, 'a'.repeat(50))]);
    seedObject('ko-3', 2, [makeAnchor(1, 100, 150, 'a'.repeat(50))]);
    seedCluster(
      'cl-1',
      0,
      ['ko-1', 'ko-2', 'ko-3'],
      [makeAnchor(1, 0, 150, 'a'.repeat(150))],
    );

    // cascadeChildren: false leaves children visible as unclustered nodes
    const noCascade = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l1',
      targetId: 'cl-1',
      cascadeChildren: false,
    })) as ApplyGraphCorrectionResponse;
    let g = await getGraph();
    expect(g.clusters).toHaveLength(0);
    expect(g.objects.map((o) => o.id)).toEqual(['ko-1', 'ko-2', 'ko-3']);

    await applyCorrection({
      kind: 'restore_node',
      correctionId: noCascade.correctionId!,
    });

    // cascadeChildren: true (default) hides children along with cluster
    const cascaded = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l1',
      targetId: 'cl-1',
      cascadeChildren: true,
    })) as ApplyGraphCorrectionResponse;
    g = await getGraph();
    expect(g.clusters).toHaveLength(0);
    expect(g.objects).toHaveLength(0);

    // Restore a single cascaded L2: removes it from parent payload_json.cascadeObjectIds
    await applyCorrection({
      kind: 'restore_node',
      targetLayer: 'l2',
      targetId: 'ko-2',
    });
    g = await getGraph();
    expect(g.clusters).toHaveLength(0);
    expect(g.objects.map((o) => o.id)).toEqual(['ko-2']);

    const parentRow = db
      .prepare(
        'SELECT review_status, payload_json FROM graph_corrections WHERE id=?',
      )
      .get(cascaded.correctionId!) as {
      review_status: string;
      payload_json: string;
    };
    expect(parentRow.review_status).toBe('applied');
    expect(JSON.parse(parentRow.payload_json).cascadeObjectIds).toEqual([
      'ko-1',
      'ko-3',
    ]);

    // Restoring parent L1 restores everything remaining
    await applyCorrection({
      kind: 'restore_node',
      correctionId: cascaded.correctionId!,
    });
    g = await getGraph();
    expect(g.clusters.map((c) => c.id)).toEqual(['cl-1']);
    expect(g.objects.map((o) => o.id)).toEqual(['ko-1', 'ko-2', 'ko-3']);
  });

  it('marks clusters with < 3 active children stale (D72k), pauses their checkpoint, and clears stale on restore', async () => {
    seedObject('ko-1', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))]);
    seedObject('ko-2', 1, [makeAnchor(1, 50, 100, 'a'.repeat(50))]);
    seedObject('ko-3', 2, [makeAnchor(1, 100, 150, 'a'.repeat(50))]);
    seedCluster(
      'cl-1',
      0,
      ['ko-1', 'ko-2', 'ko-3'],
      [makeAnchor(1, 0, 150, 'a'.repeat(150))],
    );
    db.prepare(
      `INSERT INTO questions(id, book_id, chapter_id, cluster_id, question_type, stem, answer_points_json, coverage_object_ids_json, evidence_anchors_json, qc_status, created_at)
       VALUES ('q-cl1', ?, ?, 'cl-1', 'cluster_checkpoint', 'Explain cluster?', '[]', '["ko-1","ko-2","ko-3"]', '[]', 'passed', '2026-01-01T00:00:00.000Z')`,
    ).run(BOOK_ID, CHAPTER_ID);

    const hidden = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-1',
    })) as ApplyGraphCorrectionResponse;

    const g = await getGraph();
    expect(g.clusters).toHaveLength(1);
    expect(g.clusters[0]?.id).toBe('cl-1');
    expect(g.clusters[0]?.stale).toBe(true);
    expect(g.clusters[0]?.childObjectIds).toEqual(['ko-2', 'ko-3']);

    // Cluster checkpoint is paused (409 on hint)
    const hintRes = await fetch(
      url + `/v1/books/${BOOK_ID}/checkpoints/q-cl1/hint`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'hint-stale' }),
      },
    );
    expect(hintRes.status).toBe(409);

    // Restoring child brings active children back to 3 and auto-clears stale
    await applyCorrection({
      kind: 'restore_node',
      correctionId: hidden.correctionId!,
    });
    const restoredGraph = await getGraph();
    expect(restoredGraph.clusters[0]?.stale).toBe(false);
    expect(restoredGraph.clusters[0]?.childObjectIds).toEqual([
      'ko-1',
      'ko-2',
      'ko-3',
    ]);
  });

  it('deactivates and reactivates objects using knowledge_objects.status without writing graph_corrections', async () => {
    seedObject('ko-sched', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))], {
      status: 'scheduled',
      fsrsState: makeFsrsState(5, '2026-01-01T00:00:00.000Z'),
      admittedLocalDay: '2026-01-01',
    });
    seedObject('ko-judged', 1, [makeAnchor(1, 50, 100, 'a'.repeat(50))], {
      status: 'judged',
      fsrsState: makeFsrsState(2, '2026-01-01T00:00:00.000Z'),
      admittedLocalDay: null,
    });
    seedObject('ko-cand', 2, [makeAnchor(1, 100, 150, 'a'.repeat(50))], {
      status: 'candidate',
    });

    await applyCorrection({ kind: 'deactivate_object', objectId: 'ko-sched' });
    await applyCorrection({ kind: 'deactivate_object', objectId: 'ko-judged' });
    await applyCorrection({ kind: 'deactivate_object', objectId: 'ko-cand' });

    const countCorrections = db
      .prepare('SELECT count(*) AS n FROM graph_corrections WHERE book_id=?')
      .get(BOOK_ID) as { n: number };
    expect(countCorrections.n).toBe(0);

    for (const id of ['ko-sched', 'ko-judged', 'ko-cand']) {
      const row = db
        .prepare('SELECT status FROM knowledge_objects WHERE id=?')
        .get(id) as { status: string };
      expect(row.status).toBe('disabled');
    }
    expect(computeActiveL2Denominator(db, BOOK_ID)).toBe(0);

    await applyCorrection({ kind: 'activate_object', objectId: 'ko-sched' });
    await applyCorrection({ kind: 'activate_object', objectId: 'ko-judged' });
    await applyCorrection({ kind: 'activate_object', objectId: 'ko-cand' });

    expect(
      (
        db
          .prepare("SELECT status FROM knowledge_objects WHERE id='ko-sched'")
          .get() as { status: string }
      ).status,
    ).toBe('scheduled');
    expect(
      (
        db
          .prepare("SELECT status FROM knowledge_objects WHERE id='ko-judged'")
          .get() as { status: string }
      ).status,
    ).toBe('judged');
    expect(
      (
        db
          .prepare("SELECT status FROM knowledge_objects WHERE id='ko-cand'")
          .get() as { status: string }
      ).status,
    ).toBe('candidate');
    expect(computeActiveL2Denominator(db, BOOK_ID)).toBe(3);
  });

  it('merges L2 nodes (C4) keeping primaryId entity, higher stability FSRS state, all review_logs, unioned anchors, and deduplicated edges', async () => {
    const stateA = makeFsrsState(2.5, '2026-01-01T00:00:00.000Z', 1);
    const stateB = makeFsrsState(14.0, '2026-01-05T00:00:00.000Z', 2);
    const itemA = seedObject(
      'ko-a',
      0,
      [makeAnchor(1, 0, 100, 'a'.repeat(100))],
      {
        status: 'scheduled',
        fsrsState: stateA,
        dueAt: '2026-01-04T00:00:00.000Z',
      },
    )!;
    const itemB = seedObject(
      'ko-b',
      1,
      [makeAnchor(1, 100, 200, 'a'.repeat(100))],
      {
        status: 'scheduled',
        fsrsState: stateB,
        dueAt: '2026-01-20T00:00:00.000Z',
      },
    )!;
    seedObject('ko-c', 2, [makeAnchor(1, 200, 300, 'a'.repeat(100))]);
    seedCluster(
      'cl-1',
      0,
      ['ko-a', 'ko-b', 'ko-c'],
      [makeAnchor(1, 0, 300, 'a'.repeat(300))],
    );

    // 1 review log on A, 2 review logs on B
    const insertLog = db.prepare(
      `INSERT INTO review_logs(id, book_id, review_item_id, learning_event_id, rating, rating_source, scheduler_before_json, scheduler_after_json, local_day, reviewed_at)
       VALUES (?, ?, ?, NULL, 'good', 'user_confirmed', '{}', '{}', '2026-01-01', ?)`,
    );
    insertLog.run('log-a1', BOOK_ID, itemA, '2026-01-01T00:00:00.000Z');
    insertLog.run('log-b1', BOOK_ID, itemB, '2026-01-02T00:00:00.000Z');
    insertLog.run('log-b2', BOOK_ID, itemB, '2026-01-05T00:00:00.000Z');

    // Edges: A->B (becomes self-loop -> deleted), A->C, B->C (duplicate -> deleted), C->B (repointed to C->A)
    const anchor = JSON.stringify(makeAnchor(1, 0, 10, 'a'.repeat(10)));
    const insertEdge = db.prepare(
      `INSERT INTO knowledge_edges(id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES (?, ?, 'l2', ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
    );
    insertEdge.run('e-ab', BOOK_ID, 'ko-a', 'ko-b', 'support', anchor);
    insertEdge.run('e-ac', BOOK_ID, 'ko-a', 'ko-c', 'support', anchor);
    insertEdge.run('e-bc', BOOK_ID, 'ko-b', 'ko-c', 'support', anchor);
    insertEdge.run('e-cb', BOOK_ID, 'ko-c', 'ko-b', 'contrast', anchor);

    // Reject self-merge (400), cross-layer (422), cross-book (422)
    await applyCorrection(
      {
        kind: 'merge_node',
        targetLayer: 'l2',
        primaryId: 'ko-a',
        secondaryId: 'ko-a',
      },
      400,
    );
    await applyCorrection(
      {
        kind: 'merge_node',
        targetLayer: 'l2',
        primaryId: 'ko-a',
        secondaryId: 'cl-1',
      },
      422,
    );
    db.exec(`
      INSERT INTO books(id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, created_at, updated_at)
      VALUES ('book-other', 'hash-other', 'Other', 'other.pdf', 1, 'books/other.pdf', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at, prep_start_physical_page, prep_end_physical_page)
      VALUES ('ch-other', 'book-other', 0, 'Other Ch', 1, 1, '1', '1', 'outline', 1, '2026-01-01T00:00:00.000Z', 1, 1);
    `);
    seedObject('ko-other', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))], {
      bookId: 'book-other',
      chapterId: 'ch-other',
    });
    await applyCorrection(
      {
        kind: 'merge_node',
        targetLayer: 'l2',
        primaryId: 'ko-a',
        secondaryId: 'ko-other',
      },
      422,
    );

    const mergeRes = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-a',
      secondaryId: 'ko-b',
    })) as ApplyGraphCorrectionResponse;
    expect(mergeRes.mergePreview).toMatchObject({
      targetLayer: 'l2',
      keptId: 'ko-a',
      mergedId: 'ko-b',
      fsrsSourceId: 'ko-b',
      keptStability: 2.5,
      mergedStability: 14.0,
    });

    // Primary keeps higher stability state from B
    const primaryItemAfter = db
      .prepare(
        'SELECT id, fsrs_state_json, due_at FROM review_items WHERE knowledge_object_id=?',
      )
      .get('ko-a') as { id: string; fsrs_state_json: string; due_at: string };
    expect(JSON.parse(primaryItemAfter.fsrs_state_json).stability).toBe(14.0);
    expect(primaryItemAfter.due_at).toBe('2026-01-20T00:00:00.000Z');

    // Secondary review_item is gone
    expect(
      db
        .prepare('SELECT id FROM review_items WHERE knowledge_object_id=?')
        .get('ko-b'),
    ).toBeUndefined();

    // All 3 review_logs belong to primary's review_item_id
    const logs = db
      .prepare('SELECT id FROM review_logs WHERE review_item_id=? ORDER BY id')
      .all(primaryItemAfter.id) as Array<{ id: string }>;
    expect(logs.map((l) => l.id)).toEqual(['log-a1', 'log-b1', 'log-b2']);

    // Anchors unioned on A
    const g = await getGraph();
    const objA = g.objects.find((o) => o.id === 'ko-a')!;
    expect(objA.anchors).toHaveLength(2);
    expect(g.objects.map((o) => o.id)).toEqual(['ko-a', 'ko-c']);

    // Edges repointed cleanly without self-loops or duplicates
    expect(
      g.edges.map((e) => `${e.sourceId}->${e.targetId}:${e.edgeType}`).sort(),
    ).toEqual(['ko-a->ko-c:support', 'ko-c->ko-a:contrast']);

    // Cluster now has 2 unique active children -> stale === true
    expect(g.clusters[0]?.childObjectIds).toEqual(['ko-a', 'ko-c']);
    expect(g.clusters[0]?.stale).toBe(true);
  });

  it('deletes and restores L1/L2 edges cleanly', async () => {
    seedObject('ko-1', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))]);
    seedObject('ko-2', 1, [makeAnchor(1, 50, 100, 'a'.repeat(50))]);
    seedCluster('cl-1', 0, ['ko-1'], [makeAnchor(1, 0, 50, 'a'.repeat(50))]);
    seedCluster('cl-2', 1, ['ko-2'], [makeAnchor(1, 50, 100, 'a'.repeat(50))]);
    const anchor = JSON.stringify(makeAnchor(1, 0, 10, 'a'.repeat(10)));
    db.prepare(
      `INSERT INTO knowledge_edges(id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES ('e-l2', ?, 'l2', 'ko-1', 'ko-2', 'support', ?, '2026-01-01T00:00:00.000Z'),
              ('e-l1', ?, 'l1', 'cl-1', 'cl-2', 'parallel', ?, '2026-01-01T00:00:00.000Z')`,
    ).run(BOOK_ID, anchor, BOOK_ID, anchor);

    const delL2 = (await applyCorrection({
      kind: 'delete_edge',
      targetLayer: 'l2',
      fromId: 'ko-1',
      toId: 'ko-2',
      relationType: 'support',
    })) as ApplyGraphCorrectionResponse;
    const delL1 = (await applyCorrection({
      kind: 'delete_edge',
      targetLayer: 'l1',
      fromId: 'cl-1',
      toId: 'cl-2',
      relationType: 'parallel',
    })) as ApplyGraphCorrectionResponse;

    expect((await getGraph()).edges).toHaveLength(0);

    await applyCorrection({
      kind: 'restore_edge',
      correctionId: delL2.correctionId!,
    });
    await applyCorrection({
      kind: 'restore_edge',
      correctionId: delL1.correctionId!,
    });
    expect((await getGraph()).edges).toHaveLength(2);
  });

  it('replays hide_node on rerun when overlap > 50% and enforces >= 85% unique double-sided threshold for merge_node', async () => {
    const chapterSummary: BookChapterSummary = {
      id: CHAPTER_ID,
      bookId: BOOK_ID,
      chapterIndex: 0,
      title: 'Chapter One',
      level: 1,
      startPhysicalPage: 1,
      endPhysicalPage: 3,
      startPrintedPage: '1',
      endPrintedPage: '3',
      source: 'outline',
      confidence: 1,
      sectionKind: 'content',
      kindSource: 'rule',
      kindConfidence: 1,
      kindDisagreement: false,
      prepEnabled: true,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const pages = [
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native' as const,
        canonicalText: PAGE_TEXT,
        paragraphs: [],
      },
    ];

    // Seed: H (hidden, will overlap 60%), U (hidden, will be unmatched),
    // A + B (merged, will overlap 90% / 90%), C + D (merged, will overlap 90% / 70%)
    seedObject('ko-h', 0, [makeAnchor(1, 0, 100)]);
    seedObject('ko-u', 1, [makeAnchor(1, 350, 400)]);
    seedObject('ko-a', 2, [makeAnchor(1, 100, 150)]);
    seedObject('ko-b', 3, [makeAnchor(1, 150, 200)]);
    seedObject('ko-c', 4, [makeAnchor(1, 200, 250)]);
    seedObject('ko-d', 5, [makeAnchor(1, 250, 300)]);

    const hideH = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-h',
    })) as ApplyGraphCorrectionResponse;
    const hideU = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-u',
    })) as ApplyGraphCorrectionResponse;
    const mergeAB = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-a',
      secondaryId: 'ko-b',
    })) as ApplyGraphCorrectionResponse;
    const mergeCD = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-c',
      secondaryId: 'ko-d',
    })) as ApplyGraphCorrectionResponse;

    // Simulate keep_history Stage 1 rerun with shifted spans:
    // - H': [0, 60] => Jaccard with [0, 100] is 60/100 = 0.60 (> 0.5)
    // - U: omitted => unmatched -> revoked
    // - A': [100, 145] => Jaccard with [100, 150] is 45/50 = 0.90 (>= 0.85)
    // - B': [150, 195] => Jaccard with [150, 200] is 45/50 = 0.90 (>= 0.85)
    // - C': [200, 245] => Jaccard with [200, 250] is 45/50 = 0.90 (>= 0.85)
    // - D': [250, 285] => Jaccard with [250, 300] is 35/50 = 0.70 (< 0.85)
    storeExtraction(
      db,
      chapterSummary,
      'hash-gc',
      pages,
      {
        readingUnits: [],
        objects: [
          {
            objectKey: 'h_new',
            objectType: 'claim',
            statement: 'H prime',
            importance: 4,
            anchors: [makeAnchor(1, 0, 60)],
          },
          {
            objectKey: 'a_new',
            objectType: 'claim',
            statement: 'A prime',
            importance: 4,
            anchors: [makeAnchor(1, 100, 145)],
          },
          {
            objectKey: 'b_new',
            objectType: 'claim',
            statement: 'B prime',
            importance: 4,
            anchors: [makeAnchor(1, 150, 195)],
          },
          {
            objectKey: 'c_new',
            objectType: 'claim',
            statement: 'C prime',
            importance: 4,
            anchors: [makeAnchor(1, 200, 245)],
          },
          {
            objectKey: 'd_new',
            objectType: 'claim',
            statement: 'D prime',
            importance: 4,
            anchors: [makeAnchor(1, 250, 285)],
          },
        ],
        edges: [],
      },
      '2026-01-12T00:00:00.000Z',
      true,
    );

    const statusOf = (id: string) =>
      db
        .prepare(
          'SELECT review_status, revoked_at, payload_json FROM graph_corrections WHERE id=?',
        )
        .get(id) as {
        review_status: string;
        revoked_at: string | null;
        payload_json: string;
      };

    // 60% hide_node stays applied
    expect(statusOf(hideH.correctionId!).review_status).toBe('applied');
    // Unmatched hide_node is revoked with reason
    expect(statusOf(hideU.correctionId!).review_status).toBe('revoked');
    expect(
      JSON.parse(statusOf(hideU.correctionId!).payload_json).revokeReason,
    ).toBe('unmatched_after_rerun');
    // 90% / 90% merge_node stays applied automatically
    expect(statusOf(mergeAB.correctionId!).review_status).toBe('applied');
    // 90% / 70% merge_node drops to needs_confirm WITHOUT swallowing D'
    expect(statusOf(mergeCD.correctionId!).review_status).toBe('needs_confirm');

    const g = await getGraph();
    const visibleStatements = g.objects.map((o) => o.statement).sort();
    // H' is hidden, B' is merged into A', while C' and D' BOTH stay visible and independent!
    expect(visibleStatements).toEqual(['A prime', 'C prime', 'D prime']);
    expect(g.pendingMergeConfirmations).toHaveLength(1);
    const pending = g.pendingMergeConfirmations![0]!;
    expect(pending.correctionId).toBe(mergeCD.correctionId);
    expect(pending.reason).toBe('low_overlap');
    expect(pending.primaryOverlap).toBeCloseTo(0.9, 2);
    expect(pending.secondaryOverlap).toBeCloseTo(0.7, 2);

    // Confirming the pending merge executes the merge and sets applied
    const resolved = (await resolveCorrection(
      mergeCD.correctionId!,
      'confirm',
    )) as ResolveMergeCorrectionResponse;
    expect(resolved.status).toBe('applied');
    const afterConfirm = await getGraph();
    expect(afterConfirm.pendingMergeConfirmations).toEqual([]);
    expect(afterConfirm.objects.map((o) => o.statement).sort()).toEqual([
      'A prime',
      'C prime',
    ]);
  });

  it('cancels a needs_confirm merge leaving both nodes independent and revokes the record', async () => {
    const chapterSummary: BookChapterSummary = {
      id: CHAPTER_ID,
      bookId: BOOK_ID,
      chapterIndex: 0,
      title: 'Chapter One',
      level: 1,
      startPhysicalPage: 1,
      endPhysicalPage: 3,
      startPrintedPage: '1',
      endPrintedPage: '3',
      source: 'outline',
      confidence: 1,
      sectionKind: 'content',
      kindSource: 'rule',
      kindConfidence: 1,
      kindDisagreement: false,
      prepEnabled: true,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const pages = [
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native' as const,
        canonicalText: PAGE_TEXT,
        paragraphs: [],
      },
    ];
    seedObject('ko-c', 0, [makeAnchor(1, 0, 100)]);
    seedObject('ko-d', 1, [makeAnchor(1, 100, 200)]);
    const mergeCD = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-c',
      secondaryId: 'ko-d',
    })) as ApplyGraphCorrectionResponse;

    storeExtraction(
      db,
      chapterSummary,
      'hash-gc',
      pages,
      {
        readingUnits: [],
        objects: [
          {
            objectKey: 'c_new',
            objectType: 'claim',
            statement: 'C prime',
            importance: 4,
            anchors: [makeAnchor(1, 0, 90)],
          },
          {
            objectKey: 'd_new',
            objectType: 'claim',
            statement: 'D prime',
            importance: 4,
            anchors: [makeAnchor(1, 100, 170)],
          },
        ],
        edges: [],
      },
      '2026-01-12T00:00:00.000Z',
      true,
    );

    const resolved = (await resolveCorrection(
      mergeCD.correctionId!,
      'cancel',
    )) as ResolveMergeCorrectionResponse;
    expect(resolved.status).toBe('revoked');

    const g = await getGraph();
    expect(g.pendingMergeConfirmations).toEqual([]);
    expect(g.objects.map((o) => o.statement).sort()).toEqual([
      'C prime',
      'D prime',
    ]);
  });

  it('clears graph_corrections on clearPrepHistory and lists manual + derived hidden items accurately', async () => {
    db.exec(`
      INSERT INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at, section_kind, prep_enabled, prep_start_physical_page, prep_end_physical_page)
      VALUES
        ('ch-front', '${BOOK_ID}', 1, 'Copyright', 4, 4, 'iv', 'iv', 'outline', 1, '2026-01-01T00:00:00.000Z', 'front_matter', 0, 4, 4),
        ('ch-off', '${BOOK_ID}', 2, 'Appendix Off', 5, 5, '5', '5', 'outline', 1, '2026-01-01T00:00:00.000Z', 'content', 0, 5, 5);
    `);
    seedObject('ko-1', 0, [makeAnchor(1, 0, 50, 'a'.repeat(50))]);
    seedObject('ko-2', 1, [makeAnchor(1, 50, 100, 'a'.repeat(50))]);
    seedObject('ko-front', 0, [makeAnchor(4, 0, 20, 'a'.repeat(20))], {
      chapterId: 'ch-front',
      statement: 'ISBN 123',
    });
    seedObject('ko-off', 0, [makeAnchor(5, 0, 20, 'a'.repeat(20))], {
      chapterId: 'ch-off',
      statement: 'Disabled chapter note',
    });
    seedCluster(
      'cl-1',
      0,
      ['ko-1', 'ko-2'],
      [makeAnchor(1, 0, 100, 'a'.repeat(100))],
    );
    const anchor = JSON.stringify(makeAnchor(1, 0, 10, 'a'.repeat(10)));
    db.prepare(
      `INSERT INTO knowledge_edges(id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES ('e-1', ?, 'l2', 'ko-1', 'ko-2', 'support', ?, '2026-01-01T00:00:00.000Z')`,
    ).run(BOOK_ID, anchor);

    await applyCorrection({
      kind: 'delete_edge',
      targetLayer: 'l2',
      fromId: 'ko-1',
      toId: 'ko-2',
      relationType: 'support',
    });
    await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l1',
      targetId: 'cl-1',
      cascadeChildren: true,
    });

    const hidden = await getHidden();
    expect(
      hidden.manualHiddenNodes.map((n) => [
        n.targetLayer,
        n.targetId,
        n.isCascadedChild,
      ]),
    ).toEqual([
      ['l1', 'cl-1', false],
      ['l2', 'ko-1', true],
      ['l2', 'ko-2', true],
    ]);
    expect(hidden.manualDeletedEdges).toHaveLength(1);
    expect(hidden.manualDeletedEdges[0]).toMatchObject({
      targetLayer: 'l2',
      fromId: 'ko-1',
      toId: 'ko-2',
      relationType: 'support',
      canRestore: true,
    });
    expect(hidden.derivedExcludedNodes).toEqual([
      {
        targetLayer: 'l2',
        targetId: 'ko-front',
        statement: 'ISBN 123',
        chapterId: 'ch-front',
        chapterTitle: 'Copyright',
        source: 'non_content_chapter',
        canRestore: false,
      },
      {
        targetLayer: 'l2',
        targetId: 'ko-off',
        statement: 'Disabled chapter note',
        chapterId: 'ch-off',
        chapterTitle: 'Appendix Off',
        source: 'prep_disabled_chapter',
        canRestore: false,
      },
    ]);

    // Post-reading store also excludes hidden objects & clusters
    const post = readPost(
      {
        db,
        clock,
        gateway: {} as never,
        capabilities: {} as never,
        prompts: {} as never,
      } as never,
      BOOK_ID,
      CHAPTER_ID,
    );
    expect(post.state.consolidation.objects).toHaveLength(0);
    expect(post.state.consolidation.clusters).toHaveLength(0);

    // clearPrepHistory clears all graph_corrections for whole book
    clearPrepHistory(db, BOOK_ID, undefined, '2026-01-13T00:00:00.000Z');
    const remaining = db
      .prepare('SELECT count(*) AS n FROM graph_corrections WHERE book_id=?')
      .get(BOOK_ID) as { n: number };
    expect(remaining.n).toBe(0);
  });

  it('merges L1 clusters (C4) unioning children/anchors, repointing l1 edges, and hiding the secondary cluster', async () => {
    seedObject('ko-1', 0, [makeAnchor(1, 0, 50)]);
    seedObject('ko-2', 1, [makeAnchor(1, 50, 100)]);
    seedObject('ko-3', 2, [makeAnchor(1, 100, 150)]);
    seedObject('ko-4', 3, [makeAnchor(1, 150, 200)]);
    seedCluster('cl-a', 0, ['ko-1', 'ko-2'], [makeAnchor(1, 0, 100)]);
    seedCluster('cl-b', 1, ['ko-2', 'ko-3'], [makeAnchor(1, 50, 150)]);
    seedCluster('cl-c', 2, ['ko-4'], [makeAnchor(1, 150, 200)]);
    const anchor = JSON.stringify(makeAnchor(1, 0, 10));
    db.prepare(
      `INSERT INTO knowledge_edges(id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES
         ('e-ab', ?, 'l1', 'cl-a', 'cl-b', 'parallel', ?, '2026-01-01T00:00:00.000Z'),
         ('e-ac', ?, 'l1', 'cl-a', 'cl-c', 'parallel', ?, '2026-01-01T00:00:00.000Z'),
         ('e-bc', ?, 'l1', 'cl-b', 'cl-c', 'parallel', ?, '2026-01-01T00:00:00.000Z'),
         ('e-cb', ?, 'l1', 'cl-c', 'cl-b', 'rebuttal', ?, '2026-01-01T00:00:00.000Z')`,
    ).run(BOOK_ID, anchor, BOOK_ID, anchor, BOOK_ID, anchor, BOOK_ID, anchor);
    db.prepare(
      `INSERT INTO questions(id, book_id, chapter_id, cluster_id, question_type, stem, answer_points_json, coverage_object_ids_json, evidence_anchors_json, qc_status, created_at)
       VALUES ('q-clb', ?, ?, 'cl-b', 'cluster_checkpoint', 'Secondary?', '[]', '["ko-2","ko-3"]', '[]', 'passed', '2026-01-01T00:00:00.000Z')`,
    ).run(BOOK_ID, CHAPTER_ID);

    const res = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l1',
      primaryId: 'cl-a',
      secondaryId: 'cl-b',
    })) as ApplyGraphCorrectionResponse;
    expect(res.mergePreview).toEqual({
      targetLayer: 'l1',
      keptId: 'cl-a',
      mergedId: 'cl-b',
    });

    const g = await getGraph();
    expect(g.clusters.map((c) => c.id)).toEqual(['cl-a', 'cl-c']);
    expect(g.clusters[0]?.childObjectIds).toEqual(['ko-1', 'ko-2', 'ko-3']);
    expect(g.clusters[0]?.anchors).toHaveLength(2);
    expect(g.clusters[0]?.stale).toBe(false);
    expect(
      g.edges.map((e) => `${e.sourceId}->${e.targetId}:${e.edgeType}`).sort(),
    ).toEqual(['cl-a->cl-c:parallel', 'cl-c->cl-a:rebuttal']);

    // Secondary cluster checkpoint is excluded from checkpoint list
    const cpRes = await fetch(
      url + `/v1/books/${BOOK_ID}/chapters/${CHAPTER_ID}/checkpoints`,
    );
    expect(cpRes.status).toBe(200);
    const cpJson = (await cpRes.json()) as {
      checkpoints: Array<{ questionId: string }>;
    };
    expect(cpJson.checkpoints).toEqual([]);
  });

  it('flags ambiguous and same-node merge replays as needs_confirm without physical merging', async () => {
    const chapterSummary: BookChapterSummary = {
      id: CHAPTER_ID,
      bookId: BOOK_ID,
      chapterIndex: 0,
      title: 'Chapter One',
      level: 1,
      startPhysicalPage: 1,
      endPhysicalPage: 3,
      startPrintedPage: '1',
      endPrintedPage: '3',
      source: 'outline',
      confidence: 1,
      sectionKind: 'content',
      kindSource: 'rule',
      kindConfidence: 1,
      kindDisagreement: false,
      prepEnabled: true,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const pages = [
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native' as const,
        canonicalText: PAGE_TEXT,
        paragraphs: [],
      },
    ];
    // Same-node collision case: A and B merged, rerun collapses both into one span overlapping both
    seedObject('ko-a', 0, [makeAnchor(1, 0, 60)]);
    seedObject('ko-b', 1, [makeAnchor(1, 50, 110)]);
    const sameMerge = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-a',
      secondaryId: 'ko-b',
    })) as ApplyGraphCorrectionResponse;

    // Ambiguous case: C matches two new nodes with >= 0.85 overlap
    seedObject('ko-c', 2, [makeAnchor(1, 200, 250)]);
    seedObject('ko-d', 3, [makeAnchor(1, 300, 350)]);
    const ambMerge = (await applyCorrection({
      kind: 'merge_node',
      targetLayer: 'l2',
      primaryId: 'ko-c',
      secondaryId: 'ko-d',
    })) as ApplyGraphCorrectionResponse;

    storeExtraction(
      db,
      chapterSummary,
      'hash-gc',
      pages,
      {
        readingUnits: [],
        objects: [
          {
            objectKey: 'ab_single',
            objectType: 'claim',
            statement: 'Collapsed AB',
            importance: 4,
            anchors: [makeAnchor(1, 0, 110)],
          },
          {
            objectKey: 'c_dup1',
            objectType: 'claim',
            statement: 'C dup 1',
            importance: 4,
            anchors: [makeAnchor(1, 200, 248)],
          },
          {
            objectKey: 'c_dup2',
            objectType: 'claim',
            statement: 'C dup 2',
            importance: 4,
            anchors: [makeAnchor(1, 200, 246)],
          },
          {
            objectKey: 'd_ok',
            objectType: 'claim',
            statement: 'D ok',
            importance: 4,
            anchors: [makeAnchor(1, 300, 348)],
          },
        ],
        edges: [],
      },
      '2026-01-12T00:00:00.000Z',
      true,
    );

    const g = await getGraph();
    const byId = new Map(
      g.pendingMergeConfirmations!.map((item) => [item.correctionId, item]),
    );
    expect(byId.get(sameMerge.correctionId!)?.reason).toBe('same_node');
    expect(byId.get(ambMerge.correctionId!)?.reason).toBe('ambiguous');
    expect(g.objects.map((o) => o.statement).sort()).toEqual([
      'C dup 1',
      'C dup 2',
      'Collapsed AB',
      'D ok',
    ]);
  });

  it('clears only the targeted chapter corrections on single-chapter clearPrepHistory', async () => {
    db.exec(`
      INSERT INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at, section_kind, prep_enabled, prep_start_physical_page, prep_end_physical_page)
      VALUES ('ch-2', '${BOOK_ID}', 1, 'Chapter Two', 4, 6, '4', '6', 'outline', 1, '2026-01-01T00:00:00.000Z', 'content', 1, 4, 6);
    `);
    seedObject('ko-ch1', 0, [makeAnchor(1, 0, 50)], { chapterId: CHAPTER_ID });
    seedObject('ko-ch2', 0, [makeAnchor(1, 50, 100)], { chapterId: 'ch-2' });
    const c1 = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-ch1',
    })) as ApplyGraphCorrectionResponse;
    const c2 = (await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-ch2',
    })) as ApplyGraphCorrectionResponse;

    clearPrepHistory(
      db,
      BOOK_ID,
      {
        id: CHAPTER_ID,
        bookId: BOOK_ID,
        chapterIndex: 0,
        title: 'Chapter One',
        level: 1,
        startPhysicalPage: 1,
        endPhysicalPage: 3,
        startPrintedPage: '1',
        endPrintedPage: '3',
        source: 'outline',
        confidence: 1,
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 1,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 1,
        prepEndPhysicalPage: 3,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      '2026-01-13T00:00:00.000Z',
    );
    const ids = (
      db
        .prepare('SELECT id FROM graph_corrections WHERE book_id=?')
        .all(BOOK_ID) as Array<{ id: string }>
    ).map((r) => r.id);
    expect(ids).toEqual([c2.correctionId]);
    expect(ids).not.toContain(c1.correctionId);
  });

  it('validates HTTP payloads and methods on correction routes', async () => {
    expect(
      (
        await fetch(url + buildGraphCorrectionsRoute(BOOK_ID), {
          method: 'GET',
        })
      ).status,
    ).toBe(405);
    expect(
      (await fetch(url + buildHiddenGraphItemsRoute(BOOK_ID) + '?extra=1'))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(url + buildGraphCorrectionsRoute(BOOK_ID), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'unknown_kind' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(url + buildResolveGraphCorrectionRoute(BOOK_ID, 'gc-1'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'maybe' }),
        })
      ).status,
    ).toBe(400);
  });

  it('rejects confirming a needs_confirm merge when a candidate node is already hidden', async () => {
    seedObject('ko-p', 0, [makeAnchor(1, 0, 100)]);
    seedObject('ko-s', 1, [makeAnchor(1, 100, 200)]);
    const pendingId = 'gc-pending-hidden';
    db.prepare(
      `INSERT INTO graph_corrections(
        id, book_id, target_layer, target_id, secondary_id, action_type,
        anchor_fingerprint_json, statement_snapshot, payload_json,
        review_status, created_at
      ) VALUES (?, ?, 'l2', 'ko-p', 'ko-s', 'merge_node', '{}', 'snap', ?, 'needs_confirm', '2026-01-01T00:00:00.000Z')`,
    ).run(
      pendingId,
      BOOK_ID,
      JSON.stringify({
        candidatePrimaryId: 'ko-p',
        candidateSecondaryId: 'ko-s',
        reason: 'low_overlap',
      }),
    );

    await applyCorrection({
      kind: 'hide_node',
      targetLayer: 'l2',
      targetId: 'ko-s',
    });

    const response = await fetch(
      url + buildResolveGraphCorrectionRoute(BOOK_ID, pendingId),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'confirm' }),
      },
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SUBMISSION_CONFLICT');
  });
});
