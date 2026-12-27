import { useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookmarkCheck,
  Loader2,
} from 'lucide-react';
import {
  TAKEAWAY_KINDS,
  type BookChapterSummary,
  type BookTakeawayItem,
  type BookTakeawaysResponse,
  type TakeawayKind,
} from '@qiandu/shared';
import {
  TAKEAWAY_BADGE_CLASSES,
  TAKEAWAY_KIND_LABELS,
  formatTakeawayDate,
  resolveTakeawayJumpUrl,
  useBookTakeaways,
  type TakeawayLoadStatus,
} from './book-takeaways-state.ts';

type FilterKind = 'all' | TakeawayKind;

export { resolveTakeawayJumpUrl };

export function BookTakeawaysSection({
  bookId,
  chapters,
  isOffline,
  onPrepareChapter,
}: {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly isOffline: boolean;
  readonly onPrepareChapter?: (physicalPage: number) => void;
}) {
  const { offlineNow, status, data, error } = useBookTakeaways(
    bookId,
    isOffline,
  );
  const [activeKind, setActiveKind] = useState<FilterKind>('all');
  return (
    <BookTakeawaysView
      bookId={bookId}
      chapters={chapters}
      isOffline={offlineNow}
      status={status}
      data={data}
      error={error}
      activeKind={activeKind}
      onSelectKind={setActiveKind}
      onPrepareChapter={onPrepareChapter}
    />
  );
}

export function BookTakeawaysView({
  bookId,
  chapters,
  isOffline,
  status,
  data,
  error,
  activeKind,
  onSelectKind,
  onPrepareChapter,
}: {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly isOffline: boolean;
  readonly status: TakeawayLoadStatus;
  readonly data: BookTakeawaysResponse | null;
  readonly error: string | null;
  readonly activeKind: FilterKind;
  readonly onSelectKind: (kind: FilterKind) => void;
  readonly onPrepareChapter?: (physicalPage: number) => void;
}) {
  const chapterPages = new Map(
    chapters.map((ch) => [ch.id, ch.startPhysicalPage]),
  );
  const totalCount = data?.items.length ?? 0;
  const visibleKinds = TAKEAWAY_KINDS.filter(
    (kind) => activeKind === 'all' || activeKind === kind,
  );
  const chipClass = (active: boolean) =>
    active
      ? 'rounded-full bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)]'
      : 'rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 text-[11px] text-[var(--qiandu-muted)] transition hover:text-[var(--qiandu-ink)]';

  return (
    <section
      data-book-takeaways-section={bookId}
      className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <BookmarkCheck
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-medium text-[var(--qiandu-ink)]">
            我的本书收获清单
          </h2>
          {status === 'ready' && totalCount > 0 && (
            <span className="rounded-full bg-[var(--qiandu-wash)] px-2 py-0.5 font-mono text-[11px] text-[var(--qiandu-accent)] tabular-nums">
              {totalCount}
            </span>
          )}
        </div>
        {status === 'ready' && data && totalCount > 0 && (
          <div
            role="tablist"
            aria-label="按收获类型筛选"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeKind === 'all'}
              onClick={() => onSelectKind('all')}
              className={chipClass(activeKind === 'all')}
            >
              全部 {totalCount}
            </button>
            {TAKEAWAY_KINDS.filter((kind) => data.countsByKind[kind] > 0).map(
              (kind) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={activeKind === kind}
                  onClick={() => onSelectKind(kind)}
                  className={chipClass(activeKind === kind)}
                >
                  {TAKEAWAY_KIND_LABELS[kind]} {data.countsByKind[kind]}
                </button>
              ),
            )}
          </div>
        )}
      </div>

      {isOffline || status === 'offline' ? (
        <p className="text-[var(--qiandu-muted)]">连接服务后可查看收获清单</p>
      ) : status === 'loading' ? (
        <div className="flex items-center gap-2 py-2 text-[var(--qiandu-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>正在加载收获清单…</span>
        </div>
      ) : status === 'error' ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{error ?? '无法加载收获清单，请稍后重试。'}</span>
        </div>
      ) : !data || totalCount === 0 ? (
        <p className="py-1 text-[var(--qiandu-muted)]">
          完成章节读后回顾或记录体悟卡后，你的个人收获会汇聚在这里
        </p>
      ) : (
        <div className="space-y-4">
          {visibleKinds.map((kind) => {
            const items = data.items.filter((item) => item.kind === kind);
            if (items.length === 0) return null;
            return (
              <div key={kind} data-takeaway-group={kind} className="space-y-2">
                <h3 className="font-medium text-[var(--qiandu-muted)]">
                  {TAKEAWAY_KIND_LABELS[kind]} · {items.length}
                </h3>
                <ul className="space-y-2">
                  {items.map((item) => (
                    <TakeawayCard
                      key={item.id}
                      bookId={bookId}
                      item={item}
                      chapterPages={chapterPages}
                      onPrepareChapter={onPrepareChapter}
                    />
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function TakeawayCard({
  bookId,
  item,
  chapterPages,
  onPrepareChapter,
}: {
  readonly bookId: string;
  readonly item: BookTakeawayItem;
  readonly chapterPages: ReadonlyMap<string, number>;
  readonly onPrepareChapter?: (physicalPage: number) => void;
}) {
  const jumpUrl = resolveTakeawayJumpUrl(bookId, item.source, chapterPages);
  const jumpPage =
    item.source.anchorPage ??
    (item.source.chapterId
      ? (chapterPages.get(item.source.chapterId) ?? null)
      : null);
  return (
    <li className="space-y-1.5 rounded-lg border border-[var(--qiandu-border)]/80 bg-[var(--qiandu-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded px-1.5 py-0.5 font-medium ${TAKEAWAY_BADGE_CLASSES[item.kind]}`}
          >
            {TAKEAWAY_KIND_LABELS[item.kind]}
          </span>
          {item.chapterTitle && (
            <span className="text-[var(--qiandu-muted)]">
              {item.chapterTitle}
            </span>
          )}
        </div>
        <span className="font-mono text-[var(--qiandu-muted)] tabular-nums">
          {formatTakeawayDate(item.createdAt)}
        </span>
      </div>
      <p className="whitespace-pre-wrap leading-relaxed text-[var(--qiandu-ink)]">
        {item.body}
      </p>
      {jumpUrl && (
        <a
          href={jumpUrl}
          onClick={() => {
            if (jumpPage !== null && jumpPage > 0) onPrepareChapter?.(jumpPage);
          }}
          className="inline-flex items-center gap-1 text-[11px] text-[var(--qiandu-accent)] hover:underline"
        >
          <span>
            {item.source.anchorPage !== null
              ? `回跳第 ${item.source.anchorPage} 页`
              : '回跳所属章节'}
          </span>
          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
        </a>
      )}
    </li>
  );
}
