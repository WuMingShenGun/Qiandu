import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createManualClock,
  buildBookGraphRoute,
  REVIEW_API_ROUTES,
  type BookGraphResponse,
  createInitialFsrsCardState,
  scheduleFsrsReview,
  computeRetrievability,
  computeMasteryColor,
} from '@qiandu/shared';
import { expect, it, beforeEach } from 'vitest';
import { createQianduServer } from './server.ts';

const path = buildBookGraphRoute('book');
const clock = createManualClock('2026-01-01T00:00:00Z');
let url: string, db: import('node:sqlite').DatabaseSync;
beforeEach(async () => {
  clock.set('2026-01-01T00:00:00Z');
  const root = mkdtempSync(join(tmpdir(), 'graph-'));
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
  db.exec(`INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at) VALUES('book','hash','Recall','book.pdf',1,'books/book.pdf','now','now');
 INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,prep_start_physical_page,prep_end_physical_page) VALUES ('two','book',1,'Two',2,2,'2','2','outline',1,'now',2,2),('one','book',0,'One',1,1,'1','1','outline',1,'now',1,1);
 INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at) VALUES ('book',1,'native','1','    ﬁrst   point','[]',1,'now');`);
  return async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  };
});
async function graph(): Promise<BookGraphResponse> {
  const response = await fetch(url + path);
  expect(response.status).toBe(200);
  return response.json() as Promise<BookGraphResponse>;
}
it('reads an unprepared book and rejects unexpected input and trashed books', async () => {
  expect(await graph()).toMatchObject({
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    chapters: [
      {
        chapterId: 'one',
        chapterIndex: 0,
        title: 'One',
        level: 1,
        sectionKind: 'content',
        structureState: 'missing',
        read: false,
      },
      {
        chapterId: 'two',
        chapterIndex: 1,
        title: 'Two',
        level: 1,
        sectionKind: 'content',
        structureState: 'needs_ocr',
        read: false,
      },
    ],
    objects: [],
    clusters: [],
    edges: [],
  });
  expect((await fetch(url + path + '?x=1')).status).toBe(400);
  expect((await fetch(url + buildBookGraphRoute('bad/id'))).status).toBe(400);
  db.exec("UPDATE books SET deleted_at='now'");
  expect((await fetch(url + path)).status).toBe(404);
});

it('returns ordered chapter metadata and keeps non-content chapters out of the book graph', async () => {
  // readStructureStates has no ORDER BY; reverse unordered SELECT results so the
  // explicit chapter ordering cannot be masked by SQLite's chapter index scan.
  db.exec(`UPDATE book_chapters SET level=2 WHERE id='two';
    INSERT INTO book_chapters(id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_start_physical_page,prep_end_physical_page) VALUES ('preface','book',2,'Preface',1,1,1,'i','i','outline',1,'now','front_matter',1,1);
    PRAGMA reverse_unordered_selects = ON;`);
  const data = await graph();
  expect(data.chapters).toEqual([
    {
      chapterId: 'one',
      chapterIndex: 0,
      title: 'One',
      level: 1,
      sectionKind: 'content',
      structureState: 'missing',
      read: false,
    },
    {
      chapterId: 'two',
      chapterIndex: 1,
      title: 'Two',
      level: 2,
      sectionKind: 'content',
      structureState: 'needs_ocr',
      read: false,
    },
  ]);
});

