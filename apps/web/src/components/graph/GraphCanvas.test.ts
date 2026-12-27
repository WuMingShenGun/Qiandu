import { GraphOutlineAccordion } from './GraphOutlineAccordion.tsx';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  createInitialFsrsCardState,
  type BookGraphResponse,
  type GraphCluster,
  type GraphObject,
  type KnowledgeEdgeRecord,
} from '@qiandu/shared';
import { GraphView } from '../GraphPage.tsx';
import { GraphDetails } from './GraphDetails.tsx';
import { HideNodeOptions } from './GraphCorrectionMenu.tsx';
import { MergeSummary } from './GraphMergeDialog.tsx';
import { GraphCanvas } from './GraphCanvas.tsx';
import {
  allExpanded,
  layoutGraphTree,
  defaultExpanded,
  viewIds,
} from './graph-layout.ts';

const anchor = {
  kind: 'quote' as const,
  physicalPage: 1,
  printedPage: '1',
  layerType: 'native' as const,
  startOffset: 0,
  endOffset: 5,
  contextBefore: '',
  contextAfter: '',
  quote: '仅限初学者',
};

const object: GraphObject = {
  id: 'object',
  bookId: 'book',
  createdAt: '2026-01-01T00:00:00Z',
  chapterId: 'chapter',
  chapterSeq: 0,
  objectType: 'concept',
  statement: '合成知识点',
  anchors: [],
  status: 'scheduled',
  importance: 1,
  isOrphaned: false,
  stateVersion: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  masteryScore: 42,
  masteryColor: 'red',
  needsRelearn: false,
  postponedUntilAt: null,
  inFreezeWindow: false,
  exempt: false,
  retrievability: 0.42,
  lastVerdict: 'partial',
  dueAt: null,
  waitingForAdmission: false,
  reviewHistory: [],
};
const cluster: GraphCluster = {
  id: 'cluster',
  bookId: 'book',
  createdAt: '2026-01-01T00:00:00Z',
  chapterId: 'chapter',
  clusterSeq: 0,
  claim: '合成论点',
  anchors: [],
  unitIds: [],
  childObjectIds: ['object'],
  childSnapshots: [],
  importance: 1,
  stale: false,
  isOrphaned: false,
  updatedAt: '2026-01-01T00:00:00Z',
  coverage: 0.5,
  hasRed: true,
  hasYellow: false,
};
const chapter = {
  chapterId: 'chapter',
  chapterIndex: 0,
  title: '第一章',
  level: 1,
  sectionKind: 'content' as const,
  structureState: 'available' as const,
  read: false,
};
const edge = (
  id: string,
  layer: 'l1' | 'l2',
  edgeType: KnowledgeEdgeRecord['edgeType'],
  sourceId: string,
  targetId: string,
): KnowledgeEdgeRecord =>
  ({
    id,
    bookId: 'book',
    createdAt: 'now',
    layer,
    edgeType,
    sourceId,
    targetId,
    evidenceAnchor: anchor,
  }) as KnowledgeEdgeRecord;

function nodeMarkup(html: string, marker: string) {
  const index = html.indexOf(marker);
  const start = html.lastIndexOf('<button', index);
  const end = html.indexOf('</button>', index) + '</button>'.length;
  return html.slice(start, end);
}

function makeGraph(
  overrides: Partial<BookGraphResponse> = {},
): BookGraphResponse {
  return {
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    redThreshold: 0.6,
    vacationPausedAt: null,
    chapters: [chapter],
    clusters: [cluster],
    objects: [object],
    edges: [],
    ...overrides,
  };
}

