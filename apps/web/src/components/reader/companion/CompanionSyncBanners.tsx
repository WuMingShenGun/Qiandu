import type { CompanionActiveBeatSpan, CompanionCursor } from '@qiandu/shared';

interface CompanionSyncBannersProps {
  readonly viewportChapter: {
    readonly id: string;
    readonly title: string;
    readonly chapterIndex: number;
  } | null;
  readonly cursor: CompanionCursor | null;
  readonly activeBeatSpan?: CompanionActiveBeatSpan | null;
  readonly currentPhysicalPage: number;
  readonly busy: boolean;
  readonly readOnly?: boolean;
  readonly onSwitchChapterHere: () => void;
  readonly onNewThreadHere: () => void;
  readonly onJumpToCurrentPage?: () => void;
  readonly onJumpToPausedPage?: (page: number) => void;
  readonly needsLessonUpgrade?: boolean;
  readonly prepAvailable?: boolean;
  readonly lessonUpgrading?: boolean;
  readonly lessonUpgradeError?: string;
  readonly onUpgradeLesson?: () => void;
  readonly onDismissLessonUpgrade?: () => void;
}

export function CompanionSyncBanners({
  viewportChapter,
  cursor,
  activeBeatSpan = null,
  currentPhysicalPage,
  busy,
  readOnly = false,
  onSwitchChapterHere,
  onNewThreadHere,
  onJumpToCurrentPage,
  onJumpToPausedPage,
  needsLessonUpgrade = false,
  prepAvailable = false,
  lessonUpgrading = false,
  lessonUpgradeError = '',
  onUpgradeLesson,
  onDismissLessonUpgrade,
}: CompanionSyncBannersProps) {
  const chapterMismatch =
    !!viewportChapter &&
    !!cursor &&
    !!cursor.chapterId &&
    cursor.chapterId !== viewportChapter.id;
  const pausedPage = cursor?.physicalPage ?? null;
  const sameChapter =
    !!cursor && cursor.chapterId === (viewportChapter?.id ?? null);
  const activeBeatPhase =
    cursor?.phase === 'beat_predict' ||
    cursor?.phase === 'beat_reading' ||
    cursor?.phase === 'beat_debrief';
  const withinActiveBeat =
    sameChapter &&
    activeBeatPhase &&
    !!activeBeatSpan &&
    currentPhysicalPage >= activeBeatSpan.startPhysicalPage &&
    currentPhysicalPage <= activeBeatSpan.endPhysicalPage;
  const pausedElsewhere =
    !!cursor &&
    pausedPage !== null &&
    (cursor.chapterId !== (viewportChapter?.id ?? null) ||
      pausedPage !== currentPhysicalPage) &&
    !withinActiveBeat;
  const writeDisabled = busy || readOnly;
  const showLessonUpgrade =
    !readOnly &&
    needsLessonUpgrade &&
    prepAvailable &&
    onUpgradeLesson !== undefined;
  if (!chapterMismatch && !pausedElsewhere && !showLessonUpgrade) return null;
  return (
    <div className="space-y-2">
      {showLessonUpgrade && (
        <div
          role="status"
          aria-live="polite"
          data-companion-lesson-upgrade-banner="true"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs"
        >
          <span className="min-w-0 flex-1 leading-relaxed">
            {lessonUpgrading
              ? '正在升级伴读教案…'
              : '本书使用旧版备课，升级伴读教案可获得更贴合原文的困境启发，不会影响已有笔记与复习记录。'}
          </span>
          {lessonUpgradeError && (
            <span
              role="alert"
              data-companion-lesson-upgrade-error="true"
              className="text-[var(--qiandu-danger-text)]"
            >
              {lessonUpgradeError}
            </span>
          )}
          <button
            type="button"
            data-companion-lesson-upgrade="true"
            disabled={busy || lessonUpgrading}
            className="rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-surface)] disabled:opacity-40"
            onClick={onUpgradeLesson}
          >
            {lessonUpgrading ? '升级中…' : '一键升级教案'}
          </button>
          {onDismissLessonUpgrade && (
            <button
              type="button"
              data-companion-lesson-dismiss="true"
              aria-label="关闭升级提示"
              disabled={lessonUpgrading}
              className="px-1 py-1.5 text-[var(--qiandu-muted)] underline disabled:opacity-40"
              onClick={onDismissLessonUpgrade}
            >
              关闭
            </button>
          )}
        </div>
      )}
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
            disabled={writeDisabled}
            className="rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-[var(--qiandu-surface)] disabled:opacity-40"
            onClick={onSwitchChapterHere}
          >
            把当前对话切到这里
          </button>
          <button
            type="button"
            data-companion-new-here="true"
            disabled={writeDisabled}
            className="px-1 py-1.5 text-[var(--qiandu-accent)] underline disabled:opacity-40"
            onClick={onNewThreadHere}
          >
            新开对话读第 {viewportChapter.chapterIndex + 1} 章
          </button>
          {onJumpToCurrentPage && (
            <button
              type="button"
              data-companion-jump-current-page-banner="true"
              disabled={writeDisabled}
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
              disabled={writeDisabled}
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
