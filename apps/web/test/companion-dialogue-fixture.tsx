import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BookChapterSummary, QuoteAnchor } from '@qiandu/shared';
import '../src/styles/index.css';
import { ActiveBeatFixture } from './active-beat-fixture.tsx';
import { CompanionTabPanel } from '../src/components/reader/CompanionTabPanel.tsx';
import type { useCompanionLearning } from '../src/components/reader/useCognitiveSession.ts';
import type { ChapterCheckpoints } from '../src/components/reader/useChapterCheckpoints.ts';
import type { PostController } from '../src/components/reader/usePostReading.ts';

interface JumpRecord {
  readonly page?: number;
  readonly firstLine?: boolean;
  readonly anchorPage?: number;
}

declare global {
  interface Window {
    __companionFixture?: {
      setViewport(viewport: { chapterId: string | null; page: number }): void;
      setMode(mode: 'legacy' | 'dialogue'): void;
      setChapterAvailable(available: boolean): void;
    };
    __companionJumps: JumpRecord[];
  }
}

const params = new URLSearchParams(location.search);
const bookId = params.get('bookId') ?? 'book-ui';
const ch1Id = params.get('ch1') ?? 'ch1';
const ch2Id = params.get('ch2') ?? 'ch2';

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

const ch1 = chapterSummary(ch1Id, 0, '第一章 缓存一致性', 2, 6);
const ch2 = chapterSummary(ch2Id, 1, '第二章 记忆提取', 7, 11);
const chapters = [ch1, ch2];

function chapterForPage(page: number): string | null {
  return (
    chapters.find(
      (chapter) =>
        page >= chapter.startPhysicalPage && page <= chapter.endPhysicalPage,
    )?.id ?? null
  );
}

function CompanionFixture() {
  const [viewport, setViewport] = useState<{
    chapterId: string | null;
    page: number;
  }>({ chapterId: ch1.id, page: 2 });
  const [mode, setMode] = useState<'legacy' | 'dialogue'>('legacy');
  const [chapterAvailable, setChapterAvailable] = useState(true);
  window.__companionFixture = {
    setViewport: (next) => setViewport(next),
    setMode: (next) => setMode(next),
    setChapterAvailable: (available) => setChapterAvailable(available),
  };
  const noop = () => undefined;
  const learning = {
    chapter: chapterAvailable ? ch1 : null,
    state: null,
    session: null,
    loading: false,
    error: null,
    allowPaste: false,
    retry: noop,
  } as unknown as ReturnType<typeof useCompanionLearning>;
  const controller = {
    bookId,
    loading: false,
    failure: null,
    reason: null,
    items: [],
    selected: null,
    postView: null,
    ready: null,
    deferred: [],
    busy: false,
    select: noop,
    setPostView: noop,
    retry: noop,
  } as unknown as ChapterCheckpoints;
  const post = { state: null } as unknown as PostController;
  const recordJump = (anchor: QuoteAnchor | null, page?: number) => {
    window.__companionJumps.push({
      ...(page !== undefined ? { page } : {}),
      ...(anchor ? { anchorPage: anchor.physicalPage } : {}),
    });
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
        <CompanionTabPanel
          learning={learning}
          controller={controller}
          post={post}
          onJump={(anchor, firstLine) =>
            recordJump(anchor, firstLine ? 0 : undefined)
          }
          onClose={noop}
          readingMode="cognitive"
          isOffline={false}
          isLastContentChapter={false}
          companionMode={mode}
          onCompanionModeChange={setMode}
          chapters={chapters}
          viewportChapterId={viewport.chapterId}
          currentPhysicalPage={viewport.page}
          onJumpToPage={(page) => {
            recordJump(null, page);
            setViewport({
              chapterId: chapterForPage(page) ?? viewport.chapterId,
              page,
            });
          }}
          onJumpToAnchor={(anchor, firstLine) => {
            window.__companionJumps.push({
              anchorPage: anchor.physicalPage,
              firstLine,
            });
          }}
        />
      </aside>
    </main>
  );
}

window.__companionJumps = [];
createRoot(document.getElementById('root')!).render(
  params.has('reader') ? (
    <ActiveBeatFixture bookId={bookId} />
  ) : (
    <CompanionFixture />
  ),
);
