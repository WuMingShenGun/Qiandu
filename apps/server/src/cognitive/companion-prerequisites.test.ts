import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { CompanionPrerequisiteSummary, QuoteAnchor } from '@qiandu/shared';
import {
  attachPrerequisiteJumpCards,
  classifyPrerequisiteState,
  loadOneHopPrerequisites,
  MAX_PREREQUISITES,
  rankPrerequisiteCandidates,
  type PrerequisiteCandidate,
} from './companion-prerequisites.ts';

const NOW = '2026-12-29T00:00:00.000Z';

function candidate(
  overrides: Partial<PrerequisiteCandidate> &
    Pick<PrerequisiteCandidate, 'kind' | 'id'>,
): PrerequisiteCandidate {
  return {
    label: `label-${overrides.id}`,
    importance: 3,
    chapterId: 'ch1',
    chapterTitle: '前一章',
    chapterIndex: 0,
    physicalPage: 2,
    relation: overrides.kind === 'l2' ? 'support' : 'parallel',
    ...overrides,
  };
}

function anchor(page: number, text: string): QuoteAnchor {
  const start = 0;
  const end = text.length;
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset: start,
    endOffset: end,
    quote: text,
    contextBefore: '',
    contextAfter: '',
  };
}

function createMemoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE books (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      allow_outbound_content INTEGER NOT NULL,
      import_status TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE book_chapters (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      chapter_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      section_kind TEXT NOT NULL,
      prep_enabled INTEGER NOT NULL
    );
    CREATE TABLE knowledge_objects (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      chapter_id TEXT,
      statement TEXT NOT NULL,
      anchors_json TEXT NOT NULL,
      status TEXT NOT NULL,
      importance INTEGER NOT NULL,
      is_orphaned INTEGER NOT NULL
    );
    CREATE TABLE argument_clusters (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      claim TEXT NOT NULL,
      anchors_json TEXT NOT NULL,
      importance INTEGER NOT NULL,
      stale INTEGER NOT NULL,
      is_orphaned INTEGER NOT NULL,
      child_object_ids_json TEXT NOT NULL
    );
    CREATE TABLE knowledge_edges (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      layer TEXT NOT NULL,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      edge_type TEXT NOT NULL
    );
    CREATE TABLE review_items (
      book_id TEXT NOT NULL,
      knowledge_object_id TEXT NOT NULL,
      fsrs_state_json TEXT NOT NULL,
      due_at TEXT NOT NULL,
      last_verdict TEXT,
      last_rating TEXT
    );
    CREATE TABLE learning_events (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      confirmed_at TEXT,
      superseded_by TEXT,
      point_judgments_json TEXT NOT NULL,
      final_rating TEXT,
      object_ids_json TEXT NOT NULL
    );
    CREATE TABLE graph_corrections (
      book_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      target_layer TEXT NOT NULL,
      target_id TEXT,
      secondary_id TEXT,
      statement_snapshot TEXT,
      payload_json TEXT NOT NULL,
      review_status TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE book_pages (
      book_id TEXT NOT NULL,
      physical_page INTEGER NOT NULL,
      printed_page TEXT NOT NULL,
      layer_type TEXT NOT NULL,
      canonical_text TEXT NOT NULL,
      has_native_text INTEGER NOT NULL
    );
  `);
  return db;
}

function seedLookupBook(db: DatabaseSync) {
  db.prepare(
    `INSERT INTO books (id, title, allow_outbound_content, import_status)
     VALUES ('book', '测试书', 1, 'readable')`,
  ).run();
  db.prepare(
    `INSERT INTO book_chapters (id, book_id, chapter_index, title, section_kind, prep_enabled)
     VALUES ('ch1', 'book', 0, '第一章 基础', 'content', 1),
       ('ch2', 'book', 1, '第二章 进阶', 'content', 1),
       ('ch_front', 'book', 0, '前置辅文', 'front_matter', 1),
       ('ch_off', 'book', 0, '停用备课章', 'content', 0)`,
  ).run();
  const objectStatement = db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, statement, anchors_json, status, importance, is_orphaned)
     VALUES (?, 'book', ?, ?, ?, ?, ?, ?)`,
  );
  objectStatement.run(
    'oA',
    'ch2',
    '目标知识 A',
    JSON.stringify([anchor(8, '目标知识 A 的原文')]),
    'candidate',
    4,
    0,
  );
  objectStatement.run(
    'oB',
    'ch2',
    '目标知识 B',
    JSON.stringify([anchor(9, '目标知识 B 的原文')]),
    'candidate',
    3,
    0,
  );
  objectStatement.run(
    'oDep',
    'ch1',
    '前置依赖知识点',
    JSON.stringify([anchor(2, '前置依赖知识点的原文')]),
    'candidate',
    5,
    0,
  );
  objectStatement.run(
    'oSupport',
    'ch1',
    '前置支持知识点',
    JSON.stringify([anchor(3, '前置支持知识点的原文')]),
    'scheduled',
    4,
    0,
  );
  objectStatement.run(
    'oContrast',
    'ch1',
    '前置对比知识点',
    JSON.stringify([anchor(4, '前置对比知识点的原文')]),
    'scheduled',
    4,
    0,
  );
  objectStatement.run(
    'oHidden',
    'ch1',
    '被隐藏的节点',
    JSON.stringify([anchor(2, '被隐藏的节点原文')]),
    'candidate',
    5,
    0,
  );
  objectStatement.run(
    'oDeleted',
    'ch1',
    '已删除边指向的节点',
    JSON.stringify([anchor(3, '已删除边指向的节点原文')]),
    'candidate',
    5,
    0,
  );
  objectStatement.run(
    'oDisabled',
    'ch1',
    '停用的节点',
    JSON.stringify([anchor(2, '停用的节点原文')]),
    'disabled',
    5,
    0,
  );
  objectStatement.run(
    'oCausal',
    'ch1',
    '前置因果知识点',
    JSON.stringify([anchor(4, '前置因果知识点的原文')]),
    'candidate',
    4,
    0,
  );
  objectStatement.run(
    'oFront',
    'ch_front',
    '辅文章节里的知识点',
    JSON.stringify([anchor(2, '辅文章节里的知识点原文')]),
    'candidate',
    5,
    0,
  );
  objectStatement.run(
    'oOff',
    'ch_off',
    '停用备课章里的知识点',
    JSON.stringify([anchor(2, '停用备课章里的知识点原文')]),
    'candidate',
    5,
    0,
  );
  const clusterStatement = db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, claim, anchors_json, importance, stale, is_orphaned, child_object_ids_json)
     VALUES (?, 'book', ?, ?, ?, ?, 0, 0, ?)`,
  );
  clusterStatement.run(
    'pPremise',
    'ch1',
    '前置前提论点',
    JSON.stringify([anchor(2, '前置前提论点原文')]),
    5,
    JSON.stringify(['pPremiseO']),
  );
  clusterStatement.run(
    'pAnswer',
    'ch1',
    '前置问题答案论点',
    JSON.stringify([anchor(3, '前置问题答案论点原文')]),
    4,
    JSON.stringify(['pAnswerO']),
  );
  clusterStatement.run(
    'pShared',
    'ch1',
    '共享成员的前序论点',
    JSON.stringify([anchor(5, '共享成员的前序论点原文')]),
    4,
    JSON.stringify(['oA']),
  );
  clusterStatement.run(
    'pDeletedL1',
    'ch1',
    '已删除 L1 边的前置论点',
    JSON.stringify([anchor(4, '已删除 L1 边的前置论点原文')]),
    5,
    JSON.stringify(['pDeletedL1O']),
  );
  clusterStatement.run(
    'cCurrent',
    'ch2',
    '当前论点',
    JSON.stringify([anchor(8, '当前论点原文')]),
    5,
    JSON.stringify(['oA', 'oB', 'oHidden', 'oDeleted', 'oDisabled']),
  );
  const edgeStatement = db.prepare(
    `INSERT INTO knowledge_edges (id, book_id, layer, source_id, target_id, edge_type)
     VALUES (?, 'book', ?, ?, ?, ?)`,
  );
  edgeStatement.run('eDep', 'l2', 'oDep', 'oA', 'dependency');
  edgeStatement.run('eSupport', 'l2', 'oSupport', 'oB', 'support');
  edgeStatement.run('eContrast', 'l2', 'oContrast', 'oA', 'contrast');
  edgeStatement.run('eCausal', 'l2', 'oCausal', 'oA', 'causal');
  edgeStatement.run('eHidden', 'l2', 'oHidden', 'oA', 'dependency');
  edgeStatement.run('eDeleted', 'l2', 'oDeleted', 'oA', 'dependency');
  edgeStatement.run('eDisabled', 'l2', 'oDisabled', 'oA', 'dependency');
  edgeStatement.run('eFront', 'l2', 'oFront', 'oA', 'dependency');
  edgeStatement.run('eOff', 'l2', 'oOff', 'oA', 'dependency');
  edgeStatement.run(
    'ePremise',
    'l1',
    'pPremise',
    'cCurrent',
    'premise_conclusion',
  );
  edgeStatement.run('eAnswer', 'l1', 'pAnswer', 'cCurrent', 'problem_answer');
  edgeStatement.run(
    'eDeletedL1',
    'l1',
    'pDeletedL1',
    'cCurrent',
    'premise_conclusion',
  );
  db.prepare(
    `INSERT INTO graph_corrections
       (book_id, action_type, target_layer, target_id, secondary_id, statement_snapshot, payload_json, review_status, revoked_at)
     VALUES ('book', 'hide_node', 'l2', 'oHidden', NULL, NULL, '{}', 'applied', NULL),
       ('book', 'delete_edge', 'l2', 'oDeleted', 'oA', 'dependency', '{}', 'applied', NULL),
       ('book', 'delete_edge', 'l1', 'pDeletedL1', 'cCurrent', 'premise_conclusion', '{}', 'applied', NULL)`,
  ).run();
  db.prepare(
    `INSERT INTO review_items (book_id, knowledge_object_id, fsrs_state_json, due_at, last_verdict, last_rating)
     VALUES ('book', 'oSupport', ?, '2027-12-29T00:00:00.000Z', 'hit', 'good'),
       ('book', 'oContrast', ?, '2025-12-29T00:00:00.000Z', 'missed', 'again')`,
  ).run(
    JSON.stringify({
      stability: 1000,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 365,
      reps: 2,
      lapses: 0,
      state: 2,
      lastReview: NOW,
      due: '2027-12-29T00:00:00.000Z',
    }),
    JSON.stringify({
      stability: 1,
      difficulty: 7,
      elapsedDays: 365,
      scheduledDays: 1,
      reps: 2,
      lapses: 1,
      state: 2,
      lastReview: '2025-01-01T00:00:00.000Z',
      due: '2025-12-29T00:00:00.000Z',
    }),
  );
}

describe('companion prerequisite three-state classification', () => {
  it('classifies athlete states across unlearned, weak_or_fading, and mastered boundaries', () => {
    expect(
      classifyPrerequisiteState({
        status: 'candidate',
        hasLearningRecord: true,
        everMissed: false,
        retrievability: 0.95,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('unlearned');
    expect(
      classifyPrerequisiteState({
        status: 'judged',
        hasLearningRecord: false,
        everMissed: false,
        retrievability: 0.95,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('unlearned');
    expect(
      classifyPrerequisiteState({
        status: 'scheduled',
        hasLearningRecord: true,
        everMissed: false,
        retrievability: 0.8,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('mastered');
    expect(
      classifyPrerequisiteState({
        status: 'scheduled',
        hasLearningRecord: true,
        everMissed: false,
        retrievability: 0.799,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('weak_or_fading');
    expect(
      classifyPrerequisiteState({
        status: 'scheduled',
        hasLearningRecord: true,
        everMissed: true,
        retrievability: 0.95,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('weak_or_fading');
    expect(
      classifyPrerequisiteState({
        status: 'scheduled',
        hasLearningRecord: true,
        everMissed: false,
        retrievability: 0.95,
        targetRetention: 0.8,
        overdue: true,
      }),
    ).toBe('weak_or_fading');
    expect(
      classifyPrerequisiteState({
        status: 'judged',
        hasLearningRecord: true,
        everMissed: false,
        retrievability: null,
        targetRetention: 0.8,
        overdue: false,
      }),
    ).toBe('weak_or_fading');
  });
});

describe('one-hop prerequisite ranking and SQL lookup', () => {
  it('dedupes, prioritizes prior/important/relation edges and caps at five candidates', () => {
    const candidates: PrerequisiteCandidate[] = [
      candidate({
        kind: 'l2',
        id: 'later-dependency',
        importance: 5,
        chapterIndex: 1,
        physicalPage: 10,
        relation: 'dependency',
      }),
      candidate({
        kind: 'l2',
        id: 'prior-low',
        importance: 2,
        chapterIndex: 0,
        physicalPage: 2,
        relation: 'contrast',
      }),
      candidate({
        kind: 'l2',
        id: 'prior-dep',
        importance: 5,
        chapterIndex: 0,
        physicalPage: 2,
        relation: 'dependency',
      }),
      candidate({
        kind: 'l2',
        id: 'prior-dep',
        importance: 3,
        chapterIndex: 0,
        physicalPage: 2,
        relation: 'support',
      }),
      candidate({
        kind: 'l1',
        id: 'prior-premise',
        importance: 4,
        chapterIndex: 0,
        physicalPage: 3,
        relation: 'premise_conclusion',
      }),
      candidate({
        kind: 'l1',
        id: 'prior-shared',
        importance: 4,
        chapterIndex: 0,
        physicalPage: 4,
        relation: 'shared_member',
      }),
      candidate({
        kind: 'l2',
        id: 'prior-support',
        importance: 4,
        chapterIndex: 0,
        physicalPage: 4,
        relation: 'support',
      }),
      candidate({
        kind: 'l1',
        id: 'same-page',
        importance: 5,
        chapterIndex: 1,
        physicalPage: 8,
        relation: 'rebuttal',
      }),
    ];
    const ranked = rankPrerequisiteCandidates(
      candidates,
      { currentChapterIndex: 1, currentPhysicalPage: 8 },
      5,
    );
    expect(ranked).toHaveLength(MAX_PREREQUISITES);
    expect(
      ranked.map((item) => `${item.kind}:${item.id}:${item.relation}`),
    ).toEqual([
      'l2:prior-dep:dependency',
      'l1:prior-premise:premise_conclusion',
      'l2:prior-support:support',
      'l1:prior-shared:shared_member',
      'l2:prior-low:contrast',
    ]);
  });

  it('loads L2 dependency/support/causal/contrast, L1 premise/answer edges and shared prior L1 members with three-state status', () => {
    const db = createMemoryDb();
    seedLookupBook(db);
    const result = loadOneHopPrerequisites(db, {
      bookId: 'book',
      clusterId: 'cCurrent',
      chapterId: 'ch2',
      chapterIndex: 1,
      clusterPage: 8,
      objectIds: ['oA', 'oB', 'oHidden', 'oDeleted', 'oDisabled'],
      nowIso: NOW,
      targetRetention: 0.8,
    });
    expect(result.length).toBeLessThanOrEqual(MAX_PREREQUISITES);
    expect(result).toHaveLength(5);
    const ids = result.map((item) => `${item.kind}:${item.id}`);
    expect(ids).toEqual([
      'l2:oDep',
      'l1:pPremise',
      'l2:oCausal',
      'l1:pAnswer',
      'l2:oSupport',
    ]);
    expect(ids).not.toContain('l2:oHidden');
    expect(ids).not.toContain('l2:oDeleted');
    expect(ids).not.toContain('l2:oDisabled');
    expect(ids).not.toContain('l2:oFront');
    expect(ids).not.toContain('l2:oOff');
    expect(ids).not.toContain('l1:pDeletedL1');
    expect(ids).not.toContain('l1:pShared');
    const byId = new Map(result.map((item) => [item.id, item]));
    expect(byId.get('oDep')?.state).toBe('unlearned');
    expect(byId.get('oSupport')?.state).toBe('mastered');
    expect(byId.get('oSupport')?.masteryScore).toBe(100);
    expect(byId.get('oCausal')?.relation).toBe('causal');
    expect(byId.get('oCausal')?.state).toBe('unlearned');
    expect(byId.get('pPremise')?.state).toBe('unlearned');
    expect(byId.get('pPremise')?.relation).toBe('premise_conclusion');
    expect(byId.get('pAnswer')?.relation).toBe('problem_answer');
  });

  it('filters deleted L1 edges and includes shared-member prior clusters when slots remain', () => {
    const db = createMemoryDb();
    seedLookupBook(db);
    // Free slots by disabling/orphaning competing candidates and narrow to oA.
    db.prepare(
      "UPDATE knowledge_objects SET status='disabled' WHERE id='oDep'",
    ).run();
    db.prepare(
      "UPDATE argument_clusters SET is_orphaned=1 WHERE id='pAnswer'",
    ).run();
    const result = loadOneHopPrerequisites(db, {
      bookId: 'book',
      clusterId: 'cCurrent',
      chapterId: 'ch2',
      chapterIndex: 1,
      clusterPage: 8,
      objectIds: ['oA'],
      nowIso: NOW,
      targetRetention: 0.8,
    });
    expect(result.map((item) => item.id)).toEqual([
      'pPremise',
      'oCausal',
      'oContrast',
      'pShared',
    ]);
    expect(result.map((item) => item.id)).not.toContain('pDeletedL1');
    expect(result.map((item) => item.id)).not.toContain('oFront');
    expect(result.map((item) => item.id)).not.toContain('oOff');
    const shared = result.find((item) => item.id === 'pShared');
    expect(shared).toMatchObject({
      kind: 'l1',
      id: 'pShared',
      label: '共享成员的前序论点',
      relation: 'shared_member',
      importance: 4,
      chapterId: 'ch1',
      chapterTitle: '第一章 基础',
      physicalPage: 5,
    });
  });

  it('loads one-hop prerequisites for zero-cluster chapters when clusterId is null', () => {
    const db = createMemoryDb();
    seedLookupBook(db);
    const result = loadOneHopPrerequisites(db, {
      bookId: 'book',
      clusterId: null,
      chapterId: 'ch2',
      chapterIndex: 1,
      clusterPage: 8,
      objectIds: ['oA'],
      nowIso: NOW,
      targetRetention: 0.8,
    });
    const ids = result.map((item) => `${item.kind}:${item.id}`);
    expect(ids).toEqual([
      'l2:oDep',
      'l2:oCausal',
      'l2:oContrast',
      'l1:pShared',
    ]);
    expect(
      result.every(
        (item) => item.kind !== 'l1' || item.relation === 'shared_member',
      ),
    ).toBe(true);
    expect(ids).not.toContain('l1:pPremise');
    expect(ids).not.toContain('l1:pAnswer');
  });

  it('attaches DB-verified JumpCards only for unlearned prerequisites and respects outbound authorization', () => {
    const db = createMemoryDb();
    seedLookupBook(db);
    db.prepare(
      `INSERT INTO book_pages (book_id, physical_page, printed_page, layer_type, canonical_text, has_native_text)
       VALUES ('book', 2, '2', 'native', '前置句。前置依赖知识点的原文在后面。', 1),
         ('book', 3, '3', 'native', '前置支持知识点的原文在这里。', 1)`,
    ).run();
    const prerequisites: CompanionPrerequisiteSummary[] = [
      {
        kind: 'l2',
        id: 'oDep',
        label: '前置依赖知识点',
        state: 'unlearned',
        importance: 5,
        chapterId: 'ch1',
        chapterTitle: '第一章 基础',
        physicalPage: 2,
        relation: 'dependency',
        marker: null,
        masteryScore: null,
        retrievability: null,
      },
      {
        kind: 'l2',
        id: 'oSupport',
        label: '前置支持知识点',
        state: 'mastered',
        importance: 4,
        chapterId: 'ch1',
        chapterTitle: '第一章 基础',
        physicalPage: 3,
        relation: 'support',
        marker: null,
        masteryScore: 100,
        retrievability: 1,
      },
      {
        kind: 'l1',
        id: 'pNoAnchor',
        label: '无可靠锚点的前置论点',
        state: 'unlearned',
        importance: 3,
        chapterId: 'ch1',
        chapterTitle: '第一章 基础',
        physicalPage: null,
        relation: 'parallel',
        marker: null,
        masteryScore: null,
        retrievability: null,
      },
    ];
    const allowed = attachPrerequisiteJumpCards(db, 'book', prerequisites);
    expect(allowed.jumpCards).toHaveLength(1);
    expect(allowed.jumpCards[0]).toMatchObject({
      id: 'oDep',
      marker: '[B1]',
      kind: 'book_chunk',
      physicalPage: 2,
      printedPage: '2',
      excerpt: '前置依赖知识点的原文',
      targetHashUrl:
        '#/books/book/read?page=2&startOffset=4&endOffset=14&layerType=native',
    });
    expect(allowed.summaries.find((item) => item.id === 'oDep')?.marker).toBe(
      '[B1]',
    );
    expect(
      allowed.summaries.find((item) => item.id === 'oSupport')?.marker,
    ).toBeNull();
    expect(
      allowed.summaries.find((item) => item.id === 'pNoAnchor')?.marker,
    ).toBeNull();

    db.prepare('UPDATE books SET allow_outbound_content=0 WHERE id=?').run(
      'book',
    );
    const denied = attachPrerequisiteJumpCards(db, 'book', prerequisites);
    expect(denied.jumpCards).toEqual([]);
    expect(denied.summaries).toHaveLength(prerequisites.length);
    expect(denied.summaries.every((item) => item.marker === null)).toBe(true);
  });
});
