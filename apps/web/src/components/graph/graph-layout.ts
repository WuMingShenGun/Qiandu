import type {
  BookGraphResponse,
  GraphCluster,
  GraphObject,
  KnowledgeEdgeRecord,
} from '@qiandu/shared';

export type GraphChapter = BookGraphResponse['chapters'][number];
type GraphNodeKind = 'root' | 'chapter' | 'cluster' | 'object' | 'isolated';

export const viewIds = {
  root: 'root',
  chapter: (chapterId: string) => `chapter:${chapterId}`,
  cluster: (clusterId: string) => `cluster:${clusterId}`,
  isolated: (chapterId: string | null) => `isolated:${chapterId ?? '__root__'}`,
  object: (objectId: string, parentViewId: string) =>
    `object:${objectId}@${parentViewId}`,
} as const;

export interface LayoutNode {
  readonly viewId: string;
  readonly id: string;
  readonly kind: GraphNodeKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly parentViewId: string | null;
  readonly chapterId: string | null;
  readonly expandable: boolean;
  readonly expanded: boolean;
  readonly childCount: number;
  readonly sharedCount: number;
  readonly chapter: GraphChapter | null;
  readonly cluster: GraphCluster | null;
  readonly object: GraphObject | null;
}

interface TreeEdge {
  readonly key: string;
  readonly parentViewId: string;
  readonly childViewId: string;
  readonly d: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface GraphRelation {
  readonly id: string;
  readonly layer: 'l1' | 'l2';
  readonly edgeType: KnowledgeEdgeRecord['edgeType'];
  readonly label: string;
  readonly sourceId: string;
  readonly targetId: string;
}

interface GraphLayout {
  readonly nodes: readonly LayoutNode[];
  readonly treeEdges: readonly TreeEdge[];
  readonly relations: readonly GraphRelation[];
  readonly width: number;
  readonly height: number;
}

interface GraphTransform {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
}

type GraphViewport = GraphTransform & {
  readonly width: number;
  readonly height: number;
};

interface RelationPath {
  readonly description: string;
  readonly id: string;
  readonly layer: 'l1' | 'l2';
  readonly edgeType: KnowledgeEdgeRecord['edgeType'];
  readonly label: string;
  readonly d: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly highlighted: boolean;
}

const MIN_GRAPH_SCALE = 0.25;
const MAX_GRAPH_SCALE = 2;

export const relationLabels: Readonly<
  Record<KnowledgeEdgeRecord['edgeType'], string>
> = {
  problem_answer: '问题与回答',
  premise_conclusion: '前提与结论',
  parallel: '并列',
  rebuttal: '反驳',
  support: '支持',
  causal: '因果',
  example: '举例',
  contrast: '对照',
  dependency: '依赖',
};

const SIZES: Readonly<
  Record<GraphNodeKind, { width: number; height: number }>
> = {
  root: { width: 160, height: 68 },
  chapter: { width: 230, height: 84 },
  cluster: { width: 320, height: 104 },
  // Width comfortably fits long statements without skinny tall cards.
  object: { width: 280, height: 100 },
  isolated: { width: 230, height: 76 },
};
const STRONG_FONT_PX = 14.72;
const STRONG_LINE_HEIGHT_PX = 20;
const SMALL_LINE_HEIGHT_PX = 16;
const CARD_VERTICAL_CHROME_PX = 26;
const CONTENT_GAP_PX = 6;
const SHARED_BADGE_HEIGHT_PX = 26;
const CARD_HEIGHT_BUFFER_PX = 6;
const CLUSTER_MAX_LINES = 5;
const COLUMN_GAP = 56;
const ROW_GAP = 14;
const PADDING = 32;
const CLIP_PADDING = 40;
const EDGE_CLIP_PADDING = 120;

const round = (value: number) => Math.round(value * 100) / 100;

function charWidthUnits(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (/\s/u.test(char)) return 0.34;
  // CJK ideographs, kana, hangul, full-width symbols and punctuation.
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    code >= 0x20000
  ) {
    return 1.04;
  }
  if (code >= 0x41 && code <= 0x5a) return 0.72;
  if (code >= 0x20 && code <= 0x7e) return 0.58;
  return 1;
}

function isBreakableChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    code >= 0x20000
  );
}

