import { ChevronLeft, ChevronRight, RefreshCw, WifiOff } from 'lucide-react';
import type {
  CachedPageRecord,
  OfflinePageLookupResult,
} from '../../lib/offline-cache.ts';

interface OfflineTextPageViewProps {
  readonly bookTitle: string;
  readonly physicalPage: number;
  readonly totalPages: number;
  readonly zoom: number;
  readonly lookup: OfflinePageLookupResult;
  readonly visitedPages: readonly CachedPageRecord[];
  readonly onSelectPage: (physicalPage: number) => void;
  readonly onRetryOnline: () => void;
}

export function OfflineTextPageView({
  bookTitle,
  physicalPage,
  totalPages,
  zoom,
  lookup,
  visitedPages,
  onSelectPage,
  onRetryOnline,
}: OfflineTextPageViewProps) {
  const fontScale = Math.max(0.75, Math.min(1.6, zoom / 100));

  return (
    <div className="mx-auto w-full max-w-[820px] px-4 pt-20 pb-36 sm:px-8">
      {/* Calm offline read-only banner */}
      <div
        role="status"
        className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-warn-text)]"
      >
        <div className="flex items-center gap-2">
          <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            <strong>离线只读缓存</strong> ·
            文本优先只读视图（所有写操作在离线状态下停用）。
          </span>
        </div>
        <button
          type="button"
          onClick={onRetryOnline}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          重新连线
        </button>
      </div>

      {lookup.status === 'hit' ? (
        <div className="flex items-stretch justify-center">
          <article
            data-offline-page-hit="true"
            className="w-full max-w-[740px] rounded-[4px] border border-[var(--qiandu-border)] bg-[var(--qiandu-page)] px-6 py-9 text-[var(--qiandu-print)] shadow-md sm:px-14 sm:py-12"
          >
            <div className="flex items-center justify-between border-b border-[var(--qiandu-border)]/70 pb-2.5 font-serif text-xs text-[var(--qiandu-muted)]">
              <span className="truncate">{bookTitle}</span>
              <span className="shrink-0 tabular-nums">
                p. {lookup.page.printedPage}
              </span>
            </div>

            <div
              className="mt-7 space-y-4 text-justify font-serif leading-[1.95]"
              style={{ fontSize: `${Math.round(17 * fontScale)}px` }}
            >
              {lookup.page.paragraphs.length > 0 ? (
                lookup.page.paragraphs.map((paragraph) => (
                  <p key={paragraph.index} className="indent-[2em]">
                    {paragraph.text}
                  </p>
                ))
              ) : lookup.page.canonicalText.trim().length > 0 ? (
                lookup.page.canonicalText
                  .split(/\n{2,}/)
                  .filter((block) => block.trim().length > 0)
                  .map((block, index) => (
                    <p key={index} className="indent-[2em]">
                      {block.trim()}
                    </p>
                  ))
              ) : (
                <p className="font-sans text-sm text-[var(--qiandu-muted)]">
                  本页未提取到原生文本内容（扫描页需联网查看原版 PDF 图像或 OCR
                  层）。
                </p>
              )}
            </div>

            <footer className="mt-10 text-center font-serif text-xs tracking-wider text-[var(--qiandu-muted)] tabular-nums">
              — {lookup.page.printedPage} —
            </footer>
          </article>

          <aside
            aria-label="离线页边双轨道"
            className="pointer-events-none ml-2 hidden shrink-0 items-stretch gap-2 sm:flex"
          >
            <div
              data-margin-track="inner"
              className="w-5 border-r border-dashed border-[var(--qiandu-border)]/40"
            />
            <div data-margin-track="outer" className="w-3" />
          </aside>
        </div>
      ) : (
        <section
          role="status"
          data-offline-needs-online="true"
          className="rounded-2xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-6 py-12 text-center font-sans"
        >
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]">
            <WifiOff className="h-5 w-5" aria-hidden="true" />
          </div>
          <h2 className="font-serif text-xl font-bold text-[var(--qiandu-ink)]">
            需要联网
          </h2>
          <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-[var(--qiandu-muted)]">
            第 {physicalPage}{' '}
            页尚未在联网时访问过，因此未写入本地离线只读缓存。请恢复网络连接后加载完整
            PDF 页面，或切换回已缓存的页面继续阅读。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5 text-xs">
            <button
              type="button"
              onClick={onRetryOnline}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              重新尝试联网
            </button>
            {visitedPages.length > 0 && (
              <button
                type="button"
                onClick={() => onSelectPage(visitedPages[0]!.physicalPage)}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
              >
                前往已缓存第 {visitedPages[0]!.printedPage} 页
              </button>
            )}
          </div>
        </section>
      )}

      {/* Cached pages quick navigation */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-3 font-sans text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={physicalPage <= 1}
            onClick={() => onSelectPage(Math.max(1, physicalPage - 1))}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-medium text-[var(--qiandu-ink)] disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            上一页
          </button>
          <button
            type="button"
            disabled={totalPages > 0 && physicalPage >= totalPages}
            onClick={() =>
              onSelectPage(
                totalPages > 0
                  ? Math.min(totalPages, physicalPage + 1)
                  : physicalPage + 1,
              )
            }
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-medium text-[var(--qiandu-ink)] disabled:opacity-40"
          >
            下一页
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--qiandu-muted)]">
          <span>已缓存页（{visitedPages.length}）：</span>
          {visitedPages.slice(0, 12).map((page) => (
            <button
              key={`${page.layerType}-${page.physicalPage}`}
              type="button"
              onClick={() => onSelectPage(page.physicalPage)}
              className={`rounded-md px-2 py-0.5 tabular-nums transition ${
                page.physicalPage === physicalPage
                  ? 'bg-[var(--qiandu-accent)] font-semibold text-[var(--qiandu-contrast)]'
                  : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)]'
              }`}
            >
              p.{page.printedPage}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
