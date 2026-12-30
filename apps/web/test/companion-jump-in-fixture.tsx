import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BookChapterSummary, QuoteAnchor } from '@qiandu/shared';
import '../src/styles/index.css';
import { CompanionDialoguePanel } from '../src/components/reader/companion/CompanionDialoguePanel.tsx';

interface JumpRecord {
  readonly page?: number;
  readonly anchorPage?: number;
  readonly firstLine?: boolean;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly layerType?: string;
}

declare global {
  interface Window {
    __companionJumpFixture?: {
      setViewport(viewport: { chapterId: string | null; page: number }): void;
    };
    __companionJumpInJumps: JumpRecord[];
  }
}

const params = new URLSearchParams(location.search);
const bookId = params.get('bookId') ?? 'book-ui';

function chapterSummary(
  id: string,
  chapterIndex: number,
  title: string,
  start: number,
  end: number,
  sectionKind: BookChapterSummary['sectionKind'] = 'content',
  prepEnabled = true,
): BookChapterSummary {
  return {
    id,
    bookId,
    chapterIndex,
    title,
    level: 1,
    startPhysicalPage: start,
    endPhysicalPage: end,
    startPrintedPage: String(start),
    endPrintedPage: String(end),
    source: 'outline',
    confidence: 1,
    createdAt: '2026-12-29T12:00:00.000Z',
    sectionKind,
    kindSource: 'rule',
    kindConfidence: 1,
    kindDisagreement: false,
    prepEnabled,
    prepStartPhysicalPage: prepEnabled ? start : null,
    prepEndPhysicalPage: prepEnabled ? end : null,
  };
}

const chapters: readonly BookChapterSummary[] = [
  chapterSummary('front', 0, '扉页', 1, 1, 'front_matter', false),
  chapterSummary('ch1', 1, '第一章 基础', 2, 4),
  chapterSummary('ch2', 2, '第二章 进阶', 7, 11),
  chapterSummary('ch3', 3, '第三章 未备课', 12, 12),
  chapterSummary('ch4', 4, '第四章 需识别', 13, 13),
];

function chapterForPage(page: number): string | null {
  return (
    chapters.find(
      (chapter) =>
        page >= chapter.startPhysicalPage && page <= chapter.endPhysicalPage,
    )?.id ?? null
  );
}

function CompanionJumpFixture() {
  const [viewport, setViewport] = useState<{
    chapterId: string | null;
    page: number;
  }>({ chapterId: 'ch1', page: 2 });
  window.__companionJumpFixture = {
    setViewport: (next) => setViewport(next),
  };
  return (
    <main className="min-h-screen bg-[var(--qiandu-surface)] p-4 text-sm text-[var(--qiandu-ink)]">
      <div
        data-fixture-viewport="true"
        className="mb-2 text-xs text-[var(--qiandu-muted)]"
      >
        {viewport.chapterId ?? 'none'} · P.{viewport.page}
      </div>
      <aside
        aria-label="阅读侧栏"
        data-state="open"
        className="w-[min(560px,100%)] rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
      >
        <CompanionDialoguePanel
          bookId={bookId}
          chapters={chapters}
          viewportChapterId={viewport.chapterId}
          currentPhysicalPage={viewport.page}
          onJumpToAnchor={(anchor: QuoteAnchor, firstLine?: boolean) => {
            window.__companionJumpInJumps.push({
              anchorPage: anchor.physicalPage,
              firstLine: !!firstLine,
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              layerType: anchor.layerType,
            });
            setViewport({
              chapterId: chapterForPage(anchor.physicalPage),
              page: anchor.physicalPage,
            });
          }}
          onJumpToPage={(page: number) => {
            window.__companionJumpInJumps.push({ page });
            setViewport({ chapterId: chapterForPage(page), page });
          }}
        />
      </aside>
    </main>
  );
}

window.__companionJumpInJumps = [];
createRoot(document.getElementById('root')!).render(<CompanionJumpFixture />);
