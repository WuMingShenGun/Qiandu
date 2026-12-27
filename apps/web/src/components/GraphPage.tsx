import { useEffect, useMemo, useState } from 'react';
import { buildBookGraphRoute, type BookGraphResponse } from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { buildBookHashUrl } from '../lib/hash-route.ts';
import { libraryClient } from '../lib/library-client.ts';
import { AiUnavailableInlineCard } from './AiUnavailableInlineCard.tsx';
import { GraphCanvas } from './graph/GraphCanvas.tsx';
import { GraphDetails } from './graph/GraphDetails.tsx';
import { TermHint } from './shared/TermHint.tsx';
import {
  allExpanded,
  defaultExpanded,
  isClusterExpanded,
  viewIds,
} from './graph/graph-layout.ts';
import './graph/graph.css';

export function GraphPage({
  bookId,
  isOffline = false,
}: {
  bookId: string;
  isOffline?: boolean;
}) {
  const [graph, setGraph] = useState<BookGraphResponse | null>(null);
  const [gate, setGate] = useState<
    | { status: 'loading' }
    | { status: 'ready' }
    | { status: 'unauthorized' }
    | { status: 'unavailable' }
    | { status: 'error' }
  >({ status: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const [detail, capabilities] = await Promise.all([
          libraryClient.getBookDetail(bookId, controller.signal),
          capabilitiesClient.getCapabilities({
            bookId,
            signal: controller.signal,
          }),
        ]);
        if (controller.signal.aborted) return;
        if (!detail.book.allowOutboundContent) {
          setGate({ status: 'unauthorized' });
          return;
        }
        if (!capabilities.features.prep.available) {
          setGate({ status: 'unavailable' });
          return;
        }
        if (
          detail.book.readingMode !== 'cognitive' &&
          detail.book.readingMode !== 'reflective'
        ) {
          setGate({ status: 'error' });
          return;
        }
        const result = await libraryClient.requestJson<BookGraphResponse>(
          buildBookGraphRoute(bookId),
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setGraph(result);
          setGate({ status: 'ready' });
        }
      } catch {
        if (!controller.signal.aborted) setGate({ status: 'error' });
      }
    }
    if (!isOffline) void load();
    return () => controller.abort();
  }, [bookId, isOffline]);
  if (isOffline)
    return (
      <main className="graph-page">
        <p role="status">离线时无法加载知识图谱，请恢复网络连接后重试。</p>
      </main>
    );
  if (gate.status === 'unauthorized')
    return (
      <main className="graph-page">
        <p role="note">本书已禁止原文外发，保持纯本地安静阅读。</p>
        <a href={buildBookHashUrl(bookId)}>返回书籍</a>
      </main>
    );
  if (gate.status === 'unavailable')
    return (
      <main className="graph-page">
        <AiUnavailableInlineCard />
        <a href={buildBookHashUrl(bookId)}>返回书籍</a>
      </main>
    );
  if (gate.status === 'error')
    return (
      <main className="graph-page">
        <p role="alert">图谱加载失败，请检查网络后重试。</p>
      </main>
    );
  if (gate.status === 'loading')
    return (
      <main className="graph-page">
        <p role="status">正在检查图谱能力…</p>
      </main>
    );
  if (!graph || graph.bookId !== bookId)
    return (
      <main className="graph-page">
        <p>正在加载图谱…</p>
      </main>
    );
  if (
    graph.mode === 'reflective' &&
    (!graph.chapters.length ||
      graph.chapters.some((chapter) => chapter.structureState !== 'available'))
  )
    return (
      <main className="graph-page">
        <p role="status">请先生成全书结构，再查看知识图谱。</p>
        <a href={buildBookHashUrl(bookId)}>生成全书结构</a>
      </main>
    );
  return <GraphView key={bookId} graph={graph} />;
}

const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 12,
});

