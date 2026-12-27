import { expect, it } from 'vitest';
import type {
  BookGraphResponse,
  GraphCluster,
  GraphObject,
} from '@qiandu/shared';
import {
  allExpanded,
  clampGraphScale,
  clipGraphLayout,
  defaultExpanded,
  fitGraphView,
  isClusterExpanded,
  isInteractiveNode,
  layoutGraphTree,
  layoutRelationEdges,
  relationLabels,
  viewIds,
  zoomGraphAt,
  type LayoutNode,
} from './graph-layout.ts';

function object(
  id: string,
  chapterId: string | null,
  statement = id,
): GraphObject {
  return {
    id,
    bookId: 'book',
    createdAt: '2026-01-01T00:00:00Z',
    chapterId,
    chapterSeq: 0,
    objectType: 'concept',
    statement,
    anchors: [],
    status: 'candidate',
    importance: 1,
    isOrphaned: false,
    stateVersion: 1,
    updatedAt: '2026-01-01T00:00:00Z',
    masteryScore: null,
    masteryColor: 'gray',
    needsRelearn: false,
    postponedUntilAt: null,
    inFreezeWindow: false,
    exempt: false,
    retrievability: null,
    lastVerdict: null,
    dueAt: null,
    waitingForAdmission: false,
    reviewHistory: [],
  };
}

function cluster(
  id: string,
  chapterId: string,
  clusterSeq: number,
  childObjectIds: string[],
): GraphCluster {
  return {
    id,
    bookId: 'book',
    createdAt: '2026-01-01T00:00:00Z',
    chapterId,
    clusterSeq,
    claim: `Claim ${id}`,
    anchors: [],
    unitIds: [],
    childObjectIds,
    childSnapshots: [],
    importance: 1,
    stale: false,
    isOrphaned: false,
    updatedAt: '2026-01-01T00:00:00Z',
    coverage: 0,
    hasRed: false,
    hasYellow: false,
  };
}

function sampleGraph(): BookGraphResponse {
  return {
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    redThreshold: 0.6,
    vacationPausedAt: null,
    chapters: [
      {
        chapterId: 'ch2',
        chapterIndex: 1,
        title: 'Chapter Two',
        level: 1,
        sectionKind: 'content',
        structureState: 'missing',
        read: false,
      },
      {
        chapterId: 'preface',
        chapterIndex: 0,
        title: 'Preface',
        level: 1,
        sectionKind: 'front_matter',
        structureState: 'available',
        read: false,
      },
      {
        chapterId: 'ch1',
        chapterIndex: 0,
        title: 'Chapter One',
        level: 1,
        sectionKind: 'content',
        structureState: 'available',
        read: true,
      },
    ],
    clusters: [
      cluster('c2', 'ch1', 1, ['shared', 'o3']),
      cluster('c1', 'ch1', 0, ['o1', 'o2', 'shared']),
    ],
    objects: [
      object('o1', 'ch1'),
      object('o2', 'ch1'),
      object('o3', 'ch1'),
      object('shared', 'ch1'),
      object('iso1', 'ch1'),
      object('orphan1', null),
    ],
    edges: [
      {
        id: 'e1',
        bookId: 'book',
        createdAt: 'now',
        layer: 'l1',
        edgeType: 'rebuttal',
        sourceId: 'c1',
        targetId: 'c2',
        evidenceAnchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          quote: 'x',
          startOffset: 0,
          endOffset: 1,
          contextBefore: '',
          contextAfter: '',
        },
      },
      {
        id: 'e2',
        bookId: 'book',
        createdAt: 'now',
        layer: 'l2',
        edgeType: 'causal',
        sourceId: 'o1',
        targetId: 'shared',
        evidenceAnchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          quote: 'x',
          startOffset: 0,
          endOffset: 1,
          contextBefore: '',
          contextAfter: '',
        },
      },
      {
        id: 'e3',
        bookId: 'book',
        createdAt: 'now',
        layer: 'l2',
        edgeType: 'dependency',
        sourceId: 'shared',
        targetId: 'o3',
        evidenceAnchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          quote: 'x',
          startOffset: 0,
          endOffset: 1,
          contextBefore: '',
          contextAfter: '',
        },
      },
      {
        id: 'e4',
        bookId: 'book',
        createdAt: 'now',
        layer: 'l2',
        edgeType: 'example',
        sourceId: 'o1',
        targetId: 'o3',
        evidenceAnchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          quote: 'x',
          startOffset: 0,
          endOffset: 1,
          contextBefore: '',
          contextAfter: '',
        },
      },
    ],
  };
}

