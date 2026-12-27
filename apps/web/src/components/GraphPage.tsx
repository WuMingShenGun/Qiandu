import { useResponsiveLayout } from '../lib/use-responsive-layout.ts';
import { GraphOutlineAccordion } from './graph/GraphOutlineAccordion.tsx';
import { useEffect, useMemo, useState } from 'react';
import { buildBookGraphRoute, type BookGraphResponse } from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { buildBookHashUrl } from '../lib/hash-route.ts';
import { hasAvailableStructure } from '../lib/p3-entry-gates.ts';
import { libraryClient } from '../lib/library-client.ts';
import { AiUnavailableInlineCard } from './AiUnavailableInlineCard.tsx';
import { TermHint } from './shared/TermHint.tsx';
import { GraphCanvas } from './graph/GraphCanvas.tsx';
import { useGraphCorrections } from './graph/useGraphCorrections.ts';
import { GraphMergeDialog, nodeTitle } from './graph/GraphMergeDialog.tsx';
import type { CorrectionNode } from './graph/GraphCorrectionMenu.tsx';
import { GraphHiddenPanel } from './graph/GraphHiddenPanel.tsx';
import { GraphMergeConfirmBanner } from './graph/GraphMergeConfirmBanner.tsx';
import { GraphDetails } from './graph/GraphDetails.tsx';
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
  const [attempt, setAttempt] = useState(0);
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
  }, [bookId, isOffline, attempt]);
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
        <button
          className="graph-action"
          type="button"
          onClick={() => {
            setGate({ status: 'loading' });
            setAttempt((value) => value + 1);
          }}
        >
          重试
        </button>{' '}
        <a className="graph-link" href={buildBookHashUrl(bookId)}>
          返回书籍详情
        </a>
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
  if (graph.mode === 'reflective' && !hasAvailableStructure(graph.chapters))
    return (
      <main className="graph-page">
        <p role="status">请先生成全书结构，完成一章后即可查看知识图谱。</p>
        <a href={buildBookHashUrl(bookId)}>生成全书结构</a>
      </main>
    );
  return <GraphView key={bookId} graph={graph} />;
}

const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 12,
});