const anchor = {
  kind: 'quote',
  physicalPage: 1,
  printedPage: '1',
  layerType: 'native',
  quote: 'point',
  startOffset: 6,
  endOffset: 11,
  contextBefore: 'first ',
  contextAfter: '',
};
function prepare() {
  db.exec(
    `INSERT INTO chapter_prep_states(chapter_id,book_id,status,prepared_at,updated_at) VALUES ('one','book','ready','now','now'),('two','book','ready','now','now');`,
  );
  const anchors = JSON.stringify([anchor]);
  for (const id of ['a', 'b', 'hidden', 'alone'])
    db.prepare(
      `INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,status,created_at,updated_at) VALUES (?,'book',?,'concept',?,?,?,'now','now')`,
    ).run(
      id,
      id === 'b' ? 'two' : 'one',
      id,
      anchors,
      id === 'hidden' ? 'disabled' : 'candidate',
    );
  for (const chapter of ['one', 'two'])
    db.prepare(
      `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at) VALUES (?,'book',?,1,?,?,'[]',?,'[]','now','now')`,
    ).run(
      chapter,
      chapter,
      chapter,
      anchors,
      JSON.stringify(chapter === 'one' ? ['a', 'hidden'] : ['a', 'b', 'a']),
    );
  for (const [id, layer, source, target, type] of [
    ['1', 'l1', 'one', 'two', 'rebuttal'],
    ['2', 'l2', 'a', 'b', 'support'],
    ['3', 'l2', 'a', 'hidden', 'example'],
    ['4', 'l1', 'one', 'gone', 'parallel'],
  ] as const)
    db.prepare(
      `INSERT INTO knowledge_edges VALUES (?,'book',?,?,?,?,?,'now')`,
    ).run(id, layer, source, target, type, JSON.stringify(anchor));
}
it('keeps unread structure, shared members, isolated points and directed evidence with visible endpoints', async () => {
  prepare();
  const data = await graph();
  expect(data.chapters[0]).toMatchObject({
    structureState: 'available',
    read: false,
  });
  expect(data.clusters).toMatchObject([
    { claim: 'one', childObjectIds: ['a'], coverage: 0, cascadeChildCount: 2 },
    { claim: 'two', childObjectIds: ['a', 'b'], anchors: [anchor] },
  ]);
  expect(data.disabledObjects).toMatchObject([
    { id: 'hidden', status: 'disabled' },
  ]);
  expect(data.objects.map((o) => o.id).sort()).toEqual(['a', 'alone', 'b']);
  expect(data.objects.every((o) => o.masteryColor === 'gray')).toBe(true);
  expect(data.edges).toMatchObject([
    {
      layer: 'l1',
      edgeType: 'rebuttal',
      sourceId: 'one',
      targetId: 'two',
      evidenceAnchor: anchor,
    },
    {
      layer: 'l2',
      edgeType: 'support',
      sourceId: 'a',
      targetId: 'b',
      evidenceAnchor: anchor,
    },
  ]);
});

function prepareOverduePoint() {
  prepare();
  const reviewedAt = '2025-01-01T00:00:00.000Z';
  const { after, dueAt } = scheduleFsrsReview({
    state: createInitialFsrsCardState(reviewedAt),
    rating: 'good',
    nowIso: reviewedAt,
  });
  db.exec("UPDATE knowledge_objects SET status='scheduled' WHERE id='a'");
  db.prepare(
    `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,created_at,updated_at) VALUES ('a','book','a',?,?,'hit','good',?,?)`,
  ).run(JSON.stringify(after), dueAt, reviewedAt, reviewedAt);
}

it('keeps coverage and retrieval while postponing a shared point until the deadline', async () => {
  prepareOverduePoint();
  const before = await graph();
  const point = before.objects.find((o) => o.id === 'a')!;
  expect(point.retrievability).toBeLessThan(0.6);
  expect(before.clusters).toMatchObject([
    { coverage: 1, hasRed: true },
    { coverage: 0.5, hasRed: true },
  ]);
  const response = await fetch(url + REVIEW_API_ROUTES.postponeDue, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'objects',
      bookId: 'book',
      objectIds: ['a'],
      days: 2,
      localDay: '2026-01-01',
      tzOffsetMinutes: 0,
    }),
  });
  expect(response.status).toBe(200);
  const postponedUntilAt = '2026-01-03T00:00:00.000Z';
  expect(await response.json()).toMatchObject({
    affectedItems: 1,
    postponedUntilAt,
  });
  const after = await graph();
  expect(after.objects.find((o) => o.id === 'a')).toMatchObject({
    exempt: true,
    inFreezeWindow: true,
    postponedUntilAt,
    retrievability: point.retrievability,
    masteryScore: point.masteryScore,
  });
  expect(after.clusters).toMatchObject([
    { coverage: 1, hasRed: false, hasYellow: false },
    { coverage: 0.5, hasRed: false, hasYellow: false },
  ]);
  clock.set(postponedUntilAt);
  const expired = await graph();
  expect(expired.objects.find((o) => o.id === 'a')).toMatchObject({
    exempt: false,
    inFreezeWindow: false,
    postponedUntilAt,
  });
  expect(expired.clusters[0]?.hasRed).toBe(true);
});