function overlaps(a: LayoutNode, b: LayoutNode) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

it('lays out a left-to-right four-layer tree ordered by chapter index with unprepared placeholders and cubic links', () => {
  const graph = sampleGraph();
  const layout = layoutGraphTree(graph);
  expect(layout.nodes.map((node) => node.viewId)).toEqual([
    viewIds.root,
    viewIds.chapter('ch1'),
    viewIds.cluster('c1'),
    viewIds.cluster('c2'),
    viewIds.isolated('ch1'),
    viewIds.chapter('ch2'),
    viewIds.isolated(null),
  ]);
  const byId = new Map(layout.nodes.map((node) => [node.viewId, node]));
  const root = byId.get(viewIds.root)!;
  const ch1 = byId.get(viewIds.chapter('ch1'))!;
  const ch2 = byId.get(viewIds.chapter('ch2'))!;
  const c1 = byId.get(viewIds.cluster('c1'))!;
  const isoCh1 = byId.get(viewIds.isolated('ch1'))!;
  const isoRoot = byId.get(viewIds.isolated(null))!;
  expect(root.kind).toBe('root');
  expect(ch1).toMatchObject({
    kind: 'chapter',
    depth: 1,
    chapter: { title: 'Chapter One' },
    expandable: true,
    expanded: true,
    childCount: 3,
  });
  expect(ch2).toMatchObject({
    kind: 'chapter',
    depth: 1,
    expandable: false,
    expanded: false,
    chapter: { structureState: 'missing' },
  });
  expect(c1).toMatchObject({
    kind: 'cluster',
    depth: 2,
    parentViewId: viewIds.chapter('ch1'),
    expandable: true,
    expanded: false,
    childCount: 3,
  });
  expect(isoCh1).toMatchObject({
    kind: 'isolated',
    depth: 2,
    childCount: 1,
    expanded: false,
  });
  expect(isoRoot).toMatchObject({
    kind: 'isolated',
    depth: 2,
    parentViewId: viewIds.root,
    childCount: 1,
  });
  expect(root.x).toBeLessThan(ch1.x);
  expect(ch1.x).toBeLessThan(c1.x);
  expect(c1.x).toBeLessThan(830);
  expect(isoCh1.x).toBe(c1.x);
  expect(layout.nodes.some((node) => node.chapterId === 'preface')).toBe(false);
  expect(layout.treeEdges).toHaveLength(layout.nodes.length - 1);
  expect(layout.treeEdges.every((edge) => /^M .+ C /.test(edge.d))).toBe(true);
  for (let i = 0; i < layout.nodes.length; i++)
    for (let j = i + 1; j < layout.nodes.length; j++)
      expect(overlaps(layout.nodes[i]!, layout.nodes[j]!)).toBe(false);
});