const noop = () => undefined;
function canvas(
  graph: BookGraphResponse,
  options: {
    expanded?: ReadonlySet<string>;
    mergeSource?: GraphObject | GraphCluster;
    selected?: string | null;
    showAllRelations?: boolean;
  } = {},
) {
  const expanded = options.expanded ?? defaultExpanded(graph);
  return renderToStaticMarkup(
    createElement(GraphCanvas, {
      graph,
      expanded,
      mergeSource: options.mergeSource,
      selected: options.selected ?? null,
      showAllRelations: options.showAllRelations ?? false,
      onSelect: noop,
      onToggleExpand: noop,
      onExpandAll: noop,
      onShowClustersOnly: noop,
    }),
  );
}

it('shows an unprepared content chapter as a dashed placeholder in the tree', () => {
  const graph = makeGraph({
    chapters: [{ ...chapter, structureState: 'missing' }],
    clusters: [],
    objects: [],
  });
  const html = canvas(graph);
  expect(html).toContain('graph-node--unprepared');
  expect(html).toContain('未备课 · 第一章');
  const page = renderToStaticMarkup(
    createElement(GraphView, {
      graph: {
        ...graph,
        chapters: [
          ...graph.chapters,
          {
            ...chapter,
            chapterId: 'ocr',
            title: '扫描章',
            structureState: 'needs_ocr',
          },
          {
            ...chapter,
            chapterId: 'intro',
            title: '前言',
            sectionKind: 'front_matter',
            structureState: 'missing',
          },
        ],
      },
    }),
  );
  expect(page).toContain('待文字识别 · 扫描章');
  expect(page).not.toContain('前言');
  expect(page).not.toContain('graph-missing');
  expect(html).toContain('data-graph-kind="chapter"');
  expect(html).toContain('第一章');
  expect(html).toContain('data-graph-kind="root"');
  expect(html).toMatch(
    /<div[^>]*data-graph-node="chapter"[^>]*data-graph-kind="chapter"[^>]*role="note"/,
  );
  expect(html).not.toMatch(/<button[^>]*data-graph-node="chapter"/);
  expect(html).not.toContain('data-graph-toggle');
});

it('applies the unprepared chapter state to its argument clusters and knowledge objects', () => {
  const graph = makeGraph({
    chapters: [{ ...chapter, structureState: 'missing' }],
  });
  const html = canvas(graph, {
    expanded: new Set([...defaultExpanded(graph), viewIds.cluster('cluster')]),
  });
  expect(html).toContain('未备课');
  expect(html).toContain('graph-node--cluster');
  expect(html).toContain('graph-node--object');
  expect(nodeMarkup(html, 'data-graph-node="cluster"')).toContain(
    'graph-node--unprepared',
  );
  expect(nodeMarkup(html, 'data-graph-node="object"')).toContain(
    'graph-node--unprepared',
  );
});

it('keeps prepared unread objects gray and shows the last verdict quality badge', () => {
  const graph = makeGraph();
  const html = canvas(graph, {
    expanded: new Set([...defaultExpanded(graph), viewIds.cluster('cluster')]),
  });
  const objectMarkup = nodeMarkup(html, 'data-graph-node="object"');
  expect(objectMarkup).toContain('graph-node--gray');
  expect(objectMarkup).not.toContain('graph-node--red');
  expect(objectMarkup).toContain('部分掌握');
  expect(objectMarkup).toContain('aria-label="上次作答质量：部分掌握"');
});

it('uses learned mastery colors after reading and neutral reflective nodes without mastery quality', () => {
  const readGraph = makeGraph({ chapters: [{ ...chapter, read: true }] });
  const expanded = new Set([
    ...defaultExpanded(readGraph),
    viewIds.cluster('cluster'),
  ]);
  expect(canvas(readGraph, { expanded })).toContain('graph-node--red');
  const reflective = canvas(
    makeGraph({
      mode: 'reflective',
      chapters: [{ ...chapter, read: true }],
    }),
    { expanded },
  );
  expect(reflective).toContain('graph-node--gray');
  expect(reflective).not.toContain('部分掌握');
  expect(reflective).not.toContain('掌握度');
  expect(reflective).not.toContain('graph-node--red');
  expect(reflective).not.toContain('graph-coverage');
  expect(reflective).not.toContain('graph-risk');
});

