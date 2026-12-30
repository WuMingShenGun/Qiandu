import { createRoot } from 'react-dom/client';
import {
  DEFAULT_CAPABILITY_LIMITS,
  type BookChapterSummary,
  type BookSummary,
  type CapabilitiesResponse,
  type CapabilityReasonCode,
  type CompanionOverviewResponse,
  type CompanionThreadDetail,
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
import { BookPrepProgressSection } from '../src/components/book-detail/BookPrepProgressSection.tsx';
import { ReflectiveStructureSection } from '../src/components/book-detail/ReflectiveStructureSection.tsx';
import { prepClient } from '../src/lib/prep-client.ts';
import { libraryClient } from '../src/lib/library-client.ts';
import { chatClient } from '../src/lib/chat-client.ts';
import { companionClient } from '../src/lib/companion-client.ts';
import { capabilitiesClient } from '../src/lib/capabilities-client.ts';
import { modelsClient } from '../src/lib/models-client.ts';

declare global {
  interface Window {
    openImport: () => void;
    openDetails: (reason?: CapabilityReasonCode) => void;
    openReader: (reason: CapabilityReasonCode, review?: boolean) => void;
    openNotes: () => void;
    companionWrites: string[];
  }
}

const noop = () => {};

libraryClient.listBooks = libraryClient.listTrash = async () => ({ books: [] });
chatClient.listThreads = async () => ({ threads: [] });
modelsClient.listModels = async () => ({ models: [] });
modelsClient.getTierRoutingDefaults = async () => ({ slots: [] });

const companionCursor = {
  chapterId: 'chapter',
  chapterTitle: '第一章',
  clusterId: null,
  clusterIndex: null,
  clusterTotal: 1,
  unitId: null,
  beatIndex: null,
  beatTotal: null,
  phase: 'chapter_done' as const,
  trackMode: 'read_guided' as const,
  tempTrackOverride: null,
  intensity: 'light' as const,
  activeHintLevel: 'none' as const,
  physicalPage: 1,
};
const companionThread = {
  id: 'thread-history',
  bookId: 'book',
  title: '历史伴读对话',
  parentThreadId: null,
  forkedBeforeMessageId: null,
  cursor: companionCursor,
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
};
const pointPreview = (
  finalRating: 'again' | 'hard' | 'good' | null,
  stateWrite: boolean,
) => ({
  objectId: 'obj-1',
  finalStatus: 'judged' as const,
  finalRating,
  ratingSource: stateWrite ? ('user_confirmed' as const) : null,
  dueAt: stateWrite ? '2026-12-30T00:00:00.000Z' : null,
  masteryScore: stateWrite ? 0.6 : null,
  masteryColor: 'green' as const,
  stateWrite,
});
const companionChallenge = {
  kind: 'cluster' as const,
  clusterId: 'cluster-1',
  objectId: null,
  label: '主动回忆能巩固记忆。',
};
const pendingConfirmDraft = {
  eventId: 'event-history',
  challenge: companionChallenge,
  overallFeedback: '说清了核心机制。',
  hintLevel: 'none' as const,
  answerMode: 'free_text',
  wholeSuggestedRating: 'good' as const,
  points: [
    {
      objectId: 'obj-1',
      statement: '主动回忆能巩固记忆。',
      verdict: 'hit' as const,
      feedback: '说清了核心机制。',
      suggestedRating: 'good' as const,
      evidenceAnchors: [],
      verbatimCopyDetected: false,
      previews: {
        accept: pointPreview('good', true),
        downgrade_one: pointPreview('hard', true),
        disable: pointPreview(null, false),
      },
    },
  ],
  createdAt: '2026-12-29T00:00:00.000Z',
  hasPriorConfirmed: false,
  updateBlockedReason: null,
};
const companionDetail: CompanionThreadDetail = {
  thread: companionThread,
  cursor: companionCursor,
  activeBeatSpan: null,
  needsLessonUpgrade: true,
  pendingConfirmDraft,
  messages: [
    {
      id: 'msg-1',
      threadId: companionThread.id,
      seq: 1,
      role: 'user',
      kind: 'coach_turn',
      content: '主动练习能巩固记忆。',
      thought: null,
      structuredPayload: null,
      cursorSnapshot: companionCursor,
      learningEventId: null,
      requestId: 'req-1',
      modelMeta: null,
      createdAt: '2026-12-29T00:00:01.000Z',
    },
    {
      id: 'msg-2',
      threadId: companionThread.id,
      seq: 2,
      role: 'assistant',
      kind: 'confirm_card',
      content: '已完成这一轮的过招。',
      thought: null,
      structuredPayload: {
        confirmCard: {
          eventId: pendingConfirmDraft.eventId,
          challenge: companionChallenge,
          points: [
            {
              objectId: 'obj-1',
              statement: '主动回忆能巩固记忆。',
              verdict: 'hit',
              suggestedRating: 'good',
            },
          ],
        },
      },
      cursorSnapshot: companionCursor,
      learningEventId: null,
      requestId: null,
      modelMeta: null,
      createdAt: '2026-12-29T00:00:02.000Z',
    },
    {
      id: 'msg-3',
      threadId: companionThread.id,
      seq: 3,
      role: 'assistant',
      kind: 'closing',
      content: '历史伴读收束消息：把这一章用进你的日常。',
      thought: null,
      structuredPayload: null,
      cursorSnapshot: companionCursor,
      learningEventId: null,
      requestId: null,
      modelMeta: null,
      createdAt: '2026-12-29T00:00:03.000Z',
    },
  ],
};
const companionOverview: CompanionOverviewResponse = {
  bookId: 'book',
  chapterId: 'chapter',
  chapterTitle: '第一章',
  clusters: [
    {
      clusterId: 'cluster-1',
      claim: '主动回忆能巩固记忆。',
      importance: 5,
      orderIndex: 1,
      status: 'completed',
      coveredPointCount: 1,
      evaluatedPointCount: 1,
      anchors: [],
      points: [
        {
          objectId: 'obj-1',
          statement: '主动回忆能巩固记忆。',
          importance: 5,
          status: 'judged',
          masteryScore: 0.7,
          masteryColor: 'green',
          dueAt: '2026-12-30T00:00:00.000Z',
          lastVerdict: 'hit',
        },
      ],
    },
  ],
  isolatedObjects: [],
  questionNotes: [
    {
      noteId: 'note-1',
      category: 'question',
      body: '这里的机制是什么？',
      quote: '主动回忆通过练习巩固记忆。',
      physicalPage: 1,
      printedPage: '1',
      anchorKind: 'quote',
      createdAt: '2026-12-29T00:00:00.000Z',
    },
  ],
  synthesis: { bookScope: null, scopes: [] },
};

window.companionWrites = [];
const recordWrite = (name: string) => {
  window.companionWrites.push(name);
};
companionClient.listThreads = async () => ({ threads: [companionThread] });
companionClient.getThread = async () => ({ detail: companionDetail });
companionClient.getOverview = async () => companionOverview;
companionClient.createThread = async () => {
  recordWrite('createThread');
  return { detail: companionDetail };
};
companionClient.updateThread = async () => {
  recordWrite('updateThread');
  return { detail: companionDetail };
};
companionClient.deleteThread = async () => {
  recordWrite('deleteThread');
  return { deletedThreadId: companionThread.id };
};
companionClient.confirm = async () => {
  recordWrite('confirm');
  throw new Error('unexpected confirm');
};
companionClient.backtrack = async () => {
  recordWrite('backtrack');
  return { detail: companionDetail };
};
companionClient.turn = async () => {
  recordWrite('turn');
};
companionClient.cancel = async () => {
  recordWrite('cancel');
  return { canceled: false, requestId: null };
};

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

capabilitiesClient.getCapabilities = async () => {
  const base = makeCapabilities();
  return {
    ...base,
    features: {
      ...base.features,
      prep: { available: true, reason: null },
    },
  };
};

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
  archivedCheckpoints: [],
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
  window.companionWrites = [];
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
          bookId={book.id}
          chapters={[chapter]}
          viewportChapterId={chapter.id}
          currentPhysicalPage={1}
          readingMode="cognitive"
          isOffline={review}
          quietReason={review ? null : reason}
          onJumpToAnchor={noop}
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
