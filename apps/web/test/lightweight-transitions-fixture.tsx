import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BookGraphResponse, NoteRecord } from '@qiandu/shared';
import '../src/styles/index.css';
import { ReaderSidebar } from '../src/components/reader/ReaderSidebar.tsx';
import { ReaderChapterDrawer } from '../src/components/reader/ReaderChapterDrawer.tsx';
import {
  ReaderToastBar,
  type ReaderToastState,
} from '../src/components/reader/ReaderToastBar.tsx';
import { NoteDeleteDialog } from '../src/components/reader/NoteDeleteDialog.tsx';
import {
  DialogueDrawerProvider,
  DialogueButton,
} from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { GraphView } from '../src/components/GraphPage.tsx';
import { chatClient } from '../src/lib/chat-client.ts';
import { capabilitiesClient } from '../src/lib/capabilities-client.ts';
import { modelsClient } from '../src/lib/models-client.ts';

const enabled = { available: true, reason: null };
capabilitiesClient.getCapabilities = async () => ({
  generatedAt: 'now',
  authMode: 'none',
  aiEnabled: true,
  features: {
    ocr: enabled,
    prep: enabled,
    checkpoint: enabled,
    annotateClassify: enabled,
    review: enabled,
    freeChat: {
      ...enabled,
      sub: {
        noteSearch: enabled,
        webSearch: enabled,
        semanticSearch: enabled,
        pageControl: enabled,
      },
    },
  },
  models: [],
  limits: {
    dailyNew: 15,
    dailyTotal: 30,
    perBookRatio: 0.75,
    prepMaxParallel: 3,
  },
});
modelsClient.listModels = async () => ({ models: [], defaultModelId: null });
modelsClient.listProviders = async () => ({ providers: [] });
chatClient.listThreads = async () => ({ threads: [] });

const sampleNote: NoteRecord = {
  id: 'note-1',
  bookId: 'book-t',
  type: 'margin',
  body: '这是一条用于测试弹窗过渡动效的批注内容。',
  category: null,
  anchor: {
    kind: 'quote',
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native',
    startOffset: 0,
    endOffset: 4,
    quote: '测试原文',
    contextBefore: '',
    contextAfter: '',
  },
  regionBox: null,
  cropImageUrl: null,
  anchorStatus: 'anchored',
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
};

const sampleGraph: BookGraphResponse = {
  bookId: 'book-t',
  mode: 'cognitive',
  redThreshold: 0.6,
  vacationPausedAt: null,
  targetRetention: 0.8,
  chapters: [
    {
      chapterId: 'ch-1',
      title: '第一章',
      chapterIndex: 0,
      level: 1,
      sectionKind: 'content',
      structureState: 'available',
      read: true,
    },
  ],
  clusters: [
    {
      id: 'cl-1',
      bookId: 'book-t',
      chapterId: 'ch-1',
      clusterSeq: 0,
      claim: '这是一个用于验证知识图谱详情抽屉滑入滑出过渡动效的论点。',
      anchors: [],
      unitIds: [],
      childObjectIds: ['obj-1'],
      childSnapshots: [],
      importance: 1,
      stale: false,
      isOrphaned: false,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      coverage: 0.5,
      hasRed: false,
      hasYellow: false,
    },
  ],
  objects: [
    {
      id: 'obj-1',
      bookId: 'book-t',
      chapterId: 'ch-1',
      chapterSeq: 0,
      objectType: 'claim',
      statement: '知识点卡片内容。',
      anchors: [],
      status: 'scheduled',
      importance: 1,
      isOrphaned: false,
      stateVersion: 1,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      masteryScore: null,
      masteryColor: 'gray',
      dueAt: null,
      waitingForAdmission: false,
      needsRelearn: false,
      postponedUntilAt: null,
      inFreezeWindow: false,
      exempt: false,
      retrievability: null,
      lastVerdict: null,
      reviewHistory: [],
    },
  ],
  edges: [],
};

function Harness() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<
    'companion' | 'dialogue' | 'notes'
  >('companion');
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [toast, setToast] = useState<ReaderToastState | null>(null);
  const [deleteNote, setDeleteNote] = useState<NoteRecord | null>(null);
  const [draft, setDraft] = useState('');
  const [showGraph, setShowGraph] = useState(false);

  return (
    <DialogueDrawerProvider bookId="book-t" offline={false}>
      <div className="flex h-dvh flex-col bg-[var(--qiandu-canvas)] text-[var(--qiandu-ink)]">
        <div className="flex flex-wrap gap-2 border-b border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2 font-sans text-xs">
          <button
            type="button"
            data-open-sidebar
            onClick={() => setSidebarOpen((open) => !open)}
          >
            切换侧栏
          </button>
          <button
            type="button"
            data-open-chapters
            onClick={() => setChaptersOpen(true)}
          >
            打开目录
          </button>
          <DialogueButton offline={false} />
          <button
            type="button"
            data-open-dialog
            onClick={() => setDeleteNote(sampleNote)}
          >
            打开确认弹窗
          </button>
          <button
            type="button"
            data-toggle-toast
            onClick={() =>
              setToast((prev) =>
                prev
                  ? null
                  : {
                      id: Date.now(),
                      message: '已删除批注',
                      tone: 'neutral',
                    },
              )
            }
          >
            切换提示
          </button>
          <button
            type="button"
            data-toggle-graph
            onClick={() => setShowGraph((v) => !v)}
          >
            切换图谱
          </button>
          <button type="button" data-after-trigger>
            外部焦点按钮
          </button>
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 items-stretch overflow-x-clip">
          <div className="qiandu-zen-workbench relative min-h-0 flex-1 overflow-auto p-4">
            <p>阅读主区域</p>
            {showGraph && <GraphView graph={sampleGraph} />}
          </div>
          <ReaderSidebar
            bookId="book-t"
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            hasTodo={false}
            open={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
            bookTitle="动效测试书"
            readingMode="cognitive"
            allowOutboundContent
            chapters={[]}
            currentChapter={null}
            currentPhysicalPage={1}
            currentPrintedPage="1"
            totalPages={10}
            isOffline={false}
            notes={[]}
            cachedNotes={[]}
            needsReanchorIds={new Set()}
            activeNoteId={null}
            focusEditorNoteId={null}
            rebindingNoteId={null}
            onClearFocusEditor={() => undefined}
            onUpdateNote={async () => undefined}
            onCreateChapterThought={async () => undefined}
            onStartRebind={() => undefined}
            onRequestDeleteNote={() => undefined}
            onJumpToPage={() => undefined}
            dialogueSection={() => (
              <div className="p-3">
                <input
                  aria-label="侧栏对话草稿"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </div>
            )}
          />
        </div>

        <ReaderChapterDrawer
          open={chaptersOpen}
          onOpenChange={setChaptersOpen}
          bookTitle="动效测试书"
          readingMode="cognitive"
          allowOutboundContent
          chapters={[]}
          activeChapterId={null}
          currentPhysicalPage={1}
          totalPages={10}
          onSelectPhysicalPage={() => undefined}
        />

        <NoteDeleteDialog
          note={deleteNote}
          onCancel={() => setDeleteNote(null)}
          onConfirm={() => setDeleteNote(null)}
        />

        <ReaderToastBar
          toast={toast}
          onUndoDelete={() => undefined}
          onDismiss={() => setToast(null)}
        />
      </div>
    </DialogueDrawerProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
