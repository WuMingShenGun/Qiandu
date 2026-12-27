import { useEffect, useMemo, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import type { BookGraphResponse, GraphObject } from '@qiandu/shared';
import { GraphDetails } from './GraphDetails.tsx';
import {
  GraphCorrectionMenu,
  type ApplyCorrection,
  type CorrectionNode,
} from './GraphCorrectionMenu.tsx';
import { chapterLabel, groupGraphByChapter } from './graph-layout.ts';

interface Props {
  graph: BookGraphResponse;
  selected: CorrectionNode | null;
  onSelect: (id: string | null) => void;
  onCorrect: ApplyCorrection;
  onMerge: (from: CorrectionNode) => void;
  mergeSource?: CorrectionNode;
  busy?: boolean;
}

export function GraphOutlineAccordion({
  graph,
  selected,
  onSelect,
  onCorrect,
  onMerge,
  mergeSource,
  busy,
}: Props) {
  const {
    chapters,
    clustersByChapter,
    objectsById,
    isolatedByChapter,
    rootIsolated,
  } = useMemo(() => groupGraphByChapter(graph), [graph]);
  const root = useRef<HTMLDivElement>(null);
  const cognitive = graph.mode === 'cognitive';
  useEffect(() => {
    if (!selected) return;
    const items =
      root.current?.querySelectorAll<HTMLElement>('[data-graph-node]');
    const matches = Array.from(items ?? []).filter(
      (item) => item.dataset.graphNode === selected.id,
    );
    const target =
      matches.find((item) => item.getClientRects().length) ?? matches[0];
    if (!target) return;
    for (
      let parent = target.closest('details');
      parent;
      parent = parent.parentElement?.closest('details') ?? null
    )
      parent.open = true;
    target.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  function blocked(node: CorrectionNode) {
    return (
      !!mergeSource &&
      (node.isOrphaned ||
        node.id === mergeSource.id ||
        'claim' in node !== 'claim' in mergeSource)
    );
  }
  function items(objects: readonly GraphObject[]) {
    return objects.map((item) => {
      const expanded = selected?.id === item.id;
      return (
        <div key={item.id} className="border-t border-[var(--qiandu-border)]">
          <button
            type="button"
            data-graph-node={item.id}
            className="flex min-h-11 w-full items-center gap-2 py-2 text-left text-sm disabled:opacity-40"
            disabled={blocked(item)}
            aria-expanded={expanded}
            onClick={() => onSelect(expanded ? null : item.id)}
          >
            <span className="min-w-0 flex-1">{item.statement}</span>
            {cognitive && item.exempt && <small>豁免</small>}
            {cognitive &&
              item.masteryColor === 'green' &&
              !item.needsRelearn && (
                <small className="text-[var(--qiandu-sage)]">已掌握</small>
              )}
            <ChevronDown
              aria-hidden
              size={16}
              className={expanded ? 'rotate-180' : ''}
            />
          </button>
          {expanded && (
            <GraphDetails
              graph={graph}
              selected={item}
              onSelect={onSelect}
              onCorrect={onCorrect}
              onMerge={() => onMerge(item)}
              busy={busy}
              onExpand={onSelect}
            />
          )}
        </div>
      );
    });
  }
  return (
    <div
      ref={root}
      data-graph-outline="true"
      className="space-y-3 [overflow-wrap:anywhere]"
    >
      {chapters.map((chapter) => {
        const clusters = clustersByChapter.get(chapter.chapterId) ?? [];
        const isolated = isolatedByChapter.get(chapter.chapterId) ?? [];
        return (
          <details
            key={chapter.chapterId}
            open
            className="rounded-xl bg-[var(--qiandu-paper)] px-3"
          >
            <summary className="min-h-11 cursor-pointer py-3 font-serif font-semibold">
              {chapterLabel(chapter)}
            </summary>
            {clusters.map((cluster) => {
              const members = Array.from(
                new Set(cluster.childObjectIds),
              ).flatMap((id) => objectsById.get(id) ?? []);
              const mastered = members.filter(
                (item) => item.masteryColor === 'green' && !item.needsRelearn,
              ).length;
              const exempt = members.filter((item) => item.exempt).length;
              return (
                <details
                  key={cluster.id}
                  className="border-t border-[var(--qiandu-border)]"
                >
                  <summary
                    data-graph-node={cluster.id}
                    className="min-h-11 cursor-pointer py-3 text-sm font-medium"
                  >
                    {cluster.claim}
                    {cognitive && (
                      <span className="mt-1 flex flex-wrap gap-2 text-xs text-[var(--qiandu-muted)]">
                        <span>
                          {'覆盖率 ' + Math.round(cluster.coverage * 100) + '%'}
                        </span>
                        {!!mastered && (
                          <span className="text-[var(--qiandu-sage)]">
                            已掌握 {mastered}
                          </span>
                        )}
                        {!!exempt && (
                          <span className="text-[var(--qiandu-warn-text)]">
                            豁免 {exempt}
                          </span>
                        )}
                      </span>
                    )}
                  </summary>
                  <div className="flex items-center text-xs text-[var(--qiandu-muted)]">
                    {members.length} 个知识点
                    {mergeSource ? (
                      <button
                        type="button"
                        className="graph-link ml-auto min-h-11"
                        disabled={blocked(cluster)}
                        onClick={() => onSelect(cluster.id)}
                      >
                        合并到此论点
                      </button>
                    ) : (
                      !cluster.isOrphaned && (
                        <GraphCorrectionMenu
                          node={cluster}
                          mode={graph.mode}
                          disabled={busy}
                          onMerge={() => onMerge(cluster)}
                          onCorrect={onCorrect}
                        />
                      )
                    )}
                  </div>
                  {items(members)}
                </details>
              );
            })}
            {isolated.length > 0 && (
              <details>
                <summary className="min-h-11 py-3">孤立知识点</summary>
                {items(isolated)}
              </details>
            )}
          </details>
        );
      })}
      {rootIsolated.length > 0 && (
        <details>
          <summary className="min-h-11 py-3">未分章知识点</summary>
          {items(rootIsolated)}
        </details>
      )}
    </div>
  );
}