function measureWrappedLines(
  text: string,
  maxWidthPx: number,
  fontPx: number,
  maxLines?: number,
): number {
  const capacity = Math.max(fontPx, maxWidthPx);
  const paragraphs = text.split(/\r?\n/);
  let lines = 0;

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) {
      lines += 1;
      if (maxLines !== undefined && lines >= maxLines) return maxLines;
      continue;
    }
    const chars = Array.from(paragraph);
    let lineWidth = 0;
    let index = 0;
    lines += 1;
    while (index < chars.length) {
      const char = chars[index]!;
      if (isBreakableChar(char) || /\s/u.test(char)) {
        const w = charWidthUnits(char) * fontPx;
        if (lineWidth > 0 && lineWidth + w > capacity) {
          if (/\s/u.test(char)) {
            lines += 1;
            lineWidth = 0;
            index += 1;
            if (maxLines !== undefined && lines >= maxLines) return maxLines;
            continue;
          }
          lines += 1;
          lineWidth = w;
        } else {
          lineWidth += w;
        }
        index += 1;
      } else {
        // Keep ASCII/Latin word tokens together when they fit on a fresh line.
        let end = index;
        let wordWidth = 0;
        while (
          end < chars.length &&
          !isBreakableChar(chars[end]!) &&
          !/\s/u.test(chars[end]!)
        ) {
          wordWidth += charWidthUnits(chars[end]!) * fontPx;
          end += 1;
        }
        if (lineWidth > 0 && lineWidth + wordWidth > capacity) {
          lines += 1;
          lineWidth = 0;
          if (maxLines !== undefined && lines >= maxLines) return maxLines;
        }
        for (let k = index; k < end; k += 1) {
          const w = charWidthUnits(chars[k]!) * fontPx;
          if (lineWidth > 0 && lineWidth + w > capacity) {
            lines += 1;
            lineWidth = w;
            if (maxLines !== undefined && lines >= maxLines) return maxLines;
          } else {
            lineWidth += w;
          }
        }
        index = end;
      }
      if (maxLines !== undefined && lines > maxLines) return maxLines;
    }
    if (maxLines !== undefined && lines >= maxLines) return maxLines;
  }
  return Math.max(
    1,
    maxLines !== undefined ? Math.min(lines, maxLines) : lines,
  );
}

export function chapterLabel(chapter: GraphChapter) {
  if (chapter.structureState === 'available') return chapter.title;
  const status =
    chapter.structureState === 'needs_ocr' ? '待文字识别' : '未备课';
  return status + ' · ' + chapter.title;
}

function measureNodeSize(
  draft: Draft,
  mode: BookGraphResponse['mode'],
): { width: number; height: number } {
  const base = SIZES[draft.kind];
  if (draft.kind === 'root' || draft.kind === 'isolated') return base;

  const horizontalChrome = draft.expandable ? 68 : 32;
  if (draft.kind === 'chapter') {
    const title = draft.chapter ? chapterLabel(draft.chapter) : draft.id;
    const textWidth = base.width - horizontalChrome;
    const titleLines = measureWrappedLines(title, textWidth, STRONG_FONT_PX);
    const height = Math.ceil(
      Math.max(
        base.height,
        CARD_VERTICAL_CHROME_PX +
          titleLines * STRONG_LINE_HEIGHT_PX +
          CONTENT_GAP_PX +
          SMALL_LINE_HEIGHT_PX +
          CARD_HEIGHT_BUFFER_PX,
      ),
    );
    return { width: base.width, height };
  }

  if (draft.kind === 'cluster' && draft.cluster) {
    const ringWidth = mode === 'cognitive' ? 58 : 0;
    const riskWidth =
      mode === 'cognitive' && (draft.cluster.hasRed || draft.cluster.hasYellow)
        ? 20
        : 0;
    const textWidth = base.width - horizontalChrome - ringWidth - riskWidth;
    const claimLines = measureWrappedLines(
      draft.cluster.claim,
      textWidth,
      STRONG_FONT_PX,
      CLUSTER_MAX_LINES,
    );
    const height = Math.ceil(
      Math.max(
        base.height,
        CARD_VERTICAL_CHROME_PX +
          claimLines * STRONG_LINE_HEIGHT_PX +
          CONTENT_GAP_PX +
          2 * SMALL_LINE_HEIGHT_PX +
          CARD_HEIGHT_BUFFER_PX,
      ),
    );
    return { width: base.width, height };
  }

  if (draft.kind === 'object' && draft.object) {
    const verdict = mode === 'cognitive' ? draft.object.lastVerdict : null;
    const verdictWidth =
      verdict === 'partial'
        ? 72
        : verdict === 'missed'
          ? 60
          : verdict === 'hit'
            ? 48
            : 0;
    const textWidth = base.width - horizontalChrome - verdictWidth;
    const statementLines = measureWrappedLines(
      draft.object.statement,
      textWidth,
      STRONG_FONT_PX,
    );
    const sharedHeight = draft.sharedCount > 1 ? SHARED_BADGE_HEIGHT_PX : 0;
    const height = Math.ceil(
      Math.max(
        base.height,
        CARD_VERTICAL_CHROME_PX +
          statementLines * STRONG_LINE_HEIGHT_PX +
          CONTENT_GAP_PX +
          SMALL_LINE_HEIGHT_PX +
          sharedHeight +
          CARD_HEIGHT_BUFFER_PX,
      ),
    );
    return { width: base.width, height };
  }

  return base;
}

