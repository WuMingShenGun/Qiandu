import * as Dialog from '@radix-ui/react-dialog';
import { Cloud, LockKeyhole, X } from 'lucide-react';
import type { BookChapterSummary, ReadingMode } from '@qiandu/shared';

interface ReaderChapterDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly bookTitle: string;
  readonly readingMode: ReadingMode;
  readonly allowOutboundContent: boolean;
  readonly chapters: readonly BookChapterSummary[];
  readonly activeChapterId: string | null;
  readonly currentPhysicalPage: number;
  readonly totalPages: number;
  readonly onSelectPhysicalPage: (physicalPage: number) => void;
}

export function ReaderChapterDrawer({
  open,
  onOpenChange,
  bookTitle,
  readingMode,
  allowOutboundContent,
  chapters,
  activeChapterId,
  currentPhysicalPage,
  totalPages,
  onSelectPhysicalPage,
}: ReaderChapterDrawerProps) {
  const modeLabel = readingMode === 'cognitive' ? '认知理解' : '阅读体悟';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-30 bg-black/30 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-label="章节目录"
          className="qiandu-drawer-left fixed inset-y-0 left-0 z-40 flex w-[min(350px,88vw)] flex-col border-r border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-5 font-sans text-[var(--qiandu-ink)] shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-[var(--qiandu-border)] pb-3.5">
            <Dialog.Title className="font-serif text-lg font-bold">
              章节目录
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭目录"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>

          <Dialog.Description className="sr-only">
            选择章节即可快速跳转至对应物理页码，按 Escape 可收起目录。
          </Dialog.Description>

          <div className="mt-4 space-y-2 border-b border-[var(--qiandu-border)]/70 pb-4">
            <h3 className="font-serif text-base font-bold text-[var(--qiandu-ink)]">
              {bookTitle}
            </h3>
            <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--qiandu-muted)]">
              <span
                className={`inline-flex items-center gap-1.5 ${
                  readingMode === 'cognitive'
                    ? 'text-[var(--qiandu-sage)]'
                    : 'text-[var(--qiandu-accent)]'
                }`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {modeLabel}
              </span>
              <span className="inline-flex items-center gap-1">
                {allowOutboundContent ? (
                  <>
                    <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
                    允许原文外发
                  </>
                ) : (
                  <>
                    <LockKeyhole className="h-3.5 w-3.5" aria-hidden="true" />
                    仅本地阅读
                  </>
                )}
              </span>
            </div>
          </div>

          <nav
            aria-label="目录列表"
            className="mt-2 flex-1 overflow-y-auto pr-1"
          >
            {chapters.length === 0 ? (
              <div className="space-y-3 py-6 text-xs text-[var(--qiandu-muted)]">
                <p>
                  本书未检测到内置章节书签，可直接通过底部页码输入跳转，或快速前往以下位置：
                </p>
                {totalPages > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {[
                      { label: '首页', page: 1 },
                      ...(totalPages >= 4
                        ? [{ label: '中间页', page: Math.ceil(totalPages / 2) }]
                        : []),
                      ...(totalPages > 1
                        ? [{ label: '末页', page: totalPages }]
                        : []),
                    ].map((quick) => (
                      <button
                        key={quick.page}
                        type="button"
                        onClick={() => {
                          onSelectPhysicalPage(quick.page);
                          onOpenChange(false);
                        }}
                        className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
                      >
                        {quick.label}（#{quick.page}）
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <ol className="divide-y divide-[var(--qiandu-border)]/70">
                {chapters.map((chapter) => {
                  const isCurrent = chapter.id === activeChapterId;
                  const indentPx =
                    Math.min(3, Math.max(0, chapter.level - 1)) * 14;
                  return (
                    <li key={chapter.id}>
                      <button
                        type="button"
                        aria-current={isCurrent ? 'true' : undefined}
                        onClick={() => {
                          onSelectPhysicalPage(chapter.startPhysicalPage);
                          onOpenChange(false);
                        }}
                        style={{ paddingLeft: `${10 + indentPx}px` }}
                        className={`flex w-full items-center justify-between gap-3 py-3 pr-2 text-left transition ${
                          isCurrent
                            ? 'border-l-2 border-[var(--qiandu-accent)] bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
                            : 'text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)]'
                        }`}
                      >
                        <span
                          title={chapter.title}
                          className="min-w-0 flex-1 truncate font-serif text-[14px] font-medium"
                        >
                          {chapter.title}
                        </span>
                        <span className="shrink-0 font-serif text-[11px] text-[var(--qiandu-muted)] tabular-nums">
                          p.{chapter.startPrintedPage}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </nav>

          <p className="mt-3 border-t border-[var(--qiandu-border)] pt-3 text-[11px] text-[var(--qiandu-muted)] tabular-nums">
            当前物理页 {currentPhysicalPage} / {totalPages || '—'}
          </p>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
