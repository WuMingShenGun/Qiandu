import { useState } from 'react';
import type {
  CompanionConfirmCardPayload,
  CompanionPendingConfirmDraft,
  PointAdjustmentAction,
  QuoteAnchor,
} from '@qiandu/shared';
import {
  effectiveAdjustmentAction,
  ratingLabels,
  verdictCounts,
  verdictLabel,
  verdictSummaryText,
} from './companion-ui-state.ts';

const choices: ReadonlyArray<[PointAdjustmentAction, string]> = [
  ['accept', '接受'],
  ['downgrade_one', '下调一档'],
  ['disable', '这个不用记'],
];

interface CompanionConfirmCardProps {
  readonly payload: CompanionConfirmCardPayload;
  readonly draft: CompanionPendingConfirmDraft | null;
  readonly busy: boolean;
  readonly onConfirm: (options: {
    readonly adjustments: Record<string, PointAdjustmentAction>;
    readonly downgradeAll: boolean;
    readonly updateConfirmed?: boolean;
  }) => void;
  readonly onJump: (anchor: QuoteAnchor) => void;
}

function formatDue(dueAt: string | null): string | null {
  if (!dueAt) return null;
  const parsed = new Date(dueAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return `下次回顾 ${parsed.toLocaleDateString('zh-CN')}`;
}

export function CompanionConfirmCard({
  payload,
  draft,
  busy,
  onConfirm,
  onJump,
}: CompanionConfirmCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [adjustments, setAdjustments] = useState<
    Record<string, PointAdjustmentAction>
  >({});
  const [downgradeAll, setDowngradeAll] = useState(false);

  if (payload.confirmed) {
    const details = payload.confirmed.details;
    const counts = verdictCounts(details.map((detail) => detail.verdict));
    const written = payload.confirmed.results.filter(
      (result) => result.stateWrite,
    ).length;
    return (
      <section
        data-companion-confirm-card="confirmed"
        data-companion-confirm-confirmed="true"
        aria-label="已确认的判定"
        className="rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)]/60 px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--qiandu-ok-text)]">
            已确认并收录
          </span>
          <span
            data-companion-confirm-summary="true"
            className="text-[var(--qiandu-muted)]"
          >
            {verdictSummaryText(counts)}
          </span>
          <span
            data-companion-confirm-collected="true"
            className="ml-auto rounded-full bg-[var(--qiandu-surface)] px-2 py-0.5 text-[var(--qiandu-muted)]"
          >
            {written > 0 ? `已收录 ${written} 条回顾` : '本次不计入回顾'}
          </span>
        </div>
      </section>
    );
  }

  if (payload.superseded) {
    return (
      <section
        data-companion-confirm-card="superseded"
        className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] px-3 py-2 text-xs text-[var(--qiandu-muted)]"
      >
        这次判定已由新的作答取代。
      </section>
    );
  }

  if (!draft || draft.eventId !== payload.eventId) {
    return (
      <section
        data-companion-confirm-card="loading"
        className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-xs text-[var(--qiandu-muted)]"
      >
        正在整理判定…
      </section>
    );
  }

  const points = draft.points;
  const counts = verdictCounts(points.map((point) => point.verdict));
  const adjustedCount = points.filter(
    (point) =>
      effectiveAdjustmentAction(adjustments, downgradeAll, point.objectId) !==
      'accept',
  ).length;
  const priorConfirmed = draft.hasPriorConfirmed;
  const blockedReason = draft.updateBlockedReason;

  return (
    <section
      data-companion-confirm-card="pending"
      data-companion-confirm-expanded={expanded ? 'true' : 'false'}
      data-companion-confirm-has-prior={priorConfirmed ? 'true' : 'false'}
      aria-label="待确认判定"
      className="overflow-hidden rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-xs shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span
          data-companion-confirm-summary="true"
          className="min-w-0 flex-1 font-medium"
        >
          {verdictSummaryText(counts)}
        </span>
        {adjustedCount > 0 && (
          <span
            data-companion-confirm-adjusted="true"
            className="text-[var(--qiandu-muted)]"
          >
            已调整 {adjustedCount} 点
          </span>
        )}
        <button
          type="button"
          data-companion-confirm-primary="true"
          disabled={busy || !!blockedReason}
          className="rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-contrast)] disabled:opacity-40"
          onClick={() =>
            onConfirm({
              adjustments: { ...adjustments },
              downgradeAll,
              ...(priorConfirmed ? { updateConfirmed: true } : {}),
            })
          }
        >
          {priorConfirmed ? '确认更新原判定' : '确认并进入下一幕'}
        </button>
        <button
          type="button"
          data-companion-confirm-toggle="true"
          aria-expanded={expanded}
          disabled={busy}
          className="rounded-full border border-[var(--qiandu-border)] px-2.5 py-1.5 text-[var(--qiandu-accent)] disabled:opacity-40"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起微调' : '微调'}
        </button>
      </div>
      {priorConfirmed && (
        <p
          data-companion-confirm-prior="true"
          className="border-t border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] px-3 py-1.5 leading-relaxed text-[var(--qiandu-muted)]"
        >
          这个论点之前已经确认过一次。确认后会按最初的基线重新计算，不会重复叠加复习次数。
        </p>
      )}
      {blockedReason && (
        <p
          data-companion-confirm-blocked="true"
          role="status"
          className="border-t border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-3 py-1.5 leading-relaxed text-[var(--qiandu-warn-text)]"
        >
          {blockedReason}
        </p>
      )}
      {expanded && (
        <div className="space-y-3 border-t border-[var(--qiandu-border)] px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-companion-confirm-downgrade-all="true"
              disabled={busy}
              aria-pressed={downgradeAll}
              className="rounded-full border border-[var(--qiandu-border)] px-2.5 py-1 text-[var(--qiandu-accent)] disabled:opacity-40"
              onClick={() => {
                setAdjustments({});
                setDowngradeAll(true);
              }}
            >
              全部下调一档
            </button>
            {adjustedCount > 0 && (
              <button
                type="button"
                disabled={busy}
                className="text-[var(--qiandu-muted)] underline disabled:opacity-40"
                onClick={() => {
                  setAdjustments({});
                  setDowngradeAll(false);
                }}
              >
                恢复默认
              </button>
            )}
          </div>
          <ol className="space-y-3">
            {points.map((point, index) => {
              const action = effectiveAdjustmentAction(
                adjustments,
                downgradeAll,
                point.objectId,
              );
              const preview = point.previews[action];
              const dueText = formatDue(preview.dueAt);
              return (
                <li
                  key={point.objectId}
                  data-companion-confirm-point={point.objectId}
                  className="space-y-1.5 border-t border-[var(--qiandu-border)] pt-2.5 first:border-t-0 first:pt-0"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{point.statement}</span>
                    <span
                      data-companion-verdict={point.verdict}
                      className="rounded-full bg-[var(--qiandu-wash)] px-1.5 py-0.5 text-2xs text-[var(--qiandu-muted)]"
                    >
                      {verdictLabel(point.verdict)}
                    </span>
                  </div>
                  {point.feedback && (
                    <p className="leading-relaxed text-[var(--qiandu-muted)]">
                      {point.feedback}
                    </p>
                  )}
                  <div
                    data-companion-confirm-preview={point.objectId}
                    className="flex flex-wrap items-center gap-2 text-[var(--qiandu-muted)]"
                  >
                    {preview.stateWrite && preview.finalRating ? (
                      <span>
                        {ratingLabels[preview.finalRating]}
                        {dueText ? ` · ${dueText}` : ''}
                      </span>
                    ) : (
                      <span>不计入回顾</span>
                    )}
                    {point.evidenceAnchors[0] && (
                      <button
                        type="button"
                        data-companion-confirm-citation="true"
                        className="text-[var(--qiandu-accent)] underline"
                        onClick={() => onJump(point.evidenceAnchors[0]!)}
                      >
                        回看原文 P.{point.evidenceAnchors[0]!.physicalPage}
                      </button>
                    )}
                  </div>
                  <div
                    role="group"
                    aria-label={`第 ${index + 1} 点调整`}
                    className="flex rounded-lg bg-[var(--qiandu-wash)] p-1"
                  >
                    {choices.map(([value, label]) => (
                      <button
                        type="button"
                        key={value}
                        data-companion-adjust={value}
                        aria-pressed={value === action}
                        disabled={busy}
                        onClick={() =>
                          setAdjustments((current) => ({
                            ...current,
                            [point.objectId]: value,
                          }))
                        }
                        className="grow rounded-md px-1 py-1.5 aria-pressed:bg-[var(--qiandu-surface)] aria-pressed:text-[var(--qiandu-accent)] aria-pressed:shadow-sm"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