it('shows shared knowledge objects under each expanded cluster with membership counts and groups isolated objects', () => {
  const graph = sampleGraph();
  const expanded = new Set([
    ...defaultExpanded(graph),
    viewIds.cluster('c1'),
    viewIds.cluster('c2'),
    viewIds.isolated('ch1'),
    viewIds.isolated(null),
  ]);
  const layout = layoutGraphTree(graph, { expanded });
  const sharedInstances = layout.nodes.filter(
    (node) => node.kind === 'object' && node.id === 'shared',
  );
  expect(
    sharedInstances.map((node) => [
      node.viewId,
      node.parentViewId,
      node.sharedCount,
    ]),
  ).toEqual([
    [viewIds.object('shared', viewIds.cluster('c1')), viewIds.cluster('c1'), 2],
    [viewIds.object('shared', viewIds.cluster('c2')), viewIds.cluster('c2'), 2],
  ]);
  const isolated = layout.nodes.find(
    (node) => node.viewId === viewIds.isolated('ch1'),
  )!;
  expect(isolated.expanded).toBe(true);
  expect(
    layout.nodes.find(
      (node) => node.viewId === viewIds.object('iso1', viewIds.isolated('ch1')),
    ),
  ).toMatchObject({ id: 'iso1', sharedCount: 0, depth: 3 });
  expect(
    layout.nodes.find(
      (node) =>
        node.viewId === viewIds.object('orphan1', viewIds.isolated(null)),
    ),
  ).toMatchObject({ id: 'orphan1', parentViewId: viewIds.isolated(null) });
  expect(layout.nodes.find((node) => node.id === 'o1')).toMatchObject({
    viewId: viewIds.object('o1', viewIds.cluster('c1')),
    sharedCount: 1,
  });
  expect(layout.nodes.find((node) => node.id === 'o3')).toMatchObject({
    viewId: viewIds.object('o3', viewIds.cluster('c2')),
  });
  expect(
    layout.treeEdges.some(
      (edge) =>
        edge.parentViewId === viewIds.cluster('c1') &&
        edge.childViewId === viewIds.object('shared', viewIds.cluster('c1')),
    ),
  ).toBe(true);
  expect(
    layout.treeEdges.some(
      (edge) =>
        edge.parentViewId === viewIds.cluster('c2') &&
        edge.childViewId === viewIds.object('shared', viewIds.cluster('c2')),
    ),
  ).toBe(true);
  for (let i = 0; i < layout.nodes.length; i++)
    for (let j = i + 1; j < layout.nodes.length; j++)
      expect(overlaps(layout.nodes[i]!, layout.nodes[j]!)).toBe(false);
  const collapsed = layoutGraphTree(graph, { expanded: new Set() });
  expect(collapsed.nodes.map((node) => node.kind)).toEqual([
    'root',
    'chapter',
    'chapter',
    'isolated',
  ]);
  expect(collapsed.nodes.some((node) => node.kind === 'cluster')).toBe(false);
});

it('clips an 800 point expanded tree to the 2D viewport under pan and zoom transforms', () => {
  const ids = Array.from({ length: 800 }, (_, index) => `p${index}`);
  const graph: BookGraphResponse = {
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    redThreshold: 0.6,
    vacationPausedAt: null,
    chapters: [
      {
        chapterId: 'ch',
        chapterIndex: 0,
        title: 'Large',
        level: 1,
        sectionKind: 'content',
        structureState: 'available',
        read: false,
      },
    ],
    clusters: [cluster('large', 'ch', 0, ids)],
    objects: ids.map((id) => object(id, 'ch', `Point ${id}`)),
    edges: ids.slice(1).map((id, index) => ({
      id: `edge-${index}`,
      bookId: 'book',
      createdAt: 'now',
      layer: 'l2' as const,
      edgeType: 'support' as const,
      sourceId: `p${index}`,
      targetId: id,
      evidenceAnchor: {
        kind: 'quote' as const,
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native' as const,
        quote: 'x',
        startOffset: 0,
        endOffset: 1,
        contextBefore: '',
        contextAfter: '',
      },
    })),
  };
  expect([...allExpanded(graph)]).toEqual([
    viewIds.chapter('ch'),
    viewIds.cluster('large'),
  ]);
  const layout = layoutGraphTree(graph, { expanded: allExpanded(graph) });
  expect(layout.nodes).toHaveLength(803);
  expect(layout.treeEdges).toHaveLength(802);
  expect(layout.relations).toHaveLength(799);
  expect(layout.height).toBeGreaterThan(60_000);
  const objects = layout.nodes.filter((node) => node.kind === 'object');
  for (let index = 1; index < objects.length; index += 1) {
    expect(objects[index]!.y - objects[index - 1]!.y).toBeGreaterThanOrEqual(
      objects[index - 1]!.height + 14,
    );
  }
  const top = clipGraphLayout(layout, {
    scale: 1,
    tx: 0,
    ty: 0,
    width: 900,
    height: 540,
  });
  expect(top.nodes.length).toBeLessThan(40);
  expect(top.nodes.some((node) => node.id === 'p0')).toBe(true);
  expect(top.nodes.some((node) => node.id === 'p799')).toBe(false);
  expect(top.treeEdges.length).toBeLessThan(40);
  const bottom = clipGraphLayout(layout, {
    scale: 1,
    tx: 0,
    ty: 540 - layout.height,
    width: 900,
    height: 540,
  });
  expect(bottom.nodes.length).toBeLessThan(40);
  expect(bottom.nodes.some((node) => node.id === 'p799')).toBe(true);
  const zoomedOut = clipGraphLayout(layout, {
    scale: 0.25,
    tx: 0,
    ty: 0,
    width: 900,
    height: 540,
  });
  expect(zoomedOut.nodes.length).toBeGreaterThan(top.nodes.length);
  expect(zoomedOut.nodes.length).toBeLessThan(100);
});

