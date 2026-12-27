import type { ChapterConsolidationSummary, QuoteAnchor } from '@qiandu/shared';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { MasteryBadge } from '../shared/MasteryBadge.tsx';
import { TermHint } from '../shared/TermHint.tsx';
import { VerdictBadge } from './VerdictBadge.tsx';
import { formatVerdicts } from './post-reading-ui-state.ts';

const badges = { hit: '全对', partial: '部分', missed: '错' };
const types = { claim: '主张', concept: '概念', relation: '关系' };
export function ChapterConsolidationCard({
  summary,
  onJump,
}: {
  summary: ChapterConsolidationSummary;
  onJump: (anchor: QuoteAnchor) => void;
}) {
  function evidence(anchors: readonly QuoteAnchor[]) {
    return anchors.map((anchor, index) => (
      <CitationBlock key={index} anchor={anchor} onJumpToAnchor={onJump} />
    ));
  }
  return (
    <section
      className="space-y-4 leading-relaxed [overflow-wrap:anywhere]"
      aria-label="本章沉淀"
    >
      <header className="space-y-2 rounded-xl bg-[var(--qiandu-wash)] p-3">
        <h3 className="flex items-center gap-1 font-serif text-lg font-semibold">
          本章沉淀
          <TermHint term="consolidation" />
        </h3>
        <p>{formatVerdicts(summary.verdictCounts)}</p>
        {summary.implementationIntention && (
          <p className="text-[var(--qiandu-accent)]">
            行动意图 · {summary.implementationIntention}
          </p>
        )}
      </header>
      <h4 className="font-semibold">论点 · {summary.clusters.length}</h4>
      {summary.clusters.map((cluster) => (
        <article key={cluster.clusterId} className="space-y-2">
          <p className="text-sm">{cluster.claim}</p>
          <p className="text-xs text-[var(--qiandu-muted)]">
            已判定 {cluster.evaluatedObjects} / {cluster.totalObjects}
            {cluster.stale && ' · 内容已变更'}
          </p>
          {evidence(cluster.anchors)}
        </article>
      ))}
      <h4 className="flex items-center gap-1 font-semibold">
        知识点 · {summary.objects.length}
        <span className="ml-2 inline-flex items-center gap-0.5 text-xs font-normal text-[var(--qiandu-muted)]">
          掌握度 <TermHint term="mastery" />
        </span>
        <span className="ml-1 inline-flex items-center gap-0.5 text-xs font-normal text-[var(--qiandu-muted)]">
          原文出处 <TermHint term="source" />
        </span>
      </h4>
      {summary.objects.map((object) => (
        <article
          key={object.objectId}
          className="space-y-2 border-t border-[var(--qiandu-border)] pt-3"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--qiandu-muted)]">
            {types[object.objectType]}
            <VerdictBadge
              verdict={object.status === 'disabled' ? null : object.lastVerdict}
              label={
                object.status === 'disabled'
                  ? '已停用'
                  : object.lastVerdict
                    ? badges[object.lastVerdict]
                    : '跳过/未评'
              }
            />
            {object.isOrphaned && <span>孤立 · 已移出本章</span>}
            {object.status !== 'disabled' && (
              <MasteryBadge
                score={object.masteryScore}
                color={object.masteryColor}
              />
            )}
            {object.dueAt && object.status !== 'disabled' && (
              <span>
                复习 {new Date(object.dueAt).toLocaleDateString('zh-CN')}
              </span>
            )}
          </div>
          <p className="text-sm">{object.statement}</p>
          {evidence(object.anchors)}
        </article>
      ))}
    </section>
  );
}