export function GraphView({ graph }: { graph: BookGraphResponse }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() =>
    defaultExpanded(graph),
  );
  const [showAllRelations, setShowAllRelations] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!fullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fullscreen]);
  const selectedNode = useMemo(
    () =>
      [...graph.clusters, ...graph.objects].find(
        (item) => item.id === selected,
      ) ?? null,
    [graph, selected],
  );
  const selectedCluster =
    selectedNode && 'claim' in selectedNode ? selectedNode : null;
  const selectedClusterExpanded =
    selectedCluster !== null && isClusterExpanded(expanded, selectedCluster);
  function closeOverlayDetails() {
    const nodeId = selected;
    setSelected(null);
    if (!nodeId) return;
    const restore = () => {
      const target = Array.from(
        document.querySelectorAll<HTMLElement>('[data-graph-node]'),
      ).find((element) => element.dataset.graphNode === nodeId);
      if (target && target.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restore);
    } else {
      restore();
    }
  }
  function toggleExpand(viewId: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(viewId)) next.delete(viewId);
      else next.add(viewId);
      return next;
    });
  }
  function toggleClusterExpand(clusterId: string) {
    const cluster = graph.clusters.find((item) => item.id === clusterId);
    setExpanded((current) => {
      const next = new Set(current);
      const viewId = viewIds.cluster(clusterId);
      const chapterViewId = cluster ? viewIds.chapter(cluster.chapterId) : null;
      const open =
        next.has(viewId) && (chapterViewId === null || next.has(chapterViewId));
      if (open) {
        next.delete(viewId);
      } else {
        next.add(viewId);
        if (chapterViewId) next.add(chapterViewId);
      }
      return next;
    });
  }
  return (
    <main
      className={
        fullscreen ? 'graph-page graph-page--fullscreen' : 'graph-page'
      }
      data-fullscreen={fullscreen ? 'true' : undefined}
    >
      <header className="graph-header">
        <div>
          <a href={`#/books/${encodeURIComponent(graph.bookId)}`}>返回书籍</a>
          <h1>知识图谱</h1>
          <p>
            {graph.mode === 'reflective' ? '阅读体悟' : '认知理解'} ·{' '}
            {graph.clusters.length} 个论点 · {graph.objects.length} 个知识点
          </p>
        </div>
      </header>
      {graph.mode === 'cognitive' && (
        <div className="graph-legend" aria-label="掌握度图例">
          <span>未评估</span>
          <span>需复习 &lt; {percent.format(graph.redThreshold)}</span>
          <span>
            接近阈值 {percent.format(graph.redThreshold)}–
            {percent.format(graph.targetRetention)}
          </span>
          <span>掌握良好 &gt; {percent.format(graph.targetRetention)}</span>
          <span className="graph-legend-exempt">
            ⏳ 顺延豁免 · 暂停复习提醒
          </span>
        </div>
      )}
      {graph.chapters.some((ch) => ch.structureState !== 'available') && (
        <div className="graph-missing">
          <strong>未备课</strong>
          <TermHint term="orphan" />
          <span>
            {
              graph.chapters.filter((ch) => ch.structureState !== 'available')
                .length
            }{' '}
            个章节尚无结构
          </span>
        </div>
      )}
      <div
        className={
          fullscreen
            ? 'graph-workspace graph-workspace--fullscreen'
            : 'graph-workspace'
        }
        data-fullscreen={fullscreen ? 'true' : undefined}
      >
        <section className="graph-main" aria-label="图谱">
          <div className="graph-toolbar">
            <strong>横向知识树</strong>
            <div className="graph-toolbar-actions">
              <button
                type="button"
                className="graph-relation-toggle"
                aria-pressed={showAllRelations}
                onClick={() => setShowAllRelations((value) => !value)}
              >
                显示全部关系线
              </button>
              <button
                type="button"
                className="graph-relation-toggle graph-fullscreen-toggle"
                aria-pressed={fullscreen}
                onClick={() => setFullscreen((value) => !value)}
              >
                {fullscreen ? '退出全屏' : '全屏'}
              </button>
            </div>
          </div>
          <GraphCanvas
            graph={graph}
            expanded={expanded}
            selected={selected}
            showAllRelations={showAllRelations}
            fullscreen={fullscreen}
            onSelect={setSelected}
            onToggleExpand={toggleExpand}
            onExpandAll={() => setExpanded(allExpanded(graph))}
            onShowClustersOnly={() => setExpanded(defaultExpanded(graph))}
          />
          {graph.clusters.length === 0 && <p>暂无论点</p>}
        </section>
        <GraphDetails
          graph={graph}
          selected={selectedNode}
          expanded={selectedClusterExpanded}
          fullscreen={fullscreen}
          onClose={fullscreen ? closeOverlayDetails : undefined}
          onSelect={setSelected}
          onExpand={(clusterId) => toggleClusterExpand(clusterId)}
        />
      </div>
    </main>
  );
}
