import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { BookGraphResponse } from '@qiandu/shared';
import {
  allExpanded,
  defaultExpanded,
  clipGraphLayout,
  fitGraphView,
  isInteractiveNode,
  layoutGraphTree,
  layoutRelationEdges,
  zoomGraphAt,
  type LayoutNode,
} from './graph-layout.ts';
import type { CorrectionNode } from './GraphCorrectionMenu.tsx';
import { GraphNodeView } from './GraphNode.tsx';

const MAX_ALWAYS_VISIBLE_EDGE_LABELS = 24;

function mergeBlocked(node: LayoutNode, source?: CorrectionNode) {
  if (!source) return false;
  const candidate = 'claim' in source ? node.cluster : node.object;
  return !candidate || candidate.id === source.id || candidate.isOrphaned;
}

type Props = {
  mergeSource?: CorrectionNode | undefined;
  graph: BookGraphResponse;
  expanded: ReadonlySet<string>;
  selected: string | null;
  showAllRelations: boolean;
  fullscreen?: boolean;
  onSelect: (id: string) => void;
  onToggleExpand: (viewId: string) => void;
  onExpandAll: () => void;
  onShowClustersOnly: () => void;
};

export function GraphCanvas({
  graph,
  mergeSource,
  expanded,
  selected,
  showAllRelations,
  fullscreen = false,
  onSelect,
  onToggleExpand,
  onExpandAll,
  onShowClustersOnly,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 960, height: 520 });
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const [dragging, setDragging] = useState(false);
  const [active, setActive] = useState<{
    viewId: string;
    id: string;
  } | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const dragState = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originTx: number;
    originTy: number;
  } | null>(null);
  const layout = useMemo(() => {
    if (!mergeSource) return layoutGraphTree(graph, { expanded });
    const branches =
      'claim' in mergeSource ? defaultExpanded(graph) : allExpanded(graph);
    return layoutGraphTree(graph, { expanded: branches });
  }, [graph, expanded, mergeSource]);
  const layoutRef = useRef(layout);
  const pendingFitRef = useRef(false);
  const prevFullscreenRef = useRef(fullscreen);
  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);
  const chapterById = useMemo(
    () =>
      new Map(graph.chapters.map((chapter) => [chapter.chapterId, chapter])),
    [graph.chapters],
  );

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    let initialized = false;
    const resize = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width <= 0 || height <= 0) return;
      setSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
      if (!initialized || pendingFitRef.current) {
        initialized = true;
        pendingFitRef.current = false;
        setView(fitGraphView(layoutRef.current, { width, height }));
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (prevFullscreenRef.current === fullscreen) return;
    prevFullscreenRef.current = fullscreen;
    pendingFitRef.current = true;
    const frame = requestAnimationFrame(() => {
      const element = viewport.current;
      if (!element || !pendingFitRef.current) return;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width > 0 && height > 0) {
        pendingFitRef.current = false;
        setSize((current) =>
          current.width === width && current.height === height
            ? current
            : { width, height },
        );
        setView(fitGraphView(layoutRef.current, { width, height }));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [fullscreen]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const centerX = event.clientX - rect.left;
      const centerY = event.clientY - rect.top;
      const factor = Math.exp(-event.deltaY * 0.0015);
      setView((current) =>
        zoomGraphAt(current, current.scale * factor, centerX, centerY),
      );
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    if (!pendingFocus) return;
    const element = viewport.current?.querySelector<HTMLButtonElement>(
      `[data-graph-view-id="${CSS.escape(pendingFocus)}"]`,
    );
    if (element) {
      element.focus();
      setPendingFocus(null);
    }
  }, [pendingFocus, size, view]);

  const clipped = useMemo(
    () =>
      clipGraphLayout(layout, {
        ...view,
        width: size.width,
        height: size.height,
      }),
    [layout, view, size],
  );
  const activeId = active?.id ?? selected;
  const relationPaths = useMemo(
    () =>
      layoutRelationEdges(clipped.nodes, layout.relations, {
        activeId,
        activeViewId: active?.viewId ?? null,
        showAll: showAllRelations,
      }),
    [clipped.nodes, layout.relations, activeId, active, showAllRelations],
  );

  function zoomBy(factor: number) {
    setView((current) =>
      zoomGraphAt(
        current,
        current.scale * factor,
        size.width / 2,
        size.height / 2,
      ),
    );
  }
  function fit() {
    setView(fitGraphView(layout, size));
  }
  const revealNode = useCallback(
    (node: LayoutNode) => {
      setView((current) => {
        const left = node.x * current.scale + current.tx;
        const top = node.y * current.scale + current.ty;
        const right = (node.x + node.width) * current.scale + current.tx;
        const bottom = (node.y + node.height) * current.scale + current.ty;
        if (
          left >= 0 &&
          top >= 0 &&
          right <= size.width &&
          bottom <= size.height
        )
          return current;
        return {
          ...current,
          tx: size.width / 2 - (node.x + node.width / 2) * current.scale,
          ty: size.height / 2 - (node.y + node.height / 2) * current.scale,
        };
      });
    },
    [size],
  );
  useEffect(() => {
    if (!mergeSource) return;
    const frame = requestAnimationFrame(() => {
      const visible = viewport.current?.querySelector<HTMLButtonElement>(
        'button[data-graph-node]:not(:disabled)',
      );
      if (visible) {
        visible.focus();
        return;
      }
      const first = layout.nodes.find(
        (node) => !mergeBlocked(node, mergeSource),
      );
      if (first) {
        revealNode(first);
        setPendingFocus(first.viewId);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [mergeSource, layout, revealNode]);
  function moveFocus(viewId: string, direction: 1 | -1) {
    const index = layout.nodes.findIndex((node) => node.viewId === viewId);
    if (index < 0) return;
    for (
      let targetIndex = index + direction;
      targetIndex >= 0 && targetIndex < layout.nodes.length;
      targetIndex += direction
    ) {
      const target = layout.nodes[targetIndex]!;
      if (!isInteractiveNode(target) || mergeBlocked(target, mergeSource))
        continue;
      revealNode(target);
      setPendingFocus(target.viewId);
      return;
    }
  }
  function handleNodeKeyDown(
    event: ReactKeyboardEvent<HTMLElement>,
    viewId: string,
  ) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(viewId, 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(viewId, -1);
    }
  }
  function activate(node: LayoutNode) {
    setActive({ viewId: node.viewId, id: node.id });
  }
  function deactivate(node: LayoutNode) {
    setActive((current) => (current?.viewId === node.viewId ? null : current));
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (
      target.closest(
        '[data-graph-node], [data-graph-toggle], .graph-canvas-controls',
      )
    )
      return;
    dragState.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originTx: view.tx,
      originTy: view.ty,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  }
  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragState.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setView((current) => ({
      ...current,
      tx: drag.originTx + dx,
      ty: drag.originTy + dy,
    }));
  }
  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragState.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragState.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return (
    <div
      ref={viewport}
      className="graph-canvas"
      tabIndex={0}
      aria-label="知识图谱画布"
      data-graph-viewport
      data-dragging={dragging ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <div
        className="graph-surface"
        style={{
          width: layout.width,
          height: layout.height,
          transform: `translate(${Math.round(view.tx)}px, ${Math.round(view.ty)}px) scale(${Math.round(view.scale * 1000) / 1000})`,
        }}
      >
        <svg
          aria-hidden="true"
          className="graph-tree-edges"
          width={layout.width}
          height={layout.height}
        >
          {clipped.treeEdges.map((edge) => (
            <path key={edge.key} className="graph-tree-edge" d={edge.d} />
          ))}
        </svg>
        {clipped.nodes.map((node) => (
          <GraphNodeView
            key={node.viewId}
            node={node}
            graph={graph}
            chapter={
              node.chapter ??
              (node.chapterId ? chapterById.get(node.chapterId) : undefined)
            }
            merging={!!mergeSource}
            disabled={mergeBlocked(node, mergeSource)}
            selected={selected === node.id}
            onSelect={onSelect}
            onToggleExpand={onToggleExpand}
            onActivate={activate}
            onDeactivate={deactivate}
            onKeyDown={handleNodeKeyDown}
          />
        ))}
        {relationPaths.length > 0 && (
          <svg
            role="group"
            aria-label="节点关系"
            className="graph-relations"
            width={layout.width}
            height={layout.height}
          >
            <defs>
              <marker
                id="graph-relation-arrow"
                markerWidth="7"
                markerHeight="7"
                refX="6"
                refY="3.5"
                orient="auto"
              >
                <path d="M0 0 L7 3.5 L0 7 Z" fill="var(--qiandu-muted)" />
              </marker>
              <marker
                id="graph-relation-arrow-active"
                markerWidth="7"
                markerHeight="7"
                refX="6"
                refY="3.5"
                orient="auto"
              >
                <path d="M0 0 L7 3.5 L0 7 Z" fill="var(--qiandu-accent)" />
              </marker>
            </defs>
            {relationPaths.map((relation) => (
              <g
                key={relation.id}
                role="img"
                aria-label={relation.description}
                data-graph-relation={relation.id}
                data-edge-type={relation.edgeType}
              >
                <path
                  className={`graph-relation graph-relation--${relation.layer}${relation.highlighted ? ' graph-relation--highlighted' : ''}`}
                  d={relation.d}
                  markerEnd={
                    relation.highlighted
                      ? 'url(#graph-relation-arrow-active)'
                      : 'url(#graph-relation-arrow)'
                  }
                />
                {(relationPaths.length <= MAX_ALWAYS_VISIBLE_EDGE_LABELS ||
                  relation.highlighted) && (
                  <text
                    className="graph-relation-label"
                    x={relation.labelX}
                    y={relation.labelY}
                  >
                    {relation.label}
                  </text>
                )}
              </g>
            ))}
          </svg>
        )}
      </div>
      <div
        className="graph-canvas-controls"
        role="toolbar"
        aria-label="图谱缩放与展开控制"
      >
        <button type="button" onClick={() => zoomBy(1.25)}>
          放大
        </button>
        <button type="button" onClick={() => zoomBy(0.8)}>
          缩小
        </button>
        <button type="button" onClick={fit}>
          适应画布
        </button>
        {!mergeSource && (
          <>
            <button type="button" onClick={onShowClustersOnly}>
              仅看论点
            </button>
            <button type="button" onClick={onExpandAll}>
              全部展开
            </button>
          </>
        )}
        <span className="graph-zoom-value" data-graph-zoom>
          {Math.round(view.scale * 100)}%
        </span>
      </div>
    </div>
  );
}