const frozen = {
  ...object,
  dueAt: '2026-01-03T00:00:00.000Z',
  postponedUntilAt: '2026-01-03T00:00:00.000Z',
  inFreezeWindow: true,
  exempt: true,
};

it('marks exempt points with an accessible hourglass and keeps the coverage ring without warnings', () => {
  const graph = makeGraph({
    chapters: [{ ...chapter, read: true }],
    objects: [frozen],
    clusters: [{ ...cluster, hasRed: false, coverage: 1 }],
  });
  const html = canvas(graph, {
    expanded: new Set([...defaultExpanded(graph), viewIds.cluster('cluster')]),
  });
  const point = nodeMarkup(html, 'data-graph-node="object"');
  expect(point).toContain('graph-node--exempt');
  expect(point).toContain('aria-label="顺延豁免中"');
  expect(point).toContain('⏳');
  expect(point).not.toMatch(
    /graph-node--red|graph-node--yellow|graph-quality--partial|需复习/,
  );
  const parent = nodeMarkup(html, 'data-graph-node="cluster"');
  expect(parent).toContain('100%');
  expect(parent).toContain('第一章');
  expect(parent).toContain('title="已判定');
  expect(parent).toContain('1/1 已判定');
  expect(parent).not.toContain('graph-risk');
});

function pointDetails(
  selected: GraphObject,
  vacationPausedAt: string | null = null,
) {
  return renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph: makeGraph({ objects: [selected], vacationPausedAt }),
      selected,
      onExpand: noop,
      onSelect: noop,
    }),
  );
}

it('shows live retrieval beside the postponement date even when relearning hides the score', () => {
  const html = pointDetails({
    ...frozen,
    masteryScore: null,
    needsRelearn: true,
  });
  expect(html).toContain('当前回忆概率：42%');
  expect(html).toContain('⏳ 已顺延豁免至 2026-01-03');
  expect(html).toContain('到期后自动恢复复习');
});

it('prioritizes vacation over a stored postponement date', () => {
  const html = pointDetails(frozen, '2026-01-02T00:00:00.000Z');
  expect(html).toContain('当前回忆概率：42%');
  expect(html).toContain('⏳ 休假免扰中');
  expect(html).not.toContain('已顺延豁免至');
});

it('shows a non-exempt buffer only while the server marks it active', () => {
  const green = {
    ...frozen,
    masteryColor: 'green' as const,
    masteryScore: 95,
    retrievability: 0.95,
    exempt: false,
  };
  expect(pointDetails(green)).toContain('当前回忆概率：95%');
  expect(pointDetails(green)).toContain('⏳ 已顺延至 2026-01-03');
  expect(pointDetails({ ...green, inFreezeWindow: false })).not.toContain('⏳');
});

it('labels again objects as red needs-relearn in the node and details without a score', () => {
  const relearn = {
    ...object,
    masteryScore: null,
    masteryColor: 'red' as const,
    needsRelearn: true,
  };
  const graph = makeGraph({
    chapters: [{ ...chapter, read: true }],
    objects: [relearn],
  });
  const expanded = new Set([
    ...defaultExpanded(graph),
    viewIds.cluster('cluster'),
  ]);
  const objectMarkup = nodeMarkup(
    canvas(graph, { expanded }),
    'data-graph-node="object"',
  );
  expect(objectMarkup).toContain('graph-node--red');
  expect(objectMarkup).toContain('待重学');
  expect(objectMarkup).not.toContain('需复习');
  expect(objectMarkup).not.toContain('100 分');
  const details = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph,
      selected: relearn,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(details).toContain('待重学');
  expect(details).not.toContain('未评估');
  expect(details).not.toContain('100 分');
});