it('keeps logical relation edges hidden until a node is active or show-all is enabled', () => {
  const graph = sampleGraph();
  const expanded = new Set([
    ...defaultExpanded(graph),
    viewIds.cluster('c1'),
    viewIds.cluster('c2'),
  ]);
  const layout = layoutGraphTree(graph, { expanded });
  expect(layout.relations).toHaveLength(4);
  expect(layoutRelationEdges(layout.nodes, layout.relations)).toEqual([]);
  const activeCluster = layoutRelationEdges(layout.nodes, layout.relations, {
    activeId: 'c1',
  });
  expect(activeCluster).toHaveLength(1);
  expect(activeCluster[0]).toMatchObject({
    id: 'e1',
    layer: 'l1',
    label: '反驳',
    highlighted: true,
  });
  expect(activeCluster[0]!.d).toContain(' C ');
  const activeObject = layoutRelationEdges(layout.nodes, layout.relations, {
    activeId: 'o1',
    activeViewId: viewIds.object('o1', viewIds.cluster('c1')),
  });
  expect(activeObject.map((edge) => [edge.id, edge.label]).sort()).toEqual([
    ['e2', '因果'],
    ['e4', '举例'],
  ]);
  const all = layoutRelationEdges(layout.nodes, layout.relations, {
    showAll: true,
  });
  expect(all).toHaveLength(4);
  expect(all.every((edge) => edge.highlighted === false)).toBe(true);
  expect(all.map((edge) => edge.label).sort()).toEqual(
    ['依赖', '因果', '反驳', '举例'].sort(),
  );
  const collapsed = layoutGraphTree(graph, {
    expanded: defaultExpanded(graph),
  });
  expect(
    layoutRelationEdges(collapsed.nodes, collapsed.relations, {
      activeId: 'o1',
    }),
  ).toEqual([]);
  expect(
    layoutRelationEdges(collapsed.nodes, collapsed.relations, {
      showAll: true,
    }).map((edge) => edge.id),
  ).toEqual(['e1']);
  expect(Object.values(relationLabels)).toHaveLength(9);
  expect(relationLabels.problem_answer).toBe('问题与回答');
  expect(relationLabels.premise_conclusion).toBe('前提与结论');
  expect(relationLabels.contrast).toBe('对照');
});

it('skips non-interactive root and placeholder chapters in keyboard traversal', () => {
  const layout = layoutGraphTree(sampleGraph());
  const byViewId = new Map(layout.nodes.map((node) => [node.viewId, node]));
  expect(isInteractiveNode(byViewId.get(viewIds.root)!)).toBe(false);
  expect(isInteractiveNode(byViewId.get(viewIds.chapter('ch1'))!)).toBe(true);
  expect(isInteractiveNode(byViewId.get(viewIds.chapter('ch2'))!)).toBe(false);
  expect(isInteractiveNode(byViewId.get(viewIds.cluster('c1'))!)).toBe(true);
  expect(isInteractiveNode(byViewId.get(viewIds.isolated('ch1'))!)).toBe(true);
  expect(isInteractiveNode({ kind: 'isolated', expandable: false })).toBe(
    false,
  );
  expect(isInteractiveNode({ kind: 'object', expandable: false })).toBe(true);
  expect(
    isClusterExpanded(new Set([viewIds.cluster('c1')]), {
      id: 'c1',
      chapterId: 'ch1',
    }),
  ).toBe(false);
  expect(
    isClusterExpanded(
      new Set([viewIds.chapter('ch1'), viewIds.cluster('c1')]),
      { id: 'c1', chapterId: 'ch1' },
    ),
  ).toBe(true);
});

