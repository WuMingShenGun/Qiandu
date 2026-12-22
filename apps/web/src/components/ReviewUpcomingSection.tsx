import type {
  ReviewUpcomingItem,
  ReviewUpcomingResponse,
} from '@qiandu/shared';
import { MasteryBadge } from './shared/MasteryBadge.tsx';
import {
  groupUpcomingItems,
  reviewUpcomingStatusLabels,
} from './review-ui-state.ts';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatLocalCalendarDate(value: string, tzOffset?: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value.slice(0, 10);
  }
  if (tzOffset !== undefined && Number.isFinite(tzOffset)) {
    const local = new Date(date.getTime() + tzOffset * 60_000);
    return `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function UpcomingRow({
  item,
  tzOffset,
}: {
  readonly item: ReviewUpcomingItem;
  readonly tzOffset?: number;
}) {
  return (
    <li
      data-upcoming-object-id={item.objectId}
      data-upcoming-status={item.status}
      className="space-y-1.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
    >
      <p className="text-sm font-medium">{item.statement}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--qiandu-muted)]">
        <MasteryBadge
          score={item.needsRelearn ? null : item.masteryScore}
          color={item.needsRelearn ? 'red' : item.masteryColor}
          label={item.needsRelearn ? '待重学' : undefined}
        />
        <span className="rounded-full bg-[var(--qiandu-wash)] px-2 py-0.5 font-medium text-[var(--qiandu-ink)]">
          {reviewUpcomingStatusLabels[item.status]}
        </span>
        <span>预计复习 {formatLocalCalendarDate(item.dueAt, tzOffset)}</span>
      </div>
      <p className="text-xs text-[var(--qiandu-muted)]">
        《{item.bookTitle}》 · {item.chapterTitle}
      </p>
    </li>
  );
}

export function ReviewUpcomingSection({
  upcoming,
  tzOffset,
}: {
  upcoming: ReviewUpcomingResponse | null;
  tzOffset?: number;
}) {
  if (!upcoming) return null;
  const groups = groupUpcomingItems(upcoming.items);
  return (
    <section
      aria-label="近期复习计划"
      className="space-y-4 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6"
    >
      <h2 className="text-lg font-semibold">近期复习计划</h2>
      {groups.length === 0 ? (
        <p role="status" className="text-sm text-[var(--qiandu-muted)]">
          暂无近期复习计划
        </p>
      ) : (
        groups.map((group) => (
          <section
            key={group.bucket}
            aria-label={group.label}
            data-upcoming-bucket={group.bucket}
            className="space-y-2"
          >
            <h3 className="text-sm font-semibold">
              {group.label}{' '}
              <span className="font-normal text-[var(--qiandu-muted)]">
                · {group.items.length}
              </span>
            </h3>
            <ul className="space-y-2">
              {group.items.map((item) => (
                <UpcomingRow
                  key={item.objectId}
                  item={item}
                  tzOffset={tzOffset}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}