interface Draft {
  viewId: string;
  id: string;
  kind: GraphNodeKind;
  depth: number;
  parentViewId: string | null;
  chapterId: string | null;
  expandable: boolean;
  expanded: boolean;
  childCount: number;
  sharedCount: number;
  chapter: GraphChapter | null;
  cluster: GraphCluster | null;
  object: GraphObject | null;
  children: Draft[];
  span: number;
}

export function isInteractiveNode(
  node: Pick<LayoutNode, 'kind' | 'expandable'>,
): boolean {
  return (
    node.kind === 'cluster' ||
    node.kind === 'object' ||
    ((node.kind === 'chapter' || node.kind === 'isolated') && node.expandable)
  );
}

export function isClusterExpanded(
  expanded: ReadonlySet<string>,
  cluster: Pick<GraphCluster, 'id' | 'chapterId'>,
): boolean {
  return (
    expanded.has(viewIds.chapter(cluster.chapterId)) &&
    expanded.has(viewIds.cluster(cluster.id))
  );
}

function isContentChapter(chapter: GraphChapter) {
  return (chapter.sectionKind ?? 'content') === 'content';
}

function sortedChapters(graph: BookGraphResponse) {
  return graph.chapters
    .filter(isContentChapter)
    .map((chapter, position) => ({ chapter, position }))
    .sort(
      (a, b) =>
        Number(a.chapter.chapterIndex ?? a.position) -
          Number(b.chapter.chapterIndex ?? b.position) ||
        a.position - b.position,
    )
    .map(({ chapter }) => chapter);
}

