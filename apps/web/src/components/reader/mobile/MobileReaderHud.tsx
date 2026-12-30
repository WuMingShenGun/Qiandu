import { DialogueButton } from '../../dialogue/DialogueDrawerProvider.tsx';
import { ArrowLeft, ChevronLeft, ChevronRight, List } from 'lucide-react';
import { useEffect, useState } from 'react';
import { buildBookHashUrl } from '../../../lib/hash-route.ts';
import { sidebarToggleText } from '../reader-sidebar-state.ts';
import { RenderModeToggle } from '../ReaderReflowPane.tsx';
import type { useReaderWorkbenchController } from '../useReaderWorkbenchController.ts';

export function MobileReaderHud({
  controller,
}: {
  controller: ReturnType<typeof useReaderWorkbenchController>;
}) {
  const {
    bookId,
    bookMeta,
    session,
    panels,
    currentPage,
    totalPages,
    viewport,
    offlineMode,
    readingMode,
    scrollContainerRef,
  } = controller;
  const [visible, setVisible] = useState(true);
  const sidebar = sidebarToggleText(readingMode, offlineMode);
  useEffect(() => {
    const root = scrollContainerRef.current;
    function toggle(event: MouseEvent) {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        target.closest(
          'a,button,input,textarea,select,[role=dialog],[data-reader-toolbar],[data-sentence-id],.textLayer span,[data-highlight-note-id]',
        ) ||
        window.getSelection()?.toString()
      )
        return;
      setVisible((shown) => !shown);
    }
    root?.addEventListener('click', toggle);
    return () => root?.removeEventListener('click', toggle);
  }, [scrollContainerRef]);
  if (!visible) return null;
  const canToggle = !offlineMode && bookMeta?.fileFormat === 'pdf';
  const recommend = canToggle && bookMeta.preferredRenderMode === 'auto';
  const bar =
    'pointer-events-auto absolute inset-x-0 flex items-center gap-1 bg-[var(--qiandu-paper)]/95 px-2 backdrop-blur-md';
  return (
    <header
      data-mobile-reader-hud="true"
      className="qiandu-zen-hud font-sans text-sm text-[var(--qiandu-ink)]"
      style={{ opacity: 1 }}
    >
      <div
        className={
          bar +
          ' top-0 border-b border-[var(--qiandu-border)] pt-[env(safe-area-inset-top)]'
        }
      >
        <a
          aria-label="书籍详情"
          href={buildBookHashUrl(bookId)}
          className="grid place-items-center"
        >
          <ArrowLeft size={19} />
        </a>
        <strong className="flex-1 truncate font-serif">
          {session.chapter?.title ?? bookMeta?.title ?? '阅读工作台'}
        </strong>
        <DialogueButton offline={offlineMode} />
        {canToggle && <RenderModeToggle controller={controller} />}
        {recommend && (
          <small className="absolute top-full right-2 rounded-b-lg bg-[var(--qiandu-wash)] px-3 py-1 text-[var(--qiandu-muted)]">
            小屏阅读推荐重排文本
          </small>
        )}
      </div>
      <div
        className={
          bar +
          ' bottom-0 border-t border-[var(--qiandu-border)] pb-[env(safe-area-inset-bottom)]'
        }
      >
        <button
          type="button"
          aria-label="打开章节目录"
          onClick={panels.toggleChapters}
          className="grid place-items-center"
        >
          <List size={20} />
        </button>
        <button
          type="button"
          aria-label="上一页"
          className="grid place-items-center"
          disabled={currentPage <= 1}
          onClick={() => viewport.jumpToPhysicalPage(currentPage - 1)}
        >
          <ChevronLeft size={18} />
        </button>
        <form
          title={'物理页 ' + currentPage + ' / ' + totalPages}
          className="relative flex min-w-0 flex-1 justify-center"
          onSubmit={(event) => event.preventDefault()}
        >
          <output className="pointer-events-none absolute top-0 text-[11px] tabular-nums">
            {currentPage} / {totalPages}
          </output>
          <input
            type="range"
            min={1}
            max={Math.max(1, totalPages)}
            value={currentPage}
            aria-label="阅读进度"
            className="w-full pt-3 accent-[var(--qiandu-accent)]"
            onChange={(event) =>
              viewport.jumpToPhysicalPage(event.currentTarget.valueAsNumber)
            }
          />
        </form>
        <button
          type="button"
          aria-label="下一页"
          className="grid place-items-center"
          disabled={currentPage >= totalPages}
          onClick={() => viewport.jumpToPhysicalPage(currentPage + 1)}
        >
          <ChevronRight size={18} />
        </button>
        <button
          type="button"
          aria-label={panels.sidebarOpen ? '收起阅读侧栏' : '展开阅读侧栏'}
          title={sidebar + '侧栏'}
          aria-expanded={panels.sidebarOpen}
          onClick={panels.toggleSidebar}
          className="font-medium text-[var(--qiandu-accent)]"
        >
          {sidebar}
        </button>
      </div>
    </header>
  );
}