export function GraphView({ graph: initial }: { graph: BookGraphResponse }) {
  const { graph, revision, correct, resolve, busy, notice, error, retry } =
    useGraphCorrections(initial);
  const { isMobileLayout } = useResponsiveLayout();
  const [canvas, setCanvas] = useState(false);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [merge, setMerge] = useState<{
    from: CorrectionNode;
    to?: CorrectionNode;
  } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() =>
    defaultExpanded(graph),
  );
  const [showAllRelations, setShowAllRelations] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const outline = isMobileLayout && !canvas && !fullscreen;
  function startMerge(from: CorrectionNode) {
    setHiddenOpen(false);
    setMerge({ from });
  }
  function selectNode(id: string | null) {
    if (!merge) {
      setSelected(id);
      return;
    }
    const pool = 'claim' in merge.from ? graph.clusters : graph.objects;
    const to = pool.find((item) => item.id === id);
    if (to && to.id !== merge.from.id && !to.isOrphaned)
      setMerge({ from: merge.from, to });
  }
  useEffect(() => {
    if (!fullscreen && !merge) return;
    const previousOverflow = document.body.style.overflow;
    if (fullscreen) document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        if (merge) setMerge(null);
        else setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fullscreen, merge]);
  const selectedNode = useMemo(
    () =>
      [
        ...graph.clusters,
        ...graph.objects,
        ...(graph.disabledObjects ?? []),
      ].find((item) => item.id === selected) ?? null,
    [graph, selected],
  );
  const selectedCluster =
    selectedNode && 'claim' in selectedNode ? selectedNode : null;
  const parent = selectedCluster
    ? viewIds.chapter(selectedCluster.chapterId)
    : undefined;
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
  function toggleExpand(viewId: string, parent?: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(viewId) && (!parent || next.has(parent)))
        next.delete(viewId);
      else {
        next.add(viewId);
        if (parent) next.add(parent);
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
            {graph.clusters.length} 个论点 · {graph.objects.length} 个知识点 ·
            孤立知识点 <TermHint term="orphan" /> · 覆盖率{' '}
            <TermHint term="coverage" />
          </p>
        </div>
      </header>
      {graph.mode === 'cognitive' && (
        <div className="graph-legend" aria-label="回忆概率图例">
          <span>未评估</span>
          <span>
            需复习 · 回忆概率 <TermHint term="retrieval-probability" /> &lt;{' '}
            {percent.format(graph.redThreshold)}
          </span>
          <span>
            接近阈值 {percent.format(graph.redThreshold)}–
            {percent.format(graph.targetRetention)}
          </span>
          <span>
            掌握良好 · 回忆概率 &gt; {percent.format(graph.targetRetention)}
            （目标保持率）
          </span>
          <span className="graph-legend-red">论点红点 · 含需复习的知识点</span>
          <span className="graph-legend-yellow">
            论点黄点 · 含接近阈值的知识点
          </span>
          <span className="graph-legend-exempt">
            ⏳ 顺延豁免 · 暂停复习提醒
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
            {isMobileLayout && !fullscreen ? (
              <button
                type="button"
                data-graph-mode-toggle="true"
                className="graph-action min-h-11"
                onClick={() => setCanvas(!canvas)}
              >
                {outline ? '切换自由画布' : '切换大纲'}
              </button>
            ) : (
              <strong>横向知识树</strong>
            )}
            <div className="graph-toolbar-actions">
              <button
                type="button"
                className="graph-details-close"
                disabled={!!merge}
                aria-expanded={hiddenOpen}
                onClick={() => setHiddenOpen(!hiddenOpen)}
              >
                已隐藏
              </button>
              {!outline && (
                <>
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
                </>
              )}
            </div>
          </div>
          {error && (
            <p role="alert" className="graph-notice">
              {error}
              {retry && (
                <button type="button" className="graph-link" onClick={retry}>
                  重试
                </button>
              )}
            </p>
          )}
          {merge ? (
            <div className="graph-notice" role="status">
              请点选要与『{nodeTitle(merge.from)}』合并的同层节点（按 Esc 取消）{' '}
              <button
                type="button"
                className="graph-link"
                onClick={() => setMerge(null)}
              >
                取消
              </button>
              {merge.to && (
                <GraphMergeDialog
                  mode={graph.mode}
                  from={merge.from}
                  to={merge.to}
                  onCancel={() => setMerge(null)}
                  onCorrect={correct}
                />
              )}
            </div>
          ) : (
            <>
              {notice && (
                <p role="status" className="graph-notice">
                  {notice}
                </p>
              )}
              <GraphMergeConfirmBanner
                items={graph.pendingMergeConfirmations ?? []}
                busy={busy}
                onResolve={resolve}
              />
              {!!graph.disabledObjects?.length &&
                graph.mode === 'cognitive' && (
                  <details className="graph-panel graph-disabled">
                    <summary>
                      已停用复习（{graph.disabledObjects.length}）
                    </summary>
                    <ul>
                      {graph.disabledObjects.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="graph-link"
                            onClick={() => setSelected(item.id)}
                          >
                            {item.statement}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              {hiddenOpen && (
                <GraphHiddenPanel
                  key={revision}
                  graph={graph}
                  busy={busy}
                  onCorrect={correct}
                />
              )}
            </>
          )}
          {outline ? (
            <GraphOutlineAccordion
              graph={graph}
              selected={merge ? null : selectedNode}
              busy={busy}
              onCorrect={correct}
              onMerge={startMerge}
              onSelect={selectNode}
              mergeSource={merge?.from}
            />
          ) : (
            <GraphCanvas
              mergeSource={merge?.from}
              graph={graph}
              expanded={expanded}
              selected={selected}
              showAllRelations={showAllRelations}
              fullscreen={fullscreen}
              onSelect={selectNode}
              onToggleExpand={toggleExpand}
              onExpandAll={() => setExpanded(allExpanded(graph))}
              onShowClustersOnly={() => setExpanded(defaultExpanded(graph))}
            />
          )}
          {graph.clusters.length === 0 && <p>暂无论点</p>}
        </section>
        {(!outline ||
          graph.disabledObjects?.some((item) => item.id === selected)) && (
          <GraphDetails
            graph={graph}
            selected={merge ? null : selectedNode}
            busy={busy}
            onCorrect={correct}
            onMerge={() => {
              if (selectedNode) startMerge(selectedNode);
            }}
            expanded={selectedClusterExpanded}
            fullscreen={fullscreen}
            onClose={fullscreen ? closeOverlayDetails : undefined}
            onSelect={setSelected}
            onExpand={(id) => toggleExpand(viewIds.cluster(id), parent)}
          />
        )}
      </div>
    </main>
  );
}