it('keeps coverage rings and risk dots for cognitive clusters and marks shared objects per branch', () => {
  const graph = makeGraph({
    clusters: [
      cluster,
      { ...cluster, id: 'other', clusterSeq: 1, claim: '另一论点' },
    ],
    edges: [edge('l1', 'l1', 'rebuttal', 'cluster', 'other')],
  });
  const html = canvas(graph);
  expect(html).toContain('graph-coverage');
  expect(html).toContain('conic-gradient');
  expect(html).toContain('50%');
  expect(html).toContain('graph-risk--red');
  expect(html).toContain('aria-label="包含需复习的知识点"');
  const expanded = new Set([
    ...defaultExpanded(graph),
    viewIds.cluster('cluster'),
    viewIds.cluster('other'),
  ]);
  const shared = canvas(graph, { expanded });
  expect(shared.match(/data-graph-node="object"/g)).toHaveLength(2);
  expect(shared.match(/共属 2 论点/g)).toHaveLength(2);
  expect(shared).not.toContain('未匹配知识点');
});

it('groups isolated objects under a chapter branch and labels them as isolated knowledge points', () => {
  const alone = { ...object, id: 'alone', statement: '孤立对象' };
  const graph = makeGraph({ objects: [object, alone] });
  const collapsed = canvas(graph);
  expect(collapsed).toContain('孤立知识点');
  expect(collapsed).toContain('data-graph-kind="isolated"');
  expect(collapsed).not.toContain('data-graph-node="alone"');
  const expanded = canvas(graph, {
    expanded: new Set([
      ...defaultExpanded(graph),
      viewIds.cluster('cluster'),
      viewIds.isolated('chapter'),
    ]),
  });
  expect(expanded).toContain('data-graph-node="alone"');
  expect(expanded).toContain('孤立对象');
  expect(nodeMarkup(expanded, 'data-graph-node="alone"')).toContain('第一章');
  expect(expanded).not.toContain('未匹配知识点');
});

it('hides logical relation edges by default and highlights them for selection or show-all', () => {
  const graph = makeGraph({
    clusters: [
      cluster,
      {
        ...cluster,
        id: 'other',
        clusterSeq: 1,
        claim: '另一论点',
        childObjectIds: ['object', 'other-object'],
      },
    ],
    objects: [object, { ...object, id: 'other-object', statement: '另一对象' }],
    edges: [
      edge('l1', 'l1', 'rebuttal', 'cluster', 'other'),
      edge('l2', 'l2', 'causal', 'object', 'other-object'),
    ],
  });
  const expanded = new Set([
    ...defaultExpanded(graph),
    viewIds.cluster('cluster'),
    viewIds.cluster('other'),
  ]);
  const hidden = canvas(graph, { expanded });
  expect(hidden).not.toContain('graph-relations');
  expect(hidden).not.toContain('反驳');
  const selected = canvas(graph, { expanded, selected: 'cluster' });
  expect(selected).toContain('graph-relations');
  expect(selected).toContain('graph-relation--highlighted');
  expect(selected).toContain('graph-relation-label');
  expect(selected).toContain('反驳');
  const showAll = canvas(graph, {
    expanded,
    showAllRelations: true,
  });
  expect(showAll).toContain('graph-relations');
  expect(showAll).toContain('反驳');
  expect(showAll).toContain('因果');
});