it('zooms around the pointer, clamps the scale and fits a layout into the viewport', () => {
  expect(zoomGraphAt({ scale: 1, tx: 10, ty: 20 }, 2, 100, 50)).toEqual({
    scale: 2,
    tx: -80,
    ty: -10,
  });
  expect(clampGraphScale(0.01)).toBe(0.25);
  expect(clampGraphScale(50)).toBe(2);
  expect(
    fitGraphView({ width: 2000, height: 1000 }, { width: 500, height: 500 }, 0),
  ).toEqual({ scale: 0.25, tx: 0, ty: 125 });
  expect(
    fitGraphView({ width: 200, height: 100 }, { width: 500, height: 400 }, 0),
  ).toEqual({ scale: 2, tx: 50, ty: 100 });
});

it('orders chapter clusters by earliest anchor ascending even when clusterSeq is stale', () => {
  const makeAnchor = (
    physicalPage: number,
    startOffset: number,
    endOffset: number,
  ) => ({
    kind: 'quote' as const,
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native' as const,
    startOffset,
    endOffset,
    quote: 'q',
    contextBefore: '',
    contextAfter: '',
  });
  const base = sampleGraph();
  const cLate = {
    ...cluster('c_late', 'ch1', 0, ['o1']),
    anchors: [makeAnchor(3, 0, 5)],
    importance: 5,
  };
  const cEarly = {
    ...cluster('c_early', 'ch1', 2, ['o2']),
    anchors: [makeAnchor(1, 0, 5)],
    importance: 3,
  };
  const cMid = {
    ...cluster('c_mid', 'ch1', 1, ['o3']),
    anchors: [makeAnchor(2, 0, 5)],
    importance: 4,
  };
  const layout = layoutGraphTree({
    ...base,
    clusters: [cLate, cEarly, cMid],
  });
  const ordered = layout.nodes
    .filter((node) => node.kind === 'cluster')
    .sort((left, right) => left.y - right.y)
    .map((node) => node.id);
  expect(ordered).toEqual(['c_early', 'c_mid', 'c_late']);
});

it('orders anchored clusters strictly before unanchored clusters for transitive sorting', () => {
  const makeAnchor = (physicalPage: number) => ({
    kind: 'quote' as const,
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: 5,
    quote: 'q',
    contextBefore: '',
    contextAfter: '',
  });
  const base = sampleGraph();
  const cNoAnchor = { ...cluster('c_none', 'ch1', 0, ['o1']), anchors: [] };
  const cAnchoredLate = {
    ...cluster('c_late', 'ch1', 2, ['o2']),
    anchors: [makeAnchor(5)],
  };
  const cAnchoredEarly = {
    ...cluster('c_early', 'ch1', 1, ['o3']),
    anchors: [makeAnchor(1)],
  };
  const layout = layoutGraphTree({
    ...base,
    clusters: [cNoAnchor, cAnchoredLate, cAnchoredEarly],
  });
  const ordered = layout.nodes
    .filter((node) => node.kind === 'cluster')
    .sort((left, right) => left.y - right.y)
    .map((node) => node.id);
  expect(ordered).toEqual(['c_early', 'c_late', 'c_none']);
});

