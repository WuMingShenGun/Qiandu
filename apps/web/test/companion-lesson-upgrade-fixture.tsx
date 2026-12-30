import { createRoot } from 'react-dom/client';
import type { BookChapterSummary } from '@qiandu/shared';
import '../src/styles/index.css';
import { CompanionDialoguePanel } from '../src/components/reader/companion/CompanionDialoguePanel.tsx';

const params = new URLSearchParams(location.search);
const bookId = params.get('bookId') ?? 'book-lesson';
const chapterId = params.get('chapterId') ?? 'ch-lesson';
const chapter: BookChapterSummary = {
  id: chapterId,
  bookId,
  chapterIndex: 0,
  title: '第一章 记忆提取',
  level: 1,
  startPhysicalPage: 1,
  endPhysicalPage: 1,
  startPrintedPage: '1',
  endPrintedPage: '1',
  source: 'outline',
  confidence: 1,
  createdAt: '2026-12-29T00:00:00.000Z',
  sectionKind: 'content',
  kindSource: 'rule',
  kindConfidence: 1,
  kindDisagreement: false,
  prepEnabled: true,
  prepStartPhysicalPage: 1,
  prepEndPhysicalPage: 1,
};

function Fixture() {
  const noop = () => undefined;
  return (
    <main className="min-h-screen bg-[var(--qiandu-surface)] p-4 text-sm text-[var(--qiandu-ink)]">
      <aside
        aria-label="阅读侧栏"
        data-state="open"
        className="w-[min(620px,100%)] rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
      >
        <CompanionDialoguePanel
          bookId={bookId}
          chapters={[chapter]}
          viewportChapterId={chapterId}
          currentPhysicalPage={1}
          onJumpToAnchor={noop}
          onJumpToPage={noop}
        />
      </aside>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
