import { createRoot } from 'react-dom/client';
import '../src/styles/index.css';
import {
  DialogueDrawerProvider,
  useDialogueDrawer,
} from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { ZenPdfReaderView } from '../src/components/reader/ZenPdfReaderView.tsx';
import { ReviewPage } from '../src/components/ReviewPage.tsx';

const NOW = '2026-12-20T00:00:00.000Z';
const PAGES_SPEC = [
  { physicalPage: 1, printedPage: 'i', text: 'Preface page Roman i.' },
  { physicalPage: 2, printedPage: 'ii', text: 'Preface page Roman ii.' },
  { physicalPage: 3, printedPage: '1', text: 'Body page one retrieval.' },
  { physicalPage: 4, printedPage: '2', text: 'Body page two spacing.' },
  { physicalPage: 5, printedPage: '3', text: 'Body page three transfer.' },
] as const;

function anchorFor(page: number) {
  const spec = PAGES_SPEC[page - 1]!;
  return {
    kind: 'quote',
    physicalPage: spec.physicalPage,
    printedPage: spec.printedPage,
    layerType: 'native',
    startOffset: 0,
    endOffset: spec.text.length,
    quote: spec.text,
    contextBefore: '',
    contextAfter: '',
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pdfResponse(
  bytes: Uint8Array<ArrayBuffer>,
  headers: Headers | null,
): Response {
  const range = headers?.get('range') ?? null;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2]
        ? Math.min(Number(match[2]), bytes.length - 1)
        : bytes.length - 1;
      const slice = bytes.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-type': 'application/pdf',
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${bytes.length}`,
          'accept-ranges': 'bytes',
        },
      });
    }
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(bytes.length),
      'accept-ranges': 'bytes',
    },
  });
}

function ExternalDrawerTriggers() {
  const { show } = useDialogueDrawer();
  return (
    <div className="flex gap-2 p-4">
      <button
        type="button"
        data-open-thread="t-global-unbound"
        onClick={() => show({ kind: 'history', threadId: 't-global-unbound' })}
      >
        打开无书对话
      </button>
      <button
        type="button"
        data-open-thread="t-book-a"
        onClick={() => show({ kind: 'history', threadId: 't-book-a' })}
      >
        打开本书对话
      </button>
    </div>
  );
}

async function mountFixture(): Promise<void> {
  const mode = new URLSearchParams(location.search).get('mode') ?? 'reader';
  const pdfBytes =
    mode === 'reader'
      ? new Uint8Array(
          await (await fetch('/__inline-page-jump.pdf')).arrayBuffer(),
        )
      : new Uint8Array(0);

  const chapter = {
    id: 'ch-1',
    bookId: 'book-a',
    chapterIndex: 0,
    title: 'Chapter One',
    level: 1,
    startPhysicalPage: 1,
    endPhysicalPage: 5,
    startPrintedPage: 'i',
    endPrintedPage: '3',
    source: 'outline',
    confidence: 1,
    createdAt: NOW,
    sectionKind: 'content',
    kindSource: 'rule',
    kindConfidence: 1,
    kindDisagreement: false,
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: 5,
  };
  const book = {
    id: 'book-a',
    fileHash: 'hash-a',
    title: '页码跳转测试书',
    originalFilename: 'jump.pdf',
    fileSizeBytes: 2048,
    originalPdfPath: 'books/jump.pdf',
    readingMode: 'cognitive',
    subGenre: 'undecided',
    allowOutboundContent: true,
    readingGoal: null,
    pageCount: 5,
    importStatus: 'readable',
    deletedAt: null,
    purgeAfter: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const pages = PAGES_SPEC.map((spec) => ({
    bookId: 'book-a',
    physicalPage: spec.physicalPage,
    printedPage: spec.printedPage,
    layerType: 'native',
    canonicalText: spec.text,
    paragraphs: [],
    hasNativeText: true,
    charCount: spec.text.length,
    width: 600,
    height: 800,
    extractedAt: NOW,
  }));
  const progress = {
    bookId: 'book-a',
    currentPhysicalPage: 1,
    currentChapterId: 'ch-1',
    currentUnitId: null,
    lastStage: 'reading',
    scrollRatio: 0,
    zoom: 1,
    chapterStates: {},
    updatedAt: NOW,
    pausePoint: null,
  };
  const ok = { available: true, reason: null };
  const caps = {
    generatedAt: NOW,
    authMode: 'none',
    aiEnabled: true,
    features: {
      ocr: ok,
      prep: ok,
      checkpoint: ok,
      annotateClassify: ok,
      review: ok,
      freeChat: {
        ...ok,
        sub: {
          noteSearch: ok,
          webSearch: ok,
          semanticSearch: ok,
          pageControl: ok,
        },
      },
    },
    models: [
      {
        id: 'm1',
        providerId: 'p',
        providerKind: 'http',
        tier: 'standard',
        displayName: '模型一',
        available: true,
        reason: null,
      },
    ],
    limits: {
      dailyNew: 15,
      dailyTotal: 30,
      perBookRatio: 0.75,
      prepMaxParallel: 3,
    },
  };
  const a1 = anchorFor(1);
  const a3 = anchorFor(3);
  const a5 = anchorFor(5);
  const confirmedSummary = {
    eventId: 'ev-1',
    overallFeedback:
      '历史反馈（可回看 PDF 第 4 页 / 书页 002），以及 书页 003。',
    thought: null,
    results: [
      {
        objectId: 'o1',
        finalRating: 'hard',
        dueAt: null,
      },
    ],
    pointJudgments: [
      {
        objectId: 'o1',
        statement: '主动提取',
        verdict: 'partial',
        suggestedRating: 'hard',
        feedback: '部分命中，建议回看 PDF 第 4 页 / 书页 002。',
        verbatimCopyDetected: false,
        evidenceAnchors: [a3],
        evidenceSource: 'prepared',
      },
    ],
  };
  const checkpoints = [
    {
      questionId: 'q1',
      questionType: 'cluster_checkpoint',
      clusterId: 'cluster-1',
      clusterClaim: '主动提取与间隔复习',
      stale: false,
      status: 'answered',
      unitIds: ['unit-1'],
      startAnchor: a1,
      endAnchor: a5,
      stem: '请回忆核心机制，参考 PDF 第 4 页 / 书页 002。',
      coverageObjects: [
        {
          objectId: 'o1',
          statement: '主动提取',
          objectType: 'concept',
          status: 'candidate',
          anchors: [a3],
          lastVerdict: 'partial',
          lastRating: 'hard',
          dueAt: null,
        },
      ],
      hintLevel: 'concept',
      hintTrace: ['concept'],
      hintsReceived: [
        {
          level: 'concept',
          text: '历史提示：可回看 书页 003，跳过 `PDF 第 2 页` 与超界 PDF 第 99 页。',
          evidenceAnchors: [],
        },
      ],
      draftAnswerText: '',
      pendingVerdict: null,
      confirmedSummary,
      rescueExplanation: null,
      threads: [
        {
          id: 'ct-1',
          seq: 1,
          title: '记录 1',
          parentThreadId: null,
          forkedBeforeMessageId: null,
          isConfirmed: true,
          pendingVerdict: null,
          confirmedSummary,
          messages: [
            {
              id: 'cm-user',
              threadId: 'ct-1',
              role: 'user',
              intent: 'answer',
              content: '我的回答',
              thought: null,
              evidenceAnchors: [],
              learningEventId: 'ev-1',
              modelMeta: null,
              createdAt: NOW,
            },
            {
              id: 'cm-ai',
              threadId: 'ct-1',
              role: 'assistant',
              intent: 'verdict',
              content:
                '历史反馈（可回看 PDF 第 4 页 / 书页 002），以及 书页 003，跳过 `PDF 第 2 页` 与超界 PDF 第 99 页。',
              thought: null,
              evidenceAnchors: [],
              learningEventId: 'ev-1',
              modelMeta: null,
              createdAt: NOW,
            },
          ],
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      activeThreadId: 'ct-1',
      confirmedThreadId: 'ct-1',
    },
  ];
  const postReading = {
    bookId: 'book-a',
    chapterId: 'ch-1',
    prepared: false,
    mode: null,
    currentStep: 'select_mode',
    statuses: {
      free_recall: 'not_started',
      explain: 'not_started',
      apply: 'not_started',
      reclaim: 'not_started',
    },
    freeRecall: { draftAnswerText: '', pendingVerdict: null },
    explain: {
      targets: [],
      prompt: null,
      turns: [],
      summary: null,
      draftAnswerText: '',
    },
    apply: {
      goal: '',
      scenario: null,
      feedback: null,
      implementationIntention: null,
      draftAnswerText: '',
    },
    reclaim: { hasPreReadingGuesses: false, guesses: [], draftAnswerText: '' },
    consolidation: {
      verdictCounts: {
        hit: 0,
        partial: 0,
        missed: 0,
        skippedOrUnassessed: 0,
        disabled: 0,
      },
      clusters: [],
      objects: [],
      orphanedObjects: [],
      implementationIntention: null,
      completedMode: null,
    },
  };
  const bookThread = {
    id: 't-book-a',
    kind: 'free_chat',
    bookId: 'book-a',
    chapterId: null,
    title: '本书历史对话',
    scope: 'book',
    modelId: null,
    reasoningLevel: null,
    locked: false,
    openingTrace: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const unboundThread = {
    id: 't-global-unbound',
    kind: 'free_chat',
    bookId: null,
    chapterId: null,
    title: '无书全局对话',
    scope: 'library',
    modelId: null,
    reasoningLevel: null,
    locked: false,
    openingTrace: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const bookMessages = [
    {
      id: 'm-user',
      threadId: 't-book-a',
      role: 'user',
      content: '正文从哪页开始？',
      citations: [],
      jumpCards: [],
      webSources: [],
      createdAt: NOW,
    },
    {
      id: 'm-ai',
      threadId: 't-book-a',
      role: 'assistant',
      content:
        '请查看 PDF 第 3–5 页，或重点看 PDF 第 4 页 / 书页 002，不要跳 `PDF 第 2 页`。',
      citations: [],
      jumpCards: [
        {
          marker: '[B1]',
          bookId: 'book-a',
          bookTitle: '页码跳转测试书',
          chapterTitle: 'Chapter One',
          physicalPage: 3,
          printedPage: '1',
          excerpt: 'Body page one retrieval.',
          targetHashUrl: '#/books/book-a/read?page=3',
        },
      ],
      webSources: [],
      createdAt: NOW,
    },
  ];
  const unboundMessages = [
    {
      id: 'm-unbound-ai',
      threadId: 't-global-unbound',
      role: 'assistant',
      content: '通用讨论中提到 PDF 第 4 页 与 书页 002 不应渲染跳转按钮。',
      citations: [],
      jumpCards: [],
      webSources: [],
      createdAt: NOW,
    },
  ];
  const reviewSession = {
    id: 'rev-1',
    startedAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    current: {
      bookId: 'book-a',
      clusterId: null,
      questionId: 'q1',
      snapshot: {
        questionType: 'single_checkpoint',
        stem: '复习题面',
        answerPoints: [],
        coverageObjectIds: ['o1'],
        evidenceAnchors: [],
      },
      coverage: [
        {
          objectId: 'o1',
          isNew: false,
          stateVersion: 1,
          itemVersion: 1,
          statement: '主动提取',
          anchors: [a3],
        },
      ],
      leaseToken: 'lease',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      localDay: '2026-12-20',
    },
    stage: 'evidence',
    draft: {
      answerText: '回忆内容',
      judgments: [
        {
          objectId: 'o1',
          statement: '主动提取',
          verdict: 'missed',
          suggestedRating: 'again',
          feedback: '请回看 PDF 第 4 页（书页 002）以及 书页 003。',
          verbatimCopyDetected: false,
          evidenceAnchors: [a3],
          evidenceSource: 'prepared',
        },
      ],
      keywords: [],
      keywordAnswerText: '',
      keywordJudgments: [],
      evidence: [a3],
      variant: null,
      variantQuestionId: null,
      variantFallback: false,
      variantAnswerText: '',
      variantJudgments: [],
      ratings: [],
    },
  };

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const raw = request ? request.url : String(input);
    const url = new URL(raw, location.href);
    if (!url.pathname.startsWith('/v1/')) return nativeFetch(input, init);
    const path = url.pathname;
    if (path === '/v1/books/book-a/pdf') {
      return pdfResponse(
        pdfBytes,
        request ? request.headers : new Headers(init?.headers),
      );
    }
    if (path === '/v1/books/book-a') {
      return jsonResponse({ book, chapters: [chapter], latestJob: null });
    }
    if (path === '/v1/books/book-a/pages') {
      const layer = url.searchParams.get('layer') === 'ocr' ? 'ocr' : 'native';
      return jsonResponse({
        bookId: 'book-a',
        layerType: layer,
        pages: layer === 'ocr' ? [] : pages,
      });
    }
    if (path === '/v1/books/book-a/chapters') {
      return jsonResponse({ bookId: 'book-a', chapters: [chapter] });
    }
    if (path === '/v1/books/book-a/progress') {
      return jsonResponse({ progress });
    }
    if (path === '/v1/books/book-a/notes') {
      return jsonResponse({
        bookId: 'book-a',
        notes: [],
        relocatedCount: 0,
        needsReanchorCount: 0,
      });
    }
    if (path === '/v1/books/book-a/sessions/active') {
      return jsonResponse({ session: null });
    }
    if (path === '/v1/books/book-a/chapters/ch-1/pre-reading') {
      return jsonResponse({
        bookId: 'book-a',
        chapterId: 'ch-1',
        bookGoal: null,
        chapterGoal: null,
        preReadingStatus: 'not_started',
        questions: [],
      });
    }
    if (path === '/v1/books/book-a/chapters/ch-1/checkpoints') {
      return jsonResponse({ bookId: 'book-a', chapterId: 'ch-1', checkpoints });
    }
    if (path === '/v1/books/book-a/checkpoints/q1/threads') {
      return jsonResponse({ threads: [] });
    }
    if (path === '/v1/books/book-a/chapters/ch-1/post-reading') {
      return jsonResponse(postReading);
    }
    if (path === '/v1/books/book-a/prep') {
      return jsonResponse({
        bookId: 'book-a',
        prepStatus: 'completed',
        prepDenominatorLocked: false,
        activeL2Denominator: 1,
        sourceLanguage: 'en',
        qaLanguage: 'book',
        latestPrepJob: null,
        latestPrepMode: null,
        chapters: [],
      });
    }
    if (path === '/v1/capabilities') return jsonResponse(caps);
    if (path === '/v1/settings/cognitive') {
      return jsonResponse({
        aiEnabled: true,
        allowAnswerPaste: false,
        prepMaxParallel: 2,
        dailyNew: 15,
        dailyTotal: 30,
        perBookRatio: 0.75,
        updatedAt: NOW,
      });
    }
    if (path === '/v1/models') return jsonResponse({ models: [] });
    if (path === '/v1/models/routing-defaults') {
      return jsonResponse({ slots: [] });
    }
    if (path === '/v1/chat/threads') {
      return jsonResponse({ threads: [bookThread, unboundThread] });
    }
    if (path === '/v1/chat/threads/t-book-a') {
      return jsonResponse({ thread: bookThread, messages: bookMessages });
    }
    if (path === '/v1/chat/threads/t-global-unbound') {
      return jsonResponse({
        thread: unboundThread,
        messages: unboundMessages,
      });
    }
    if (path === '/v1/review/summary') {
      return jsonResponse({
        dueCount: 1,
        newCount: 0,
        groupCount: 1,
        backlogCount: 0,
        waitingCount: 0,
        unauthorizedCount: 0,
        remainingNew: 15,
        remainingTotal: 30,
      });
    }
    if (path === '/v1/review/sessions/active') {
      return jsonResponse({ session: reviewSession });
    }
    if (path === '/v1/review/upcoming') {
      return jsonResponse({
        localDay: '2026-12-20',
        total: 0,
        counts: { tomorrow: 0, next_7_days: 0, later: 0 },
        items: [],
      });
    }
    return jsonResponse({});
  };

  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root');
  createRoot(root).render(
    mode === 'review' ? (
      <DialogueDrawerProvider offline={false}>
        <ReviewPage isOffline={false} />
        <ExternalDrawerTriggers />
      </DialogueDrawerProvider>
    ) : (
      <DialogueDrawerProvider offline={false} bookId="book-a">
        <ZenPdfReaderView bookId="book-a" isOffline={false} />
      </DialogueDrawerProvider>
    ),
  );
}

void mountFixture();
