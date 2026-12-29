import { createRoot } from 'react-dom/client';
import {
  DEFAULT_CAPABILITY_LIMITS,
  type BookChapterSummary,
  type BookSummary,
  type CapabilitiesResponse,
  type CapabilityReasonCode,
  type FeatureCapability,
} from '@qiandu/shared';
import {
  DialogueButton,
  DialogueDrawerProvider,
} from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { BookshelfView } from '../src/components/bookshelf/BookshelfView.tsx';
import { ImportSetupSteps } from '../src/components/import-wizard/ImportSetupSteps.tsx';
import { ReaderNotesTabContent } from '../src/components/reader/ReaderNotesTabContent.tsx';
import { ChapterEndActions } from '../src/components/reader/ChapterEndActions.tsx';
import { ReaderSelectionToolbar } from '../src/components/reader/ReaderSelectionToolbar.tsx';
import { CompanionTabPanel } from '../src/components/reader/CompanionTabPanel.tsx';
import type { ExtractedReaderSelection } from '../src/components/reader/reader-selection.ts';
import type { ChapterCheckpoints } from '../src/components/reader/useChapterCheckpoints.ts';
import type { useCompanionLearning } from '../src/components/reader/useCognitiveSession.ts';
import type { PostController } from '../src/components/reader/usePostReading.ts';
import { BookPrepProgressSection } from '../src/components/book-detail/BookPrepProgressSection.tsx';
import { ReflectiveStructureSection } from '../src/components/book-detail/ReflectiveStructureSection.tsx';
import { prepClient } from '../src/lib/prep-client.ts';
import { libraryClient } from '../src/lib/library-client.ts';
import { chatClient } from '../src/lib/chat-client.ts';
import { capabilitiesClient } from '../src/lib/capabilities-client.ts';
import { modelsClient } from '../src/lib/models-client.ts';

declare global {
  interface Window {
    openImport: () => void;
    openDetails: (reason?: CapabilityReasonCode) => void;
    openReader: (reason: CapabilityReasonCode, review?: boolean) => void;
    openNotes: () => void;
  }
}

const noop = () => {};

libraryClient.listBooks = libraryClient.listTrash = async () => ({ books: [] });
chatClient.listThreads = async () => ({ threads: [] });
modelsClient.listModels = async () => ({ models: [] });
modelsClient.getTierRoutingDefaults = async () => ({ slots: [] });

const unavailable: FeatureCapability = {
  available: false,
  reason: 'provider_not_configured',
};

function makeCapabilities(
  prepReason: CapabilityReasonCode = 'provider_not_configured',
): CapabilitiesResponse {
  return {
    generatedAt: '2026-01-01T00:00:00.000Z',
    authMode: 'none',
    aiEnabled: true,
    models: [],
    limits: DEFAULT_CAPABILITY_LIMITS,
    features: {
      ocr: unavailable,
      prep: { available: false, reason: prepReason },
      checkpoint: unavailable,
      annotateClassify: unavailable,
      review: unavailable,
      freeChat: {
        ...unavailable,
        sub: {
          noteSearch: unavailable,
          webSearch: unavailable,
          semanticSearch: unavailable,
          pageControl: unavailable,
        },
      },
    },
  };
}

capabilitiesClient.getCapabilities = async () => makeCapabilities();

const root = createRoot(document.querySelector('main')!);