it('renders the tree inside GraphView with toolbar controls, precise legend and inline expansion details', () => {
  const graph = makeGraph({
    targetRetention: 0.75,
    redThreshold: 0.5625,
    chapters: [
      { ...chapter, read: false },
      {
        ...chapter,
        chapterId: 'second',
        chapterIndex: 1,
        title: '未备课章节',
        structureState: 'missing',
      },
    ],
    clusters: [cluster, { ...cluster, id: 'other', claim: '反例' }],
    objects: [object],
    edges: [edge('l1', 'l1', 'rebuttal', 'other', 'cluster')],
  });
  const html = renderToStaticMarkup(createElement(GraphView, { graph }));
  expect(html).toContain('56.25%');
  expect(html).toContain('回忆概率');
  expect(html).toContain('论点红点');
  expect(html).toContain('论点黄点');
  expect(html).toContain('⏳ 顺延豁免');
  expect(html).toContain('显示全部关系线');
  expect(html).toContain('aria-pressed="false"');
  expect(html).toContain('放大');
  expect(html).toContain('缩小');
  expect(html).toContain('适应画布');
  expect(html).toContain('仅看论点');
  expect(html).toContain('全部展开');
  expect(html).toContain('data-graph-zoom');
  expect(html).toContain('100%');
  expect(html).toContain('data-graph-kind="root"');
  expect(html).toContain('第一章');
  expect(html).toContain('未备课章节');
  expect(html).toContain('graph-node--unprepared');
  expect(html).toContain('合成论点');
  expect(html).toContain('data-graph-toggle="chapter:chapter"');
  expect(html).toContain('data-graph-toggle="cluster:cluster"');
  expect(html).toMatch(
    /<button[^>]*data-graph-node="chapter"[^>]*data-graph-kind="chapter"/,
  );
  expect(html).toMatch(
    /<div[^>]*data-graph-node="second"[^>]*data-graph-kind="chapter"[^>]*role="note"/,
  );
  expect(html).not.toMatch(/<button[^>]*data-graph-node="second"/);
  expect(html).not.toContain('未匹配知识点');
});