function objectMembership(graph: BookGraphResponse) {
  const assigned = new Set<string>();
  const counts = new Map<string, number>();
  for (const cluster of graph.clusters) {
    for (const id of new Set(cluster.childObjectIds)) {
      assigned.add(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return { assigned, counts };
}

export function defaultExpanded(graph: BookGraphResponse): ReadonlySet<string> {
  return new Set(
    sortedChapters(graph).map((chapter) => viewIds.chapter(chapter.chapterId)),
  );
}

export function allExpanded(graph: BookGraphResponse): ReadonlySet<string> {
  const expanded = new Set(defaultExpanded(graph));
  const chapterIds = new Set(
    sortedChapters(graph).map((chapter) => chapter.chapterId),
  );
  for (const cluster of graph.clusters) {
    if (cluster.childObjectIds.length)
      expanded.add(viewIds.cluster(cluster.id));
  }
  const { assigned } = objectMembership(graph);
  for (const object of graph.objects) {
    if (assigned.has(object.id)) continue;
    expanded.add(
      viewIds.isolated(
        object.chapterId && chapterIds.has(object.chapterId)
          ? object.chapterId
          : null,
      ),
    );
  }
  return expanded;
}

function clusterAnchorBounds(anchors: GraphCluster['anchors']) {
  if (!anchors.length) return null;
  let start = anchors[0]!;
  let end = anchors[0]!;
  for (let index = 1; index < anchors.length; index++) {
    const anchor = anchors[index]!;
    if (
      anchor.physicalPage < start.physicalPage ||
      (anchor.physicalPage === start.physicalPage &&
        anchor.startOffset < start.startOffset)
    )
      start = anchor;
    if (
      anchor.physicalPage > end.physicalPage ||
      (anchor.physicalPage === end.physicalPage &&
        anchor.endOffset > end.endOffset)
    )
      end = anchor;
  }
  return { start, end };
}

function compareGraphClusters(a: GraphCluster, b: GraphCluster) {
  const left = clusterAnchorBounds(a.anchors);
  const right = clusterAnchorBounds(b.anchors);
  if (left && right) {
    const diff =
      left.start.physicalPage - right.start.physicalPage ||
      left.start.startOffset - right.start.startOffset ||
      left.end.physicalPage - right.end.physicalPage ||
      left.end.endOffset - right.end.endOffset ||
      Number(b.importance ?? 0) - Number(a.importance ?? 0);
    if (diff !== 0) return diff;
  } else if (left) {
    return -1;
  } else if (right) {
    return 1;
  }
  return (
    Number(a.clusterSeq ?? 0) - Number(b.clusterSeq ?? 0) ||
    a.id.localeCompare(b.id)
  );
}

export function groupGraphByChapter(graph: BookGraphResponse) {
  const objectsById = new Map(
    graph.objects.map((object) => [object.id, object]),
  );
  const { assigned, counts } = objectMembership(graph);
  const chapters = sortedChapters(graph);
  const chapterIds = new Set(chapters.map((chapter) => chapter.chapterId));

  const clustersByChapter = new Map<string, GraphCluster[]>();
  for (const cluster of graph.clusters) {
    const list = clustersByChapter.get(cluster.chapterId) ?? [];
    list.push(cluster);
    clustersByChapter.set(cluster.chapterId, list);
  }
  for (const list of clustersByChapter.values())
    list.sort(compareGraphClusters);

  const isolatedByChapter = new Map<string, GraphObject[]>();
  const rootIsolated: GraphObject[] = [];
  for (const object of graph.objects) {
    if (assigned.has(object.id)) continue;
    if (object.chapterId && chapterIds.has(object.chapterId)) {
      const list = isolatedByChapter.get(object.chapterId) ?? [];
      list.push(object);
      isolatedByChapter.set(object.chapterId, list);
    } else {
      rootIsolated.push(object);
    }
  }

  return {
    chapters,
    clustersByChapter,
    objectsById,
    counts,
    isolatedByChapter,
    rootIsolated,
  };
}

export function layoutGraphTree(
  graph: BookGraphResponse,
  options: { expanded?: ReadonlySet<string> } = {},
): GraphLayout {
  const expanded = options.expanded ?? defaultExpanded(graph);
  const {
    chapters,
    clustersByChapter,
    objectsById,
    counts,
    isolatedByChapter,
    rootIsolated,
  } = groupGraphByChapter(graph);

  function objectDraft(object: GraphObject, parentViewId: string): Draft {
    return {
      viewId: viewIds.object(object.id, parentViewId),
      id: object.id,
      kind: 'object',
      depth: 3,
      parentViewId,
      chapterId: object.chapterId,
      expandable: false,
      expanded: false,
      childCount: 0,
      sharedCount: counts.get(object.id) ?? 0,
      chapter: null,
      cluster: null,
      object,
      children: [],
      span: 0,
    };
  }

  function isolatedDraft(
    chapterId: string | null,
    objects: readonly GraphObject[],
    parentViewId: string,
  ): Draft {
    const viewId = viewIds.isolated(chapterId);
    const isExpanded = expanded.has(viewId) && objects.length > 0;
    return {
      viewId,
      id: viewId,
      kind: 'isolated',
      depth: 2,
      parentViewId,
      chapterId,
      expandable: objects.length > 0,
      expanded: isExpanded,
      childCount: objects.length,
      sharedCount: 0,
      chapter: null,
      cluster: null,
      object: null,
      children: isExpanded
        ? objects.map((object) => objectDraft(object, viewId))
        : [],
      span: 0,
    };
  }

  function clusterDraft(cluster: GraphCluster, parentViewId: string): Draft {
    const viewId = viewIds.cluster(cluster.id);
    const memberIds = [...new Set(cluster.childObjectIds)].filter((id) =>
      objectsById.has(id),
    );
    const isExpanded = expanded.has(viewId) && memberIds.length > 0;
    return {
      viewId,
      id: cluster.id,
      kind: 'cluster',
      depth: 2,
      parentViewId,
      chapterId: cluster.chapterId,
      expandable: memberIds.length > 0,
      expanded: isExpanded,
      childCount: memberIds.length,
      sharedCount: 0,
      chapter: null,
      cluster,
      object: null,
      children: isExpanded
        ? memberIds.map((id) => objectDraft(objectsById.get(id)!, viewId))
        : [],
      span: 0,
    };
  }

  function chapterDraft(chapter: GraphChapter, parentViewId: string): Draft {
    const viewId = viewIds.chapter(chapter.chapterId);
    const clusters = clustersByChapter.get(chapter.chapterId) ?? [];
    const isolated = isolatedByChapter.get(chapter.chapterId) ?? [];
    const expandable = clusters.length > 0 || isolated.length > 0;
    const isExpanded = expanded.has(viewId) && expandable;
    const children: Draft[] = [];
    if (isExpanded) {
      for (const cluster of clusters)
        children.push(clusterDraft(cluster, viewId));
      if (isolated.length)
        children.push(isolatedDraft(chapter.chapterId, isolated, viewId));
    }
    return {
      viewId,
      id: chapter.chapterId,
      kind: 'chapter',
      depth: 1,
      parentViewId,
      chapterId: chapter.chapterId,
      expandable,
      expanded: isExpanded,
      childCount: clusters.length + isolated.length,
      sharedCount: 0,
      chapter,
      cluster: null,
      object: null,
      children,
      span: 0,
    };
  }

  const rootViewId = viewIds.root;
  const rootChildren: Draft[] = chapters.map((chapter) =>
    chapterDraft(chapter, rootViewId),
  );
  if (rootIsolated.length)
    rootChildren.push(isolatedDraft(null, rootIsolated, rootViewId));
  const root: Draft = {
    viewId: rootViewId,
    id: rootViewId,
    kind: 'root',
    depth: 0,
    parentViewId: null,
    chapterId: null,
    expandable: false,
    expanded: true,
    childCount: rootChildren.length,
    sharedCount: 0,
    chapter: null,
    cluster: null,
    object: null,
    children: rootChildren,
    span: 0,
  };

  const columnX = [PADDING];
  columnX.push(columnX[0]! + SIZES.root.width + COLUMN_GAP);
  columnX.push(columnX[1]! + SIZES.chapter.width + COLUMN_GAP);
  columnX.push(columnX[2]! + SIZES.cluster.width + COLUMN_GAP);

  const measuredSizes = new Map<string, { width: number; height: number }>();
  function getNodeSize(draft: Draft) {
    let size = measuredSizes.get(draft.viewId);
    if (!size) {
      size = measureNodeSize(draft, graph.mode);
      measuredSizes.set(draft.viewId, size);
    }
    return size;
  }

  function measure(draft: Draft): number {
    const nodeHeight = getNodeSize(draft).height;
    if (!draft.children.length) return (draft.span = nodeHeight);
    const childSpans = draft.children.reduce(
      (sum, child) => sum + measure(child),
      0,
    );
    const childrenTotal =
      childSpans + ROW_GAP * Math.max(0, draft.children.length - 1);
    return (draft.span = Math.ceil(Math.max(nodeHeight, childrenTotal)));
  }

  const nodes: LayoutNode[] = [];
  function place(draft: Draft, top: number) {
    const size = getNodeSize(draft);
    const y = Math.round(top + (draft.span - size.height) / 2);
    nodes.push({
      viewId: draft.viewId,
      id: draft.id,
      kind: draft.kind,
      x: columnX[draft.depth]!,
      y,
      width: size.width,
      height: size.height,
      depth: draft.depth,
      parentViewId: draft.parentViewId,
      chapterId: draft.chapterId,
      expandable: draft.expandable,
      expanded: draft.expanded,
      childCount: draft.childCount,
      sharedCount: draft.sharedCount,
      chapter: draft.chapter,
      cluster: draft.cluster,
      object: draft.object,
    });
    if (!draft.children.length) return;
    const childrenTotal =
      draft.children.reduce((sum, child) => sum + child.span, 0) +
      ROW_GAP * Math.max(0, draft.children.length - 1);
    let cursor = Math.round(top + (draft.span - childrenTotal) / 2);
    for (const child of draft.children) {
      place(child, cursor);
      cursor += child.span + ROW_GAP;
    }
  }

  measure(root);
  place(root, PADDING);

  const byViewId = new Map(nodes.map((node) => [node.viewId, node]));
  const treeEdges: TreeEdge[] = [];
  for (const node of nodes) {
    if (!node.parentViewId) continue;
    const parent = byViewId.get(node.parentViewId);
    if (!parent) continue;
    const sx = parent.x + parent.width;
    const sy = parent.y + parent.height / 2;
    const ex = node.x;
    const ey = node.y + node.height / 2;
    const middle = (sx + ex) / 2;
    treeEdges.push({
      key: `${parent.viewId}->${node.viewId}`,
      parentViewId: parent.viewId,
      childViewId: node.viewId,
      d: `M ${round(sx)} ${round(sy)} C ${round(middle)} ${round(sy)} ${round(middle)} ${round(ey)} ${round(ex)} ${round(ey)}`,
      left: Math.min(sx, ex),
      top: Math.min(sy, ey),
      right: Math.max(sx, ex),
      bottom: Math.max(sy, ey),
    });
  }

  const width = Math.max(...nodes.map((node) => node.x + node.width)) + PADDING;
  const height =
    Math.max(...nodes.map((node) => node.y + node.height)) + PADDING;

  const relations: GraphRelation[] = graph.edges.map((edge) => ({
    id: edge.id,
    layer: edge.layer,
    edgeType: edge.edgeType,
    label: relationLabels[edge.edgeType],
    sourceId: edge.sourceId,
    targetId: edge.targetId,
  }));

  return { nodes, treeEdges, relations, width, height };
}

export function clipGraphLayout(
  layout: GraphLayout,
  viewport: GraphViewport,
): { nodes: LayoutNode[]; treeEdges: TreeEdge[] } {
  const scale = Math.max(viewport.scale, Number.EPSILON);
  const left = -viewport.tx / scale;
  const top = -viewport.ty / scale;
  const right = (viewport.width - viewport.tx) / scale;
  const bottom = (viewport.height - viewport.ty) / scale;
  const nodeLeft = left - CLIP_PADDING;
  const nodeTop = top - CLIP_PADDING;
  const nodeRight = right + CLIP_PADDING;
  const nodeBottom = bottom + CLIP_PADDING;
  const nodes = layout.nodes.filter(
    (node) =>
      node.x + node.width >= nodeLeft &&
      node.x <= nodeRight &&
      node.y + node.height >= nodeTop &&
      node.y <= nodeBottom,
  );
  const edgeLeft = left - EDGE_CLIP_PADDING;
  const edgeTop = top - EDGE_CLIP_PADDING;
  const edgeRight = right + EDGE_CLIP_PADDING;
  const edgeBottom = bottom + EDGE_CLIP_PADDING;
  const treeEdges = layout.treeEdges.filter(
    (edge) =>
      edge.right >= edgeLeft &&
      edge.left <= edgeRight &&
      edge.bottom >= edgeTop &&
      edge.top <= edgeBottom,
  );
  return { nodes, treeEdges };
}

function endpointTitle(node: LayoutNode) {
  return node.cluster?.claim ?? node.object?.statement ?? node.id;
}

function relationCurve(source: LayoutNode, target: LayoutNode) {
  if (source.viewId === target.viewId) return null;
  const sourceCenterX = source.x + source.width / 2;
  const sourceCenterY = source.y + source.height / 2;
  const targetCenterX = target.x + target.width / 2;
  const targetCenterY = target.y + target.height / 2;
  const dx = targetCenterX - sourceCenterX;
  const dy = targetCenterY - sourceCenterY;
  let sx: number;
  let sy: number;
  let ex: number;
  let ey: number;
  let c1x: number;
  let c1y: number;
  let c2x: number;
  let c2y: number;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const direction = dx >= 0 ? 1 : -1;
    sx = source.x + (direction > 0 ? source.width : 0);
    sy = sourceCenterY;
    ex = target.x + (direction > 0 ? 0 : target.width);
    ey = targetCenterY;
    const bend = Math.max(Math.abs(ex - sx) * 0.5, 28) * direction;
    c1x = sx + bend;
    c1y = sy;
    c2x = ex - bend;
    c2y = ey;
  } else {
    const direction = dy >= 0 ? 1 : -1;
    sx = sourceCenterX;
    sy = source.y + (direction > 0 ? source.height : 0);
    ex = targetCenterX;
    ey = target.y + (direction > 0 ? 0 : target.height);
    const bend = Math.max(Math.abs(ey - sy) * 0.5, 28) * direction;
    c1x = sx;
    c1y = sy + bend;
    c2x = ex;
    c2y = ey - bend;
  }
  const labelX = (sx + 3 * c1x + 3 * c2x + ex) / 8;
  const labelY = (sy + 3 * c1y + 3 * c2y + ey) / 8;
  return {
    d: `M ${round(sx)} ${round(sy)} C ${round(c1x)} ${round(c1y)} ${round(c2x)} ${round(c2y)} ${round(ex)} ${round(ey)}`,
    labelX: round(labelX),
    labelY: round(labelY),
  };
}

export function layoutRelationEdges(
  visibleNodes: readonly LayoutNode[],
  relations: readonly GraphRelation[],
  options: {
    readonly activeId?: string | null;
    readonly activeViewId?: string | null;
    readonly showAll?: boolean;
  } = {},
): RelationPath[] {
  const activeId = options.activeId ?? null;
  const showAll = options.showAll ?? false;
  if (!activeId && !showAll) return [];
  const instances = new Map<string, LayoutNode[]>();
  for (const node of visibleNodes) {
    const list = instances.get(node.id) ?? [];
    list.push(node);
    instances.set(node.id, list);
  }
  function pick(id: string, preferredViewId: string | null) {
    const list = instances.get(id);
    if (!list?.length) return null;
    if (preferredViewId) {
      const preferred = list.find((node) => node.viewId === preferredViewId);
      if (preferred) return preferred;
    }
    return list[0]!;
  }
  const paths: RelationPath[] = [];
  for (const relation of relations) {
    const incident =
      activeId !== null &&
      (relation.sourceId === activeId || relation.targetId === activeId);
    if (!incident && !showAll) continue;
    const source = pick(
      relation.sourceId,
      relation.sourceId === activeId ? (options.activeViewId ?? null) : null,
    );
    const target = pick(
      relation.targetId,
      relation.targetId === activeId ? (options.activeViewId ?? null) : null,
    );
    if (!source || !target) continue;
    const curve = relationCurve(source, target);
    if (!curve) continue;
    paths.push({
      id: relation.id,
      layer: relation.layer,
      edgeType: relation.edgeType,
      label: relation.label,
      description: `${endpointTitle(source)} 与 ${endpointTitle(target)}：${relation.label}`,
      d: curve.d,
      labelX: curve.labelX,
      labelY: curve.labelY,
      highlighted: incident,
    });
  }
  return paths;
}

export function clampGraphScale(scale: number) {
  return Math.min(MAX_GRAPH_SCALE, Math.max(MIN_GRAPH_SCALE, scale));
}

export function zoomGraphAt(
  view: GraphTransform,
  nextScale: number,
  centerX: number,
  centerY: number,
): GraphTransform {
  const scale = clampGraphScale(nextScale);
  const ratio = scale / Math.max(view.scale, Number.EPSILON);
  return {
    scale,
    tx: centerX - (centerX - view.tx) * ratio,
    ty: centerY - (centerY - view.ty) * ratio,
  };
}

export function fitGraphView(
  layout: Pick<GraphLayout, 'width' | 'height'>,
  viewport: { readonly width: number; readonly height: number },
  padding = 24,
): GraphTransform {
  if (
    layout.width <= 0 ||
    layout.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  )
    return { scale: 1, tx: 0, ty: 0 };
  const availableWidth = Math.max(1, viewport.width - padding * 2);
  const availableHeight = Math.max(1, viewport.height - padding * 2);
  const scale = clampGraphScale(
    Math.min(
      availableWidth / layout.width,
      availableHeight / layout.height,
      MAX_GRAPH_SCALE,
    ),
  );
  return {
    scale,
    tx: (viewport.width - layout.width * scale) / 2,
    ty: (viewport.height - layout.height * scale) / 2,
  };
}