const chapter: BookChapterSummary = {
  id: 'chapter',
  bookId: 'book',
  chapterIndex: 0,
  title: '第一章',
  level: 1,
  sectionKind: 'content',
  kindSource: 'rule',
  kindConfidence: 1,
  kindDisagreement: false,
  prepEnabled: true,
  prepStartPhysicalPage: 1,
  prepEndPhysicalPage: 1,
  startPhysicalPage: 1,
  endPhysicalPage: 1,
  startPrintedPage: '1',
  endPrintedPage: '1',
  source: 'outline',
  confidence: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const book: BookSummary = {
  id: 'book',
  title: '读书',
  fileHash: 'hash',
  originalFilename: 'book.pdf',
  fileSizeBytes: 1,
  originalPdfPath: 'books/book.pdf',
  fileFormat: 'pdf',
  preferredRenderMode: 'auto',
  pageCount: 1,
  pageOffset: null,
  cropMargins: null,
  readingMode: 'reflective',
  prepStrategy: 'progressive',
  cognitiveArchetype: 'general',
  archetypeConfirmed: false,
  subGenre: 'undecided',
  allowOutboundContent: true,
  readingGoal: null,
  importStatus: 'readable',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
  purgeAfter: null,
};

window.openImport = () =>
  root.render(
    <ImportSetupSteps
      step="select_mode"
      selectedFile={null}
      title=""
      readingMode="reflective"
      allowOutboundContent={false}
      busy={false}
      dedupNotice={null}
      book={null}
      onFileChange={noop}
      onTitleChange={noop}
      onReadingModeChange={noop}
      onAllowOutboundChange={noop}
      onStepChange={noop}
      onConfirmUpload={noop}
      onReset={noop}
    />,
  );

prepClient.getBookPrep = async () => ({
  bookId: book.id,
  prepStatus: 'not_started',
  prepStrategy: 'progressive',
  prepDenominatorLocked: false,
  activeL2Denominator: 0,
  sourceLanguage: 'zh',
  qaLanguage: 'zh',
  latestPrepJob: null,
  outline: [],
  chapters: [
    {
      chapterId: chapter.id,
      chapterIndex: 0,
      title: chapter.title,
      sectionKind: 'content',
      kindSource: 'rule',
      kindConfidence: 1,
      kindDisagreement: false,
      prepEnabled: true,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 1,
      qaLanguageUsed: null,
      preparedAt: null,
      orphanedObjectCount: 0,
      staleClusterCount: 0,
      evaluatedObjectCount: 0,
      orphanedObjects: [],
      structureState: 'missing',
      unitCount: 0,
      objectCount: 0,
      clusterCount: 0,
      questionCount: 0,
      chapterPrepState: {
        status: 'not_started',
        totalClusters: 0,
        usableClusters: 0,
        errorCode: null,
      },
    },
  ],
});

prepClient.getBookLearningRecords = async () => ({
  bookId: book.id,
  sessions: [],
  weakPoints: [],
  explanations: [],
  implementationIntentions: [],
  summary: {
    totalSessions: 0,
    totalEvents: 0,
    evaluatedCount: 0,
    weakCount: 0,
    orphanedCount: 0,
  },
});

window.openDetails = (reason) => {
  const props = {
    book,
    capabilities: makeCapabilities(reason),
  };
  root.render(
    <>
      <BookPrepProgressSection {...props} chapters={[]} onJump={noop} />
      <ReflectiveStructureSection {...props} />
    </>,
  );
};

const reflective = {
  bookId: book.id,
  capability: unavailable,
  onOpenReflectiveDialogue: noop,
};

const selection: ExtractedReaderSelection = {
  rawText: '这是选中的一段原文',
  copyText: '这是选中的一段原文',
  canonicalText: '这是选中的一段原文',
  anchors: [
    {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      startOffset: 0,
      endOffset: 9,
      quote: '这是选中的一段原文',
      contextBefore: '',
      contextAfter: '',
    },
  ],
  toolbarPosition: { left: 10, top: 10, placement: 'above' },
  wasSplit: false,
};

window.openReader = (reason, review = false) => {
  const learning = { chapter } as ReturnType<typeof useCompanionLearning>;
  const controller = {
    reason,
    items: [],
    postView: review
      ? { chapterId: chapter.id, stage: 'post_reading' as const }
      : undefined,
  } as unknown as ChapterCheckpoints;
  const post = {
    gated: true,
    aiDisabled: true,
    state: review
      ? {
          mode: 'full',
          currentStep: 'apply',
          freeRecall: {},
          explain: {},
          apply: {},
          statuses: {},
        }
      : null,
  } as unknown as PostController;

  root.render(
    <DialogueDrawerProvider offline={false}>
      <ReaderSelectionToolbar
        bookId={book.id}
        capability={{ available: false, reason }}
        selection={selection}
        isOffline={false}
        isRebinding={false}
        onHighlight={noop}
        onAnnotate={noop}
        onCopy={noop}
        onConfirmRebind={noop}
        onCancelRebind={noop}
      />
      <aside>
        <CompanionTabPanel
          learning={learning}
          controller={controller}
          post={post}
          onJump={noop}
          onClose={noop}
        />
      </aside>
    </DialogueDrawerProvider>,
  );
};

window.openNotes = () =>
  root.render(
    <>
      <aside>
        <ReaderNotesTabContent
          {...reflective}
          readingMode="reflective"
          chapters={[chapter]}
          currentChapter={chapter}
          notes={[]}
          cachedNotes={[]}
          activeNoteId={null}
          focusEditorNoteId={null}
          rebindingNoteId={null}
          bookTitle="读书"
          currentPhysicalPage={1}
          currentPrintedPage="1"
          totalPages={1}
          allowOutboundContent
          isOffline={false}
          onClearFocusEditor={noop}
          onUpdateNote={noop}
          onCreateChapterThought={noop}
          onStartRebind={noop}
          onRequestDeleteNote={noop}
          onJumpToPage={noop}
        />
      </aside>
      <footer>
        <ChapterEndActions
          {...reflective}
          endingChapter={chapter}
          onOpenChapterThought={noop}
        />
      </footer>
    </>,
  );

root.render(
  <DialogueDrawerProvider offline={false}>
    <DialogueButton offline={false} />
    <BookshelfView searchQuery="" isOffline={false} onClearSearch={noop} />
  </DialogueDrawerProvider>,
);
