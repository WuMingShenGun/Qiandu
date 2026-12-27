import { useEffect, useState } from 'react';
import {
  buildHiddenGraphItemsRoute,
  type BookGraphResponse,
  type HiddenGraphItemsResponse,
} from '@qiandu/shared';
import { buildBookHashUrl } from '../../lib/hash-route.ts';
import { libraryClient } from '../../lib/library-client.ts';
import type { ApplyCorrection } from './GraphCorrectionMenu.tsx';
import { relationLabels } from './graph-layout.ts';

type Actions = { busy: boolean; onCorrect: ApplyCorrection };

export function HiddenGroups({
  items,
  names,
  busy,
  onCorrect,
}: Actions & {
  items: HiddenGraphItemsResponse;
  names: ReadonlyMap<string, string>;
}) {
  const labels = new Map(names);
  for (const node of [
    ...items.manualHiddenNodes,
    ...items.derivedExcludedNodes,
  ])
    labels.set(node.targetId, node.statement);
  return (
    <div
      className="graph-hidden graph-panel"
      aria-label="已隐藏的图谱内容"
      role="region"
    >
      <h2>手动隐藏的节点</h2>
      {items.manualHiddenNodes.length === 0 && <p>暂无隐藏节点</p>}
      <ul>
        {items.manualHiddenNodes.map(
          ({
            correctionId,
            targetLayer,
            targetId,
            statement,
            chapterTitle,
            isCascadedChild,
          }) => (
            <li key={correctionId + ':' + targetId}>
              <span>
                {chapterTitle} · {targetLayer === 'l1' ? '论点' : '知识点'}
                {isCascadedChild ? '（随论点隐藏）' : ''} · {statement}
              </span>
              <button
                type="button"
                className="graph-details-close"
                disabled={busy}
                onClick={() =>
                  onCorrect({
                    kind: 'restore_node',
                    correctionId,
                    targetLayer,
                    targetId,
                  })
                }
              >
                恢复
              </button>
            </li>
          ),
        )}
      </ul>
      <h2>手动删除的关系边</h2>
      {items.manualDeletedEdges.length === 0 && <p>暂无删除的关系边</p>}
      <ul>
        {items.manualDeletedEdges.map(
          ({ correctionId, fromId, toId, relationType }) => (
            <li key={correctionId}>
              <span>
                {labels.get(fromId) ?? '原节点'} →{' '}
                {labels.get(toId) ?? '目标节点'} ·{' '}
                {relationLabels[relationType as keyof typeof relationLabels] ??
                  '关联'}
              </span>
              <button
                type="button"
                className="graph-details-close"
                disabled={busy}
                onClick={() =>
                  onCorrect({ kind: 'restore_edge', correctionId })
                }
              >
                恢复
              </button>
            </li>
          ),
        )}
      </ul>
      <h2>按章节设置排除</h2>
      {items.derivedExcludedNodes.length === 0 && <p>暂无排除节点</p>}
      <ul>
        {items.derivedExcludedNodes.map((node) => (
          <li key={node.targetLayer + ':' + node.targetId}>
            <span>
              {node.statement} ·{' '}
              {node.source === 'non_content_chapter'
                ? '来自非正文章节：' + node.chapterTitle
                : node.chapterTitle + ' · 该章已关闭备课'}
            </span>
            <a
              className="graph-link"
              href={
                buildBookHashUrl(items.bookId) +
                '?chapterId=' +
                encodeURIComponent(node.chapterId)
              }
            >
              去修改章节设置
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function GraphHiddenPanel({
  graph,
  ...actions
}: Actions & { graph: BookGraphResponse }) {
  const [result, setResult] = useState<
    HiddenGraphItemsResponse | 'error' | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    libraryClient
      .requestJson<HiddenGraphItemsResponse>(
        buildHiddenGraphItemsRoute(graph.bookId),
        { signal },
      )
      .then(
        (items) => {
          if (!signal.aborted) setResult(items);
        },
        () => {
          if (!signal.aborted) setResult('error');
        },
      );
    return () => controller.abort();
  }, [graph.bookId, attempt]);
  if (result === 'error')
    return (
      <p role="alert">
        已隐藏内容加载失败。
        <button
          type="button"
          onClick={() => {
            setResult(null);
            setAttempt((value) => value + 1);
          }}
        >
          重试
        </button>
      </p>
    );
  if (!result) return <p role="status">正在加载已隐藏内容…</p>;
  const names = new Map<string, string>();
  for (const item of graph.clusters) names.set(item.id, item.claim);
  for (const item of [...graph.objects, ...(graph.disabledObjects ?? [])])
    names.set(item.id, item.statement);
  return <HiddenGroups {...actions} items={result} names={names} />;
}
