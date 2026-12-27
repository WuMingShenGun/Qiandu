import { useState, useRef, useEffect } from 'react';
import type {
  BookGraphResponse,
  GraphCluster,
  GraphObject,
  QuoteAnchor,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { Trash2 } from 'lucide-react';
import {
  GraphCorrectionMenu,
  type ApplyCorrection,
} from './GraphCorrectionMenu.tsx';
import { graphSourceUrl } from './graph-source.ts';
import { relationLabels } from './graph-layout.ts';

function reviewStatus(object: GraphObject, frozen: boolean) {
  if (object.status === 'disabled') return '已停用复习';
  if (object.needsRelearn) return '待重学';
  if (object.masteryScore === null) return '未评估';
  if (frozen) return '复习提醒已暂停';
  return '回忆概率 ' + object.masteryScore + '%';
}

type Props = {
  graph: BookGraphResponse;
  selected: GraphCluster | GraphObject | null;
  onSelect: (id: string) => void;
  onExpand: (id: string) => void;
  onCorrect: ApplyCorrection;
  onMerge: () => void;
  busy?: boolean;
  expanded?: boolean;
  fullscreen?: boolean;
  onClose?: () => void;
};
export function GraphDetails({
  graph,
  selected,
  onSelect,
  onExpand,
  onCorrect,
  onMerge,
  busy = false,
  expanded = false,
  fullscreen = false,
  onClose,
}: Props) {
  const [errorState, setErrorState] = useState<{
    nodeId: string | null;
    message: string;
  } | null>(null);
  const [lastSelected, setLastSelected] = useState<
    GraphCluster | GraphObject | null
  >(selected);
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), [graph.bookId, selected?.id]);
  if (selected && selected !== lastSelected) {
    setLastSelected(selected);
  }
  const displayNode = fullscreen ? (selected ?? lastSelected) : selected;
  const error =
    errorState && errorState.nodeId === (displayNode?.id ?? null)
      ? errorState.message
      : '';
  const isOpen = !fullscreen || selected !== null;
  const className = fullscreen
    ? 'graph-details graph-details--overlay'
    : 'graph-details';
  if (!displayNode)
    return (
      <aside
        className={className}
        aria-label="节点详情"
        aria-hidden={fullscreen ? true : undefined}
        inert={fullscreen ? true : undefined}
        data-open={fullscreen ? 'false' : undefined}
      >
        <p>选择节点查看详情</p>
      </aside>
    );
  const cluster = 'claim' in displayNode ? displayNode : null;
  const object = 'statement' in displayNode ? displayNode : null;
  const postponedUntil =
    object?.inFreezeWindow || object?.exempt ? object.postponedUntilAt : null;
  const vacation = !!graph.vacationPausedAt;
  const freezeLabel =
    object?.status === 'disabled'
      ? null
      : vacation
        ? '⏳ 休假免扰中'
        : postponedUntil
          ? (object?.exempt ? '⏳ 已顺延豁免至 ' : '⏳ 已顺延至 ') +
            postponedUntil.slice(0, 10)
          : null;
  const objectIds = new Set(graph.objects.map((item) => item.id));
  const clusterHasVisibleChildren =
    cluster !== null && cluster.childObjectIds.some((id) => objectIds.has(id));
  const parentClusters = object
    ? graph.clusters.filter((item) => item.childObjectIds.includes(object.id))
    : [];
  const neighbors = graph.edges.filter(
    (edge) =>
      edge.layer === (cluster ? 'l1' : 'l2') &&
      (edge.sourceId === displayNode.id || edge.targetId === displayNode.id),
  );
  const all = new Map(
    [...graph.clusters, ...graph.objects].map((node) => [node.id, node]),
  );
  const reasoning = new Set<string>();
  for (const id of cluster?.childObjectIds ?? []) {
    const child = all.get(id);
    if (child && 'statement' in child) reasoning.add(child.statement);
  }
  for (const edge of neighbors) {
    if (
      edge.edgeType !== 'parallel' &&
      edge.edgeType !== 'contrast' &&
      edge.edgeType !== 'rebuttal'
    )
      reasoning.add(edge.evidenceAnchor.quote);
  }
  if (!reasoning.size && displayNode.anchors[0])
    reasoning.add(displayNode.anchors[0].quote);
  async function jump(anchor: QuoteAnchor) {
    if (!displayNode) return;
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    setErrorState(null);
    const activeId = displayNode.id;
    try {
      const pages = await libraryClient.getBookPages(
        graph.bookId,
        anchor.layerType,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const url = graphSourceUrl(
        graph.bookId,
        anchor,
        pages.pages.find((page) => page.physicalPage === anchor.physicalPage),
      );
      if (url) window.location.hash = url;
      else
        setErrorState({
          nodeId: activeId,
          message: '原文已变化，无法精确定位。',
        });
    } catch {
      if (!controller.signal.aborted)
        setErrorState({ nodeId: activeId, message: '无法读取原文，请重试。' });
    }
  }
  return (
    <aside
      className={className}
      aria-label="节点详情"
      aria-hidden={fullscreen ? !isOpen : undefined}
      inert={fullscreen ? !isOpen : undefined}
      data-open={fullscreen ? (isOpen ? 'true' : 'false') : undefined}
    >
      <div className="graph-details-header">
        <h2>{cluster ? '论点' : '知识点'}</h2>
        {!displayNode.isOrphaned && (
          <GraphCorrectionMenu
            key={displayNode.id}
            node={displayNode}
            mode={graph.mode}
            disabled={busy}
            onCorrect={onCorrect}
            onMerge={onMerge}
          />
        )}
        {onClose && (
          <button
            type="button"
            className="graph-details-close"
            aria-label="关闭节点详情"
            onClick={onClose}
          >
            关闭
          </button>
        )}
      </div>
      <h3>{cluster?.claim ?? object?.statement}</h3>
      {cluster && clusterHasVisibleChildren && (
        <button
          className="graph-action"
          type="button"
          aria-expanded={expanded}
          onClick={() => onExpand(cluster.id)}
        >
          {expanded ? '收起知识点' : '展开知识点'}
        </button>
      )}
      {object && object.status !== 'disabled' && (
        <>
          <h4>所属论点</h4>
          {parentClusters.length > 0 ? (
            <>
              {parentClusters.length > 1 && (
                <p>
                  <span className="graph-shared-badge">
                    共属 {parentClusters.length} 论点
                  </span>
                </p>
              )}
              <ul>
                {parentClusters.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="graph-link"
                      onClick={() => onSelect(item.id)}
                    >
                      {item.claim}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>孤立知识点（未归入任何论点）</p>
          )}
        </>
      )}
      {object && graph.mode === 'cognitive' && (
        <p>
          {reviewStatus(object, !!freezeLabel)}
          {object.waitingForAdmission ? ' · 等待排入复习' : ''}
          {object.status === 'paused_quota'
            ? ' · 超出本书复习上限，暂缓排入'
            : ''}
          {object.status !== 'disabled' &&
          object.dueAt &&
          object.dueAt !== postponedUntil
            ? ` · 到期 ${object.dueAt.slice(0, 10)}`
            : ''}
        </p>
      )}
      {object && graph.mode === 'cognitive' && freezeLabel && (
        <p className="graph-freeze">
          {object.retrievability !== null && (
            <span>
              当前回忆概率：{Math.round(object.retrievability * 100)}%
            </span>
          )}
          <strong>{freezeLabel}</strong>
          <small>
            {vacation
              ? '休假期间暂停提醒，结束休假后恢复复习。'
              : '顺延期间暂停提醒，到期后自动恢复复习。'}
          </small>
        </p>
      )}
      {cluster?.stale && <p>结构待更新，部分成员来自历史快照。</p>}
      {cluster?.childSnapshots
        .filter(
          (point) => !graph.objects.some((object) => object.id === point.id),
        )
        .map((point) => (
          <p key={point.id}>待更新 · {point.statement}</p>
        ))}
      <h4>论据</h4>
      {reasoning.size ? (
        [...reasoning].map((text) => <p key={text}>{text}</p>)
      ) : (
        <p>暂无关联论据</p>
      )}
      <h4>原文出处</h4>
      {displayNode.anchors.length ? (
        displayNode.anchors.map((anchor, index) => (
          <CitationBlock key={index} anchor={anchor} onJumpToAnchor={jump} />
        ))
      ) : (
        <p>暂无原文出处</p>
      )}
      {error && <p role="alert">{error}</p>}
      {object && graph.mode === 'cognitive' && (
        <>
          <h4>作答历史</h4>
          {object.reviewHistory.length ? (
            <ul>
              {object.reviewHistory.map((log) => (
                <li key={log.id}>
                  {log.reviewedAt.slice(0, 10)} ·{' '}
                  {
                    (
                      {
                        again: '重来',
                        hard: '吃力',
                        good: '良好',
                        easy: '轻松',
                      } as const
                    )[log.rating]
                  }
                </li>
              ))}
            </ul>
          ) : (
            <p>暂无作答记录</p>
          )}
        </>
      )}
      <h4>相邻节点</h4>
      {neighbors.length ? (
        <ul>
          {neighbors.map((edge) => {
            const id =
              edge.sourceId === displayNode.id ? edge.targetId : edge.sourceId;
            const node = all.get(id);
            if (!node) return null;
            return (
              <li key={edge.id}>
                <button
                  type="button"
                  className="graph-link"
                  onClick={() => onSelect(id)}
                >
                  {'claim' in node ? node.claim : node.statement}
                </button>{' '}
                <small>
                  {edge.sourceId === displayNode.id ? '→' : '←'}{' '}
                  {relationLabels[edge.edgeType]}
                </small>
                <button
                  className="graph-delete-edge"
                  type="button"
                  disabled={busy}
                  aria-label="删除此关系边"
                  title="删除此关系边"
                  onClick={() =>
                    onCorrect({
                      kind: 'delete_edge',
                      targetLayer: edge.layer,
                      fromId: edge.sourceId,
                      toId: edge.targetId,
                      relationType: edge.edgeType,
                    })
                  }
                >
                  <Trash2 aria-hidden size={15} />
                </button>
                <CitationBlock
                  anchor={edge.evidenceAnchor}
                  onJumpToAnchor={jump}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <p>暂无相邻节点</p>
      )}
    </aside>
  );
}
