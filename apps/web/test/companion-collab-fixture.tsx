import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  BookChapterSummary,
  FeatureCapability,
  QuoteAnchor,
} from '@qiandu/shared';
import '../src/styles/index.css';
import {
  DialogueDrawerProvider,
  useDialogueDrawer,
} from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { CompanionDialoguePanel } from '../src/components/reader/companion/CompanionDialoguePanel.tsx';
import {
  CompanionInterjectionBridge,
  canAskCompanionFromSelection,
  useCompanionInterjectionBridge,
} from '../src/components/reader/companion/companion-interjection-bridge.tsx';
import { ReaderSelectionToolbar } from '../src/components/reader/ReaderSelectionToolbar.tsx';

declare global {
  interface Window {
    __companionCollabFixture?: {
      setSidebarOpen(open: boolean): void;
      setActiveTab(tab: string): void;
      setMode(mode: 'legacy' | 'dialogue'): void;
    };
    __companionCollabJumps?: Array<{
      readonly page?: number;
      readonly anchorPage?: number;
    }>;
  }
}

const params = new URLSearchParams(location.search);
const bookId = params.get('bookId') ?? 'book-ui';
const QUOTE =
  '第2页原文：旁路缓存的一致性依赖先更新数据库再删除缓存，延迟双删可以兜底防止旧值回填。';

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

const chapters = [chapterSummary('ch1', 1, '第一章 旁路缓存', 2, 3)];

const selection = {
  rawText: QUOTE,
  copyText: QUOTE,
  canonicalText: QUOTE,
  anchors: [
    {
      physicalPage: 2,
      printedPage: '2',
      layerType: 'native' as const,
      startOffset: 0,
      endOffset: QUOTE.length,
      quote: QUOTE,
      contextBefore: '',
      contextAfter: '',
    },
  ],
  wasSplit: false,
  toolbarPosition: { top: 80, left: 80, placement: 'below' as const },
};

const capability: FeatureCapability = { available: true, reason: null };

function ReaderHost() {
  const { register, request } = useDialogueDrawer();
  useEffect(
    () =>
      register({
        offline: false,
        dialogueOpen: false,
        openDialogue: () => undefined,
        closeDialogue: () => undefined,
        refreshNotes: async () => undefined,
      }),
    [register],
  );
  return (
    <div
      data-fixture-dialogue-target={request.target?.kind ?? 'none'}
      data-fixture-dialogue-seq={request.seq}
      className="mb-2 text-xs text-[var(--qiandu-muted)]"
    />
  );
}

function FixtureContent({
  mode,
  setMode,
}: {
  readonly mode: 'legacy' | 'dialogue';
  readonly setMode: (mode: 'legacy' | 'dialogue') => void;
}) {
  const bridge = useCompanionInterjectionBridge();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeTab, setActiveTab] = useState('companion');
  const canAsk = useMemo(
    () =>
      canAskCompanionFromSelection({
        readingMode: 'cognitive',
        sidebarOpen,
        activeTab,
        mode,
      }),
    [sidebarOpen, activeTab, mode],
  );
  window.__companionCollabFixture = {
    setSidebarOpen,
    setActiveTab,
    setMode,
  };
  const recordJump = (anchorValue: QuoteAnchor | null, page?: number) => {
    window.__companionCollabJumps!.push({
      ...(page !== undefined ? { page } : {}),
      ...(anchorValue ? { anchorPage: anchorValue.physicalPage } : {}),
    });
  };
  return (
    <main className="min-h-screen bg-[var(--qiandu-surface)] p-4 text-sm text-[var(--qiandu-ink)]">
      <div data-fixture-page="true" className="mb-2 text-xs">
        ch1 · P.2
      </div>
      <ReaderHost />
      <div className="flex flex-wrap items-start gap-4">
        <aside
          aria-label="阅读侧栏"
          data-state={sidebarOpen ? 'open' : 'closed'}
          className="w-[min(620px,100%)] rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
        >
          <CompanionDialoguePanel
            bookId={bookId}
            chapters={chapters}
            viewportChapterId="ch1"
            currentPhysicalPage={2}
            readingMode="cognitive"
            onJumpToAnchor={(anchorValue) => recordJump(anchorValue)}
            onJumpToPage={(page) => recordJump(null, page)}
          />
        </aside>
        <div className="w-96 rounded-xl border border-[var(--qiandu-border)] p-3">
          <ReaderSelectionToolbar
            bookId={bookId}
            capability={capability}
            selection={selection}
            isOffline={false}
            isRebinding={false}
            busy={false}
            askCompanionBusy={bridge.busy}
            onHighlight={() => undefined}
            onAnnotate={() => undefined}
            onCopy={() => undefined}
            onAskCompanion={canAsk ? bridge.ask : undefined}
            onConfirmRebind={() => undefined}
            onCancelRebind={() => undefined}
          />
        </div>
      </div>
    </main>
  );
}

function FixtureApp() {
  const [mode, setMode] = useState<'legacy' | 'dialogue'>('dialogue');
  return (
    <DialogueDrawerProvider bookId={bookId} offline={false}>
      <CompanionInterjectionBridge mode={mode}>
        <FixtureContent mode={mode} setMode={setMode} />
      </CompanionInterjectionBridge>
    </DialogueDrawerProvider>
  );
}

window.__companionCollabJumps = [];
createRoot(document.getElementById('root')!).render(<FixtureApp />);