it('grows chapter and object cards dynamically for long text, caps cluster cards at ~5 lines, prevents overlap and aligns tree edge anchors', () => {
  const shortText = '短标题';
  const longObjectStatement =
    '智人并非孤立于动物界之外，而是属于人科巨猿家族，与黑猩猩的血缘最接近，两者在远古时期拥有共同的母猿祖先，并且这段演化分支塑造了后续全部社会合作能力的基础。';
  const longChapterTitle =
    '第一部分：认知革命与虚构故事如何让大规模陌生人合作成为可能（修订扩展完整版章节标题）';
  const longClusterClaim = '这是一个极长的论点核心主张，'.repeat(16);
  const mediumClusterClaim =
    '这是一个中等长度的论点核心主张，需要超过两行才能完整显示。'.repeat(2);
  const shortCluster = cluster('c_short', 'ch_short', 0, ['o_short']);
  const mediumCluster = {
    ...cluster('c_medium', 'ch_long', 0, ['o_long']),
    claim: mediumClusterClaim,
  };
  const longCluster = {
    ...cluster('c_long', 'ch_long', 1, ['o_short2']),
    claim: longClusterClaim,
    hasRed: true,
  };
  const graph: BookGraphResponse = {
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    redThreshold: 0.6,
    vacationPausedAt: null,
    chapters: [
      {
        chapterId: 'ch_short',
        chapterIndex: 0,
        title: shortText,
        level: 1,
        sectionKind: 'content',
        structureState: 'available',
        read: true,
      },
      {
        chapterId: 'ch_long',
        chapterIndex: 1,
        title: longChapterTitle,
        level: 1,
        sectionKind: 'content',
        structureState: 'available',
        read: true,
      },
    ],
    clusters: [shortCluster, mediumCluster, longCluster],
    objects: [
      object('o_short', 'ch_short', shortText),
      {
        ...object('o_long', 'ch_long', longObjectStatement),
        lastVerdict: 'partial',
      },
      object('o_short2', 'ch_long', shortText),
    ],
    edges: [],
  };
  const layout = layoutGraphTree(graph, { expanded: allExpanded(graph) });
  const byId = new Map(layout.nodes.map((node) => [node.viewId, node]));
  const chShort = byId.get(viewIds.chapter('ch_short'))!;
  const chLong = byId.get(viewIds.chapter('ch_long'))!;
  const oShort = byId.get(
    viewIds.object('o_short', viewIds.cluster('c_short')),
  )!;
  const oLong = byId.get(
    viewIds.object('o_long', viewIds.cluster('c_medium')),
  )!;
  const cShort = byId.get(viewIds.cluster('c_short'))!;
  const cMedium = byId.get(viewIds.cluster('c_medium'))!;
  const cLong = byId.get(viewIds.cluster('c_long'))!;

  expect(chLong.height).toBeGreaterThan(chShort.height);
  expect(oLong.height).toBeGreaterThan(oShort.height);
  expect(cMedium.height).toBeGreaterThan(cShort.height);
  expect(cLong.height).toBeGreaterThanOrEqual(cMedium.height);
  // Cluster cards are capped around 5 lines of text + metadata/padding (~185px ceiling).
  expect(cLong.height).toBeLessThanOrEqual(190);
  // Long object card is unbounded so it can grow past a 2-line box.
  expect(oLong.height).toBeGreaterThan(130);

  for (let i = 0; i < layout.nodes.length; i++) {
    for (let j = i + 1; j < layout.nodes.length; j++) {
      expect(overlaps(layout.nodes[i]!, layout.nodes[j]!)).toBe(false);
    }
  }
  for (const edge of layout.treeEdges) {
    const parent = byId.get(edge.parentViewId)!;
    const child = byId.get(edge.childViewId)!;
    const match = /^M ([\d.-]+) ([\d.-]+) C .+ ([\d.-]+) ([\d.-]+)$/.exec(
      edge.d,
    );
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeCloseTo(parent.x + parent.width, 1);
    expect(Number(match![2])).toBeCloseTo(parent.y + parent.height / 2, 1);
    expect(Number(match![3])).toBeCloseTo(child.x, 1);
    expect(Number(match![4])).toBeCloseTo(child.y + child.height / 2, 1);
  }
});

it('expands dynamic object card height for shared badge and explicit newlines', () => {
  const baseObject = object('o1', 'ch1', '一行结论');
  const multiLineObject = object(
    'o2',
    'ch1',
    '第一行\n第二行\n第三行\n第四行\n第五行',
  );
  const graph: BookGraphResponse = {
    bookId: 'book',
    mode: 'cognitive',
    targetRetention: 0.8,
    redThreshold: 0.6,
    vacationPausedAt: null,
    chapters: [
      {
        chapterId: 'ch1',
        chapterIndex: 0,
        title: '第一章',
        level: 1,
        sectionKind: 'content',
        structureState: 'available',
        read: true,
      },
    ],
    clusters: [
      cluster('c1', 'ch1', 0, ['o1', 'o2']),
      cluster('c2', 'ch1', 1, ['o1']),
    ],
    objects: [baseObject, multiLineObject],
    edges: [],
  };
  const layout = layoutGraphTree(graph, { expanded: allExpanded(graph) });
  const o1 = layout.nodes.find((node) => node.id === 'o1')!;
  const o2 = layout.nodes.find((node) => node.id === 'o2')!;
  expect(o1.sharedCount).toBe(2);
  expect(o2.height).toBeGreaterThan(o1.height);
  expect(layout.height).toBeGreaterThanOrEqual(
    Math.max(...layout.nodes.map((node) => node.y + node.height)) + 32,
  );
});