it('projects vacation immunity without a per-point date and keeps reflective graphs neutral', async () => {
  prepareOverduePoint();
  expect((await graph()).vacationPausedAt).toBeNull();
  const response = await fetch(url + REVIEW_API_ROUTES.vacationPause, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(200);
  const paused = await graph();
  expect(paused.vacationPausedAt).toBe(clock.toIsoString());
  expect(paused.objects.find((o) => o.id === 'a')).toMatchObject({
    exempt: true,
    postponedUntilAt: null,
  });
  expect(paused.clusters[0]?.hasRed).toBe(false);
  db.exec("UPDATE books SET reading_mode='reflective'");
  const neutral = await graph();
  expect(neutral.objects.find((o) => o.id === 'a')).toMatchObject({
    exempt: false,
    inFreezeWindow: false,
    postponedUntilAt: null,
  });
});

it('recomputes mastery at read time, keeps paused judgments and restores history after reflective navigation', async () => {
  prepare();
  const nowIso = clock.toIsoString();
  const { before, after, dueAt } = scheduleFsrsReview({
    state: createInitialFsrsCardState(nowIso),
    rating: 'again',
    nowIso,
  });
  for (const [id, status] of [
    ['a', 'judged'],
    ['b', 'paused_quota'],
  ] as const) {
    db.prepare('UPDATE knowledge_objects SET status=? WHERE id=?').run(
      status,
      id,
    );
    db.prepare(
      `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,created_at,updated_at) VALUES (?,'book',?,?,?,'missed','again',?,?)`,
    ).run(id, id, JSON.stringify(after), dueAt, nowIso, nowIso);
    db.prepare(
      `INSERT INTO review_logs VALUES (?,'book',?,NULL,'again','user_confirmed',?,?,'2026-01-01',?)`,
    ).run(id, id, JSON.stringify(before), JSON.stringify(after), nowIso);
  }
  const initial = await graph();
  expect(initial.chapters[0]?.read).toBe(true);
  expect(initial.objects.find((o) => o.id === 'a')).toMatchObject({
    reviewStability: after.stability,
    masteryScore: null,
    masteryColor: 'red',
    needsRelearn: true,
    waitingForAdmission: true,
    lastVerdict: 'missed',
    dueAt,
    reviewHistory: [{ rating: 'again', reviewedAt: nowIso }],
  });
  expect(initial.objects.find((o) => o.id === 'b')).toMatchObject({
    status: 'paused_quota',
    masteryScore: null,
    masteryColor: 'gray',
    needsRelearn: false,
    waitingForAdmission: false,
  });
  clock.set('2026-06-01T00:00:00Z');
  db.exec('UPDATE runtime_settings SET target_retention=0.9');
  expect(await graph()).toMatchObject({
    targetRetention: 0.9,
    redThreshold: 0.675,
    clusters: [
      { coverage: 1, hasRed: true },
      { coverage: 1, hasRed: true },
    ],
  });
  db.exec("UPDATE books SET reading_mode='reflective'");
  const neutral = await graph();
  expect(neutral.mode).toBe('reflective');
  expect(neutral.disabledObjects).toBeUndefined();
  expect(
    neutral.objects.every((item) => item.reviewStability === undefined),
  ).toBe(true);
  expect(neutral.objects.find((o) => o.id === 'a')).toMatchObject({
    masteryScore: null,
    masteryColor: 'gray',
    needsRelearn: false,
    reviewHistory: [],
    lastVerdict: null,
    dueAt: null,
    waitingForAdmission: false,
  });
  expect(neutral.clusters[0]).toMatchObject({ coverage: 0, hasRed: false });
  db.exec("UPDATE books SET reading_mode='cognitive'");
  expect((await graph()).objects.find((o) => o.id === 'a')).toMatchObject({
    masteryScore: null,
    masteryColor: 'red',
    needsRelearn: true,
    reviewHistory: [{ rating: 'again' }],
  });
});

it('restores live retrieval after a later non-again review on the graph', async () => {
  clock.set('2026-01-01T00:00:00Z');
  prepare();
  db.prepare("UPDATE knowledge_objects SET status='judged' WHERE id='a'").run();
  const againAt = clock.toIsoString();
  const again = scheduleFsrsReview({
    state: createInitialFsrsCardState(againAt),
    rating: 'again',
    nowIso: againAt,
  });
  db.prepare(
    `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,created_at,updated_at) VALUES ('a','book','a',?,?,'missed','again',?,?)`,
  ).run(JSON.stringify(again.after), again.dueAt, againAt, againAt);
  db.prepare(
    `INSERT INTO review_logs VALUES ('log-a','book','a',NULL,'again','user_confirmed',?,?,'2026-01-01',?)`,
  ).run(JSON.stringify(again.before), JSON.stringify(again.after), againAt);
  expect((await graph()).objects.find((o) => o.id === 'a')).toMatchObject({
    masteryScore: null,
    masteryColor: 'red',
    needsRelearn: true,
    lastVerdict: 'missed',
  });

  clock.set('2026-01-02T00:00:00Z');
  const goodAt = clock.toIsoString();
  const good = scheduleFsrsReview({
    state: again.after,
    rating: 'good',
    nowIso: goodAt,
  });
  db.prepare(
    `UPDATE review_items SET fsrs_state_json=?,due_at=?,last_verdict='hit',last_rating='good',updated_at=? WHERE id='a'`,
  ).run(JSON.stringify(good.after), good.dueAt, goodAt);
  db.prepare(
    `INSERT INTO review_logs VALUES ('log-b','book','a',NULL,'good','user_confirmed',?,?,'2026-01-02',?)`,
  ).run(JSON.stringify(good.before), JSON.stringify(good.after), goodAt);
  expect((await graph()).objects.find((o) => o.id === 'a')).toMatchObject({
    masteryScore: 100,
    masteryColor: 'green',
    needsRelearn: false,
    lastVerdict: 'hit',
    dueAt: good.dueAt,
  });

  const later = '2026-01-04T00:00:00Z';
  clock.set(later);
  const retrievability = computeRetrievability(good.after, later)!;
  expect((await graph()).objects.find((o) => o.id === 'a')).toMatchObject({
    masteryScore: Math.round(100 * retrievability),
    masteryColor: computeMasteryColor(retrievability, 0.8),
    needsRelearn: false,
  });
});

it('retains missing snapshot evidence as stale while suppressing disabled snapshots', async () => {
  prepare();
  const snapshots = ['lost', 'hidden'].map((id) => ({
    id,
    statement: id,
    objectType: 'claim',
    anchors: [anchor],
    stateVersion: 1,
  }));
  db.prepare(
    `UPDATE argument_clusters SET child_object_ids_json='["a","lost","hidden"]',child_snapshots_json=? WHERE id='one'`,
  ).run(JSON.stringify(snapshots));
  expect((await graph()).clusters[0]).toMatchObject({
    stale: true,
    childSnapshots: [{ statement: 'lost' }],
    childObjectIds: ['a'],
  });
});

it('orders legacy chapter clusters by earliest anchor ascending and normalizes returned clusterSeq', async () => {
  prepare();
  const anchorAt = (
    physicalPage: number,
    startOffset: number,
    endOffset: number,
  ) => JSON.stringify([{ ...anchor, physicalPage, startOffset, endOffset }]);
  // Give existing cluster 'one' a late anchor on page 3 with cluster_seq = 0.
  db.prepare(
    `UPDATE argument_clusters SET cluster_seq=0, anchors_json=?, importance=5 WHERE id='one'`,
  ).run(anchorAt(3, 0, 10));
  // Add an earlier cluster on page 1 offset 2 with higher cluster_seq = 2.
  db.prepare(
    `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES ('one_early','book','one',2,'early',?,'[]','["a"]','[]',3,'now','now')`,
  ).run(anchorAt(1, 2, 10));
  // Add a middle cluster on page 1 offset 12 with cluster_seq = 1.
  db.prepare(
    `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES ('one_mid','book','one',1,'mid',?,'[]','["a"]','[]',4,'now','now')`,
  ).run(anchorAt(1, 12, 20));
  const data = await graph();
  expect(
    data.clusters
      .filter((item) => item.chapterId === 'one')
      .map((item) => ({ id: item.id, clusterSeq: item.clusterSeq })),
  ).toEqual([
    { id: 'one_early', clusterSeq: 0 },
    { id: 'one_mid', clusterSeq: 1 },
    { id: 'one', clusterSeq: 2 },
  ]);
  expect(
    data.clusters
      .filter((item) => item.chapterId === 'two')
      .map((item) => ({ id: item.id, clusterSeq: item.clusterSeq })),
  ).toEqual([{ id: 'two', clusterSeq: 0 }]);
});
