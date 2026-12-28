import { Cloud, LockKeyhole } from 'lucide-react';
import type { ReaderSidebarProps } from './ReaderSidebar.tsx';

export function ReaderBookSummary({
  bookTitle,
  readingMode,
  currentPrintedPage,
  currentPhysicalPage,
  totalPages,
  currentChapter,
  allowOutboundContent,
}: Pick<
  ReaderSidebarProps,
  | 'bookTitle'
  | 'readingMode'
  | 'currentPrintedPage'
  | 'currentPhysicalPage'
  | 'totalPages'
  | 'currentChapter'
  | 'allowOutboundContent'
>) {
  const Icon = allowOutboundContent ? Cloud : LockKeyhole;
  return (
    <section className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3.5">
      <p className="font-serif text-sm font-semibold text-[var(--qiandu-ink)]">
        《{bookTitle}》
      </p>
      <dl className="grid grid-cols-2 gap-2 text-2xs">
        <div>
          <dt className="text-[var(--qiandu-muted)]">阅读意图</dt>
          <dd className="mt-0.5 font-medium">
            {readingMode === 'cognitive' ? '认知理解' : '阅读体悟'}
          </dd>
        </div>
        <div>
          <dt className="text-[var(--qiandu-muted)]">当前页码</dt>
          <dd className="mt-0.5 min-w-0 font-mono font-medium [overflow-wrap:anywhere]">
            p.{currentPrintedPage}（#{currentPhysicalPage}/{totalPages || '—'}）
          </dd>
        </div>
        <div className="col-span-2">
          <dt className="text-[var(--qiandu-muted)]">当前章节</dt>
          <dd
            title={currentChapter?.title}
            className="mt-0.5 min-w-0 truncate font-medium"
          >
            {currentChapter ? currentChapter.title : '未划分章节'}
          </dd>
        </div>
        <div className="col-span-2 flex items-center gap-1.5 text-[var(--qiandu-muted)]">
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {allowOutboundContent
              ? '本书已授权原文外发'
              : '仅本地安静阅读（禁止原文外发）'}
          </span>
        </div>
      </dl>
    </section>
  );
}
