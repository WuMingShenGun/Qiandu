import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BookChapterSummary } from '@qiandu/shared';
import '../src/styles/index.css';
import { CompanionDialoguePanel } from '../src/components/reader/companion/CompanionDialoguePanel.tsx';

declare global {
  interface Window {
    __companionDualTrackJumps?: Array<{
      page: number;
      startOffset?: number;
      endOffset?: number;
      layerType?: string;
    }>;
  }
}

const params = new URLSearchParams(location.search);
const bookId = params.get('bookId') ?? 'book-ui';
window.__companionDualTrackJumps = [];

function chapterSummary(
  id: string,
  chapterIndex: number,
  title: string,
  start: number,
  end: number,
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
    createdAt: '2026-12-29T00:00:00.000Z',
    sectionKind: 'content',
    kindSource: 'rule',
    kindConfidence: 1,
    kindDisagreement: false,
    prepEnabled: true,
    prepStartPhysicalPage: start,
    prepEndPhysicalPage: end,
  };
}

const chapters = [
  chapterSummary('ch1', 1, '第一章 旁路缓存', 2, 6),
  chapterSummary('ch2', 2, '第二章 记忆提取', 8, 8),
];

function Fixture() {
  const [page, setPage] = useState(2);
  return (
    <main className="min-h-screen bg-[var(--qiandu-surface)] p-4 text-sm text-[var(--qiandu-ink)]">
      <div data-fixture-page="true" className="mb-2 text-xs">
        P.{page}
      </div>
      <aside
        aria-label="阅读侧栏"
        className="w-[min(620px,100%)] rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
      >
        <CompanionDialoguePanel
          bookId={bookId}
          chapters={chapters}
          viewportChapterId="ch1"
          currentPhysicalPage={page}
          onJumpToAnchor={(anchor) => {
            window.__companionDualTrackJumps!.push({
              page: anchor.physicalPage,
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              layerType: anchor.layerType,
            });
            setPage(anchor.physicalPage);
          }}
          onJumpToPage={(next) => {
            window.__companionDualTrackJumps!.push({ page: next });
            setPage(next);
          }}
        />
      </aside>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