it('keeps full L3 details without inferred limits, source jumps, review history and shared membership', () => {
  const graph = makeGraph({
    clusters: [
      { ...cluster, childObjectIds: ['object', 'other-object'] },
      {
        ...cluster,
        id: 'second',
        clusterSeq: 1,
        claim: '第二论点',
        childObjectIds: ['object'],
      },
    ],
    objects: [
      {
        ...object,
        reviewHistory: [
          {
            id: 'log',
            bookId: 'book',
            reviewItemId: 'object',
            learningEventId: null,
            rating: 'easy',
            ratingSource: 'user_self_rated',
            schedulerBefore: createInitialFsrsCardState('2026-01-01T00:00:00Z'),
            schedulerAfter: createInitialFsrsCardState('2026-01-01T00:00:00Z'),
            localDay: '2026-01-01',
            reviewedAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
      { ...object, id: 'other-object', statement: '另一对象' },
    ],
    edges: [edge('l1', 'l1', 'rebuttal', 'second', 'cluster')],
  });
  const clusterHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph,
      selected: graph.clusters[0]!,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(clusterHtml).toContain('⋯');
  expect(clusterHtml).toContain('删除此关系边');
  expect(clusterHtml).toContain('论据');
  expect(clusterHtml).toContain('合成知识点');
  expect(clusterHtml).not.toContain('适用边界');
  expect(clusterHtml).toContain('仅限初学者');
  expect(clusterHtml).toContain('展开知识点');
  expect(
    renderToStaticMarkup(
      createElement(GraphDetails, {
        onCorrect: noop,
        onMerge: noop,
        graph,
        selected: graph.clusters[0]!,
        expanded: true,
        onExpand: noop,
        onSelect: noop,
      }),
    ),
  ).toContain('收起知识点');
  const objectHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph,
      selected: { ...graph.objects[0]!, anchors: [anchor] },
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(objectHtml).toContain('共属 2 论点');
  expect(objectHtml).toContain('合成论点');
  expect(objectHtml).toContain('第二论点');
  expect(objectHtml).toContain('回忆概率 42%');
  expect(objectHtml).not.toContain('适用边界');
  expect(objectHtml).not.toContain('42 分');
  expect(objectHtml).toContain('轻松');
  expect(objectHtml).toContain('定位原文');
});

it('hides the cluster expand toggle when no member objects are visible', () => {
  const emptyCluster = { ...cluster, childObjectIds: [] };
  const emptyHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph: makeGraph({ clusters: [emptyCluster] }),
      selected: emptyCluster,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(emptyHtml).not.toContain('graph-action');
  expect(emptyHtml).not.toContain('展开知识点');
  expect(emptyHtml).not.toContain('收起知识点');

  const missingCluster = { ...cluster, childObjectIds: ['missing'] };
  const missingHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph: makeGraph({ clusters: [missingCluster] }),
      selected: missingCluster,
      expanded: true,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(missingHtml).not.toContain('graph-action');
  expect(missingHtml).not.toContain('收起知识点');
});

it('renders a fullscreen toggle in GraphView and supports an overlay close button in GraphDetails', () => {
  const graph = makeGraph();
  const html = renderToStaticMarkup(createElement(GraphView, { graph }));
  expect(html).toContain('全屏');
  expect(html).toContain('graph-fullscreen-toggle');
  expect(html).toContain('aria-pressed="false"');

  const overlayHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph,
      selected: cluster,
      fullscreen: true,
      onClose: noop,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(overlayHtml).toContain('graph-details--overlay');
  expect(overlayHtml).toContain('aria-label="关闭节点详情"');
  expect(overlayHtml).toContain('data-open="true"');

  const emptyOverlayHtml = renderToStaticMarkup(
    createElement(GraphDetails, {
      onCorrect: noop,
      onMerge: noop,
      graph,
      selected: null,
      fullscreen: true,
      onClose: noop,
      onExpand: noop,
      onSelect: noop,
    }),
  );
  expect(emptyOverlayHtml).toContain('graph-details--overlay');
  expect(emptyOverlayHtml).toContain('data-open="false"');
});

it('labels up to 24 visible relations and only highlighted ones beyond that, with accessible endpoints', () => {
  const clusters = [
    cluster,
    { ...cluster, id: 'b', claim: '论点乙' },
    { ...cluster, id: 'c', claim: '论点丙' },
  ];
  const edges = Array.from({ length: 24 }, (_, i) =>
    edge('edge' + i, 'l1', 'rebuttal', 'cluster', 'b'),
  );
  const showAllRelations = true;
  const small = canvas(makeGraph({ clusters, edges }), { showAllRelations });
  expect(small.match(/class="graph-relation-label"/g)).toHaveLength(24);
  const dense = makeGraph({
    clusters,
    edges: [...edges, edge('extra', 'l1', 'parallel', 'b', 'c')],
  });
  const html = canvas(dense, { showAllRelations });
  expect(html).not.toContain('graph-relation-label');
  expect(html).toContain('合成论点 与 论点乙：反驳');
  expect(
    canvas(dense, { showAllRelations, selected: 'c' }).match(
      /class="graph-relation-label"/g,
    ),
  ).toHaveLength(1);
});

it('checks cascading by default for an argument and explains reversible point hiding', () => {
  const html = renderToStaticMarkup(
    createElement(HideNodeOptions, { node: cluster }),
  );
  expect(html).toMatch(/type="checkbox"[^>]*checked=""/);
  expect(html).toContain('同时隐藏其下 1 个知识点');
  const withDisabled = renderToStaticMarkup(
    createElement(HideNodeOptions, {
      node: { ...cluster, cascadeChildCount: 2 },
    }),
  );
  expect(withDisabled).toContain('同时隐藏其下 2 个知识点');
  expect(html).toContain('孤立知识点');
  const point = renderToStaticMarkup(
    createElement(HideNodeOptions, { node: object }),
  );
  expect(point).not.toContain('checkbox');
  expect(point).toContain('已隐藏');
});

it('restricts merge selection to other nodes on the same layer and previews retained progress', () => {
  const from = { ...object, reviewStability: 7 };
  const to = {
    ...object,
    id: 'other',
    statement: '目标知识点',
    reviewStability: 2,
  };
  const graph = makeGraph({
    objects: [from, to],
    clusters: [{ ...cluster, childObjectIds: [from.id, to.id] }],
  });
  const html = canvas(graph, {
    expanded: new Set([...defaultExpanded(graph), viewIds.cluster('cluster')]),
    mergeSource: from,
  });
  for (const id of ['chapter', 'cluster', 'object'])
    expect(nodeMarkup(html, 'data-graph-node="' + id + '"')).toContain(
      'disabled=""',
    );
  expect(nodeMarkup(html, 'data-graph-node="other"')).not.toContain(
    'disabled=""',
  );
  const summary = renderToStaticMarkup(
    createElement(MergeSummary, { from, to, mode: 'cognitive' }),
  );
  expect(summary).toContain('保留「目标知识点」');
  expect(summary).toContain('采用「合成知识点」的复习进度');
  expect(summary).toContain(
    '<strong>合并操作不可撤销（合并后仅可停用复习）</strong>',
  );
});

it('lays out 800 points and renders only the visible portion within the interaction budget', () => {
  const objects = Array.from({ length: 800 }, (_, index) => ({
    ...object,
    id: 'point' + index,
    statement: '测试知识点' + index,
  }));
  const graph = makeGraph({
    objects,
    clusters: [{ ...cluster, childObjectIds: objects.map((item) => item.id) }],
    edges: objects
      .slice(1)
      .map((item, index) =>
        edge('e' + index, 'l2', 'causal', objects[index]!.id, item.id),
      ),
  });
  const expanded = allExpanded(graph);
  const start = performance.now();
  const layout = layoutGraphTree(graph, { expanded });
  const laidOut = performance.now();
  const html = canvas(graph, { expanded, showAllRelations: true });
  const rendered = performance.now();
  const layoutMs = laidOut - start;
  const renderMs = rendered - laidOut;
  console.info(
    '800 points, 799 edges: layout ' +
      layoutMs.toFixed(2) +
      ' ms, clipped canvas including layout ' +
      renderMs.toFixed(2) +
      ' ms',
  );
  expect(layout.nodes).toHaveLength(803);
  expect(html).toContain('data-graph-node="point0"');
  expect(html).not.toContain('data-graph-node="point799"');
  expect(layoutMs).toBeLessThan(150);
  expect(renderMs).toBeLessThan(300);
});

it('keeps a deactivated point recoverable without mislabelling its suppressed memberships', () => {
  const disabled = { ...object, status: 'disabled' as const };
  const graph = makeGraph({ objects: [], disabledObjects: [disabled] });
  const html = renderToStaticMarkup(createElement(GraphView, { graph }));
  expect(html).toContain('已停用复习（1）');
  expect(html).toContain('合成知识点');
  const details = renderToStaticMarkup(
    createElement(GraphDetails, {
      graph: { ...graph, clusters: [{ ...cluster, childObjectIds: [] }] },
      selected: disabled,
      onCorrect: noop,
      onMerge: noop,
      onSelect: noop,
      onExpand: noop,
    }),
  );
  expect(details).toContain('已停用复习');
  expect(details).not.toContain('孤立知识点');
});

it('renders mobile chapter, coverage and knowledge details with correction controls', () => {
  const graph = makeGraph({
    chapters: [{ ...chapter, read: true }],
    objects: [
      { ...object, masteryColor: 'green', masteryScore: 94 },
      { ...object, id: 'postponed', exempt: true },
    ],
    clusters: [{ ...cluster, childObjectIds: ['object', 'postponed'] }],
  });
  const html = renderToStaticMarkup(
    createElement(GraphOutlineAccordion, {
      graph,
      selected: graph.objects[0]!,
      onSelect: noop,
      onCorrect: noop,
      onMerge: noop,
    }),
  );
  for (const label of [
    '第一章',
    '合成论点',
    '覆盖率 50%',
    '已掌握',
    '豁免',
    '合成知识点',
    '节点纠错',
    '原文出处',
  ])
    expect(html).toContain(label);
});
