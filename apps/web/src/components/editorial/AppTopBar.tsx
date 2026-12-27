import { MobileBottomTabBar } from '../navigation/MobileBottomTabBar.tsx';
import type { ReviewQueueSummaryResponse } from '@qiandu/shared';
import { buildReviewHashUrl } from '../../lib/hash-route.ts';
import { reviewClient } from '../../lib/review-client.ts';
import { DialogueButton } from '../dialogue/DialogueDrawerProvider.tsx';
import { LibraryBig, Search, Settings, Upload, WifiOff, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ThemeCycleButton } from '../ThemeCycleButton.tsx';
import { DevicePairingTrigger } from '../settings/DevicePairingModal.tsx';
import { QianduBrandMark } from './EditorialArtwork.tsx';

interface AppTopBarProps {
  readonly mobile?: boolean;
  readonly route: string;
  readonly isOffline: boolean;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly showSearch: boolean;
  readonly reviewSummary?: Pick<
    ReviewQueueSummaryResponse,
    'dueCount' | 'newCount' | 'groupCount'
  > | null;
  readonly showReview: boolean;
}

export function AppTopBar({
  mobile,
  route,
  isOffline,
  searchQuery,
  onSearchQueryChange,
  showSearch,
  showReview,
  reviewSummary,
}: AppTopBarProps) {
  const [draftQuery, setDraftQuery] = useState(searchQuery);
  const [queue, setQueue] = useState<ReviewQueueSummaryResponse | null>(null);
  useEffect(() => {
    if (!showReview || isOffline || route === '/review') return;
    const controller = new AbortController();
    void reviewClient
      .summary(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setQueue(value);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [showReview, isOffline, route]);
  const counts = reviewSummary ?? queue;
  const composingRef = useRef(false);

  useEffect(() => {
    if (!composingRef.current) {
      setDraftQuery(searchQuery);
    }
  }, [searchQuery]);

  const isBookshelf = route === '/';
  const isImport = route === '/import';
  const isSettings =
    route === '/settings/models' || route === '/settings/access';

  const navLinkClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-1 md:px-2.5 py-1.5 font-sans text-[13px] font-medium whitespace-nowrap transition ${
      active
        ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
        : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
    }`;

  const header = (
    <header className="sticky top-0 z-20 border-b border-[var(--qiandu-border)] bg-[var(--qiandu-paper)]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-[68px] w-full max-w-[1140px] items-center gap-2 px-3 md:gap-4 md:px-6">
        <a
          href="#/"
          aria-label="潜读书架首页"
          className="shrink-0 rounded-lg py-1 transition hover:opacity-90"
        >
          <QianduBrandMark />
        </a>

        <nav
          aria-label="主导航"
          className="flex shrink-0 items-center gap-1 border-l border-[var(--qiandu-border)] pl-2 md:gap-1.5 md:pl-4"
        >
          <a
            href="#/"
            aria-current={isBookshelf ? 'page' : undefined}
            className={navLinkClass(isBookshelf)}
          >
            <LibraryBig className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>书架</span>
          </a>
          <a
            href="#/notes"
            aria-current={
              route === '/notes' || route.endsWith('/notes')
                ? 'page'
                : undefined
            }
            className={navLinkClass(
              route === '/notes' || route.endsWith('/notes'),
            )}
          >
            <span>笔记</span>
          </a>
          {showReview && (
            <a
              href={buildReviewHashUrl()}
              aria-current={route === '/review' ? 'page' : undefined}
              className={navLinkClass(route === '/review') + ' flex-col !gap-0'}
            >
              <span>复习</span>
              {counts && (
                <small className="text-[11px]">
                  {counts.dueCount} 到期 · {counts.newCount} 新 ·{' '}
                  {counts.groupCount} 组
                </small>
              )}
            </a>
          )}
          <a
            href="#/import"
            aria-label="导入 PDF"
            aria-current={isImport ? 'page' : undefined}
            className={navLinkClass(isImport)}
          >
            <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>导入 PDF</span>
          </a>
          <a
            href="#/settings/models"
            aria-current={isSettings ? 'page' : undefined}
            className={navLinkClass(isSettings)}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>设置</span>
          </a>
        </nav>

        <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-2.5">
          {isOffline && (
            <span
              role="status"
              className="hidden shrink-0 items-center gap-1.5 rounded-full border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-1 font-sans text-[11px] font-medium whitespace-nowrap text-[var(--qiandu-warn-text)] sm:inline-flex"
            >
              <WifiOff className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>离线只读</span>
              <span className="hidden md:inline">缓存</span>
            </span>
          )}

          {showSearch && (
            <label className="relative flex min-w-0 items-center rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-sans text-[13px] text-[var(--qiandu-muted)] transition focus-within:border-[var(--qiandu-accent)]">
              <Search
                className="mr-2 h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
              />
              <input
                type="search"
                value={draftQuery}
                placeholder="搜索书名"
                aria-label="搜索书架中的书籍"
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(event) => {
                  composingRef.current = false;
                  const next = event.currentTarget.value;
                  setDraftQuery(next);
                  onSearchQueryChange(next);
                }}
                onChange={(event) => {
                  const next = event.target.value;
                  setDraftQuery(next);
                  if (!composingRef.current) {
                    onSearchQueryChange(next);
                  }
                }}
                className="min-w-0 w-24 bg-transparent text-[var(--qiandu-ink)] placeholder:text-[var(--qiandu-muted)] focus:outline-none md:w-48"
              />
              {draftQuery.length > 0 && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    composingRef.current = false;
                    setDraftQuery('');
                    onSearchQueryChange('');
                  }}
                  className="ml-1 rounded-full p-0.5 text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </label>
          )}

          {isBookshelf && !isOffline && (
            <DevicePairingTrigger
              label="扫码连接"
              className="hidden shrink-0 items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1.5 font-sans text-xs font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)] sm:inline-flex"
            />
          )}
          <DialogueButton offline={isOffline} />
          <ThemeCycleButton
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-transparent text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]"
            iconClassName="h-[18px] w-[18px]"
          />
        </div>
      </div>
    </header>
  );
  return (
    <>
      {mobile && (
        <MobileBottomTabBar
          reviewAvailable={showReview}
          route={route}
          counts={showReview ? counts : null}
        />
      )}
      {header}
    </>
  );
}
