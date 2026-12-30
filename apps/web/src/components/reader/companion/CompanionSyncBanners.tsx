import type { CompanionCursor } from '@qiandu/shared';

interface CompanionSyncBannersProps {
  readonly viewportChapter: {
    readonly id: string;
    readonly title: string;
    readonly chapterIndex: number;
  } | null;
  readonly cursor: CompanionCursor | null;
  readonly currentPhysicalPage: number;
  readonly busy: boolean;
  readonly onSwitchChapterHere: () => void;
  readonly onNewThreadHere: () => void;
  readonly onJumpToCurrentPage?: () => void;
  readonly onJumpToPausedPage?: (page: number) => void;
}

export function CompanionSyncBanners({
  viewportChapter,
  cursor,
  currentPhysicalPage,
  busy,
  onSwitchChapterHere,
  onNewThreadHere,
  onJumpToCurrentPage,
  onJumpToPausedPage,
}: CompanionSyncBannersProps) {
  const chapterMismatch =
    !!viewportChapter &&
    !!cursor &&
    !!cursor.chapterId &&
    cursor.chapterId !== viewportChapter.id;
  const pausedPage = cursor?.physicalPage ?? null;
  const pausedElsewhere =
    !!cursor &&
    pausedPage !== null &&
    (cursor.chapterId !== (viewportChapter?.id ?? null) ||
      pausedPage !== currentPhysicalPage);
  if (!chapterMismatch && !pausedElsewhere) return null;
  return (
    <div className="space-y-2">
      {chapterMismatch && viewportChapter && (
        <div
          role="status"
          aria-live="polite"
          data-companion-sync-banner="true"
          className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--qiandu-tint)] p-2.5 text-xs"
        >
          <span className="min-w-0 flex-1">
            你正在看《{viewportChapter.title}》
          </span>
          <button
            type="button"
            data-companion-switch-here="true"
            disabled={busy}
            className="rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-surface)] disabled:opacity-40"
            onClick={onSwitchChapterHere}
          >
            把当前对话切到这里
          </button>
          <button
            type="button"
            data-companion-new-here="true"
            disabled={busy}
            className="px-1 py-1.5 text-[var(--qiandu-accent)] underline disabled:opacity-40"
            onClick={onNewThreadHere}
          >
            新开对话读第 {viewportChapter.chapterIndex + 1} 章
          </button>
          {onJumpToCurrentPage && (
            <button
              type="button"
              data-companion-jump-current-page-banner="true"
              disabled={busy}
              className="rounded-full border border-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-accent)] disabled:opacity-40"
              onClick={onJumpToCurrentPage}
            >
              从当前页开始伴读（第 {currentPhysicalPage} 页）
            </button>
          )}
        </div>
      )}
      {pausedElsewhere && cursor && pausedPage !== null && (
        <div
          role="status"
          aria-live="polite"
          data-companion-paused-banner="true"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs"
        >
          <span className="min-w-0 flex-1">
            此对话停在《{cursor.chapterTitle ?? '当前章'}》第 {pausedPage} 页
          </span>
          {onJumpToPausedPage && (
            <button
              type="button"
              data-companion-jump-paused="true"
              disabled={busy}
              className="rounded-full border border-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-accent)] disabled:opacity-40"
              onClick={() => onJumpToPausedPage(pausedPage)}
            >
              跳转过去 ↗
            </button>
          )}
          {!chapterMismatch && onJumpToCurrentPage && (
            <button
              type="button"
              data-companion-jump-current-page-banner="true"
              disabled={busy}
              className="rounded-full border border-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-accent)] disabled:opacity-40"
              onClick={onJumpToCurrentPage}
            >
              从当前页开始伴读（第 {currentPhysicalPage} 页）
            </button>
          )}
        </div>
      )}
    </div>
  );
}
