import { createRoot } from 'react-dom/client';
import '../src/styles/index.css';
import { DialogueDrawerProvider } from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { ZenPdfReaderView } from '../src/components/reader/ZenPdfReaderView.tsx';

const NOW = '2026-12-20T00:00:00.000Z';
const PAGE_TEXTS = [
  'Recall page one retrieval practice.',
  'Recall page two retrieval practice.',
  'Recall page three correction feedback.',
] as const;

function anchorFor(page: number) {
  const quote = PAGE_TEXTS[page - 1]!;
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset: 0,
    endOffset: quote.length,
    quote,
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

async function mountReaderLayoutFixture(): Promise<void> {
  const pdfFetch = await fetch('/__reader-layout-fixture.pdf');
  const pdfBytes = new Uint8Array(await pdfFetch.arrayBuffer());
  const a1 = anchorFor(1);
  const a2 = anchorFor(2);
  const a3 = anchorFor(3);

  const chapter = {
    id: 'ch-1',
    bookId: 'book-a',
    chapterIndex: 0,
    title: 'Chapter One',
    level: 1,
    startPhysicalPage: 1,
    endPhysicalPage: 3,
    startPrintedPage: '1',
    endPrintedPage: '3',
    source: 'outline',
    confidence: 1,
    createdAt: NOW,
    sectionKind: 'content',
    kindSource: 'rule',
    kindConfidence: 1,
    kindDisagreement: false,
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: 3,
  };
  const book = {
    id: 'book-a',
    fileHash: 'hash-a',
    title: '合成排版书',
    originalFilename: 'layout.pdf',
    fileSizeBytes: 2048,
    originalPdfPath: 'books/layout.pdf',
    readingMode: 'cognitive',
    subGenre: 'undecided',
    allowOutboundContent: true,
    readingGoal: null,
    pageCount: 3,
    importStatus: 'readable',
    deletedAt: null,
    purgeAfter: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const pages = PAGE_TEXTS.map((text, index) => ({
    bookId: 'book-a',
    physicalPage: index + 1,
    printedPage: String(index + 1),
    layerType: 'native',
    canonicalText: text,
    paragraphs: [],
    hasNativeText: true,
    charCount: text.length,
    width: 600,
    height: 800,
    extractedAt: NOW,
  }));
  const progress = {
    bookId: 'book-a',
    currentPhysicalPage: 2,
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
  const coverage = (
    objectId: string,
    statement: string,
    anchors: readonly unknown[],
  ) => [
    {
      objectId,
      statement,
      objectType: 'concept',
      status: 'candidate',
      anchors,
      lastVerdict: null,
      lastRating: null,
      dueAt: null,
    },
  ];
  const checkpoints = [
    {
      questionId: 'q1',
      questionType: 'cluster_checkpoint',
      clusterId: 'cluster-1',
      clusterClaim: '主动回忆能巩固记忆。',
      stale: false,
      status: 'not_reached',
      unitIds: ['unit-1', 'unit-2'],
      startAnchor: a1,
      endAnchor: a2,
      stem: '如何巩固记忆？',
      coverageObjects: coverage('o1', '主动回忆', [a1]),
      hintLevel: 'none',
      hintTrace: [],
      hintsReceived: [],
      draftAnswerText: '',
      pendingVerdict: null,
      confirmedSummary: null,
      rescueExplanation: null,
    },
    {
      questionId: 'q2',
      questionType: 'cluster_checkpoint',
      clusterId: 'cluster-2',
      clusterClaim: '提取后的反馈帮助纠错。',
      stale: false,
      status: 'not_reached',
      unitIds: ['unit-3'],
      startAnchor: a3,
      endAnchor: a3,
      stem: '如何纠正错误？',
      coverageObjects: coverage('o2', '及时反馈', [a3]),
      hintLevel: 'none',
      hintTrace: [],
      hintsReceived: [],
      draftAnswerText: '',
      pendingVerdict: null,
      confirmedSummary: null,
      rescueExplanation: null,
    },
  ];
  const postReading = {
    bookId: 'book-a',
    chapterId: 'ch-1',
    prepared: false,
    checkpointCoverage: 0,
    mode: null,
    currentStep: 'select_mode',
    statuses: {
      free_recall: 'not_started',
      explain: 'not_started',
      apply: 'not_started',
      reclaim: 'not_started',
    },
    freeRecall: {
      draftAnswerText: '',
      pendingVerdict: null,
      plan: {
        mode: 'full',
        checkpointCoverage: 0,
        remediationTargets: [],
        skeletonClaims: [],
      },
    },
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
    reclaim: {
      required: false,
      autoSkipped: true,
      stance: null,
      questions: [],
      hasPreReadingGuesses: false,
      guesses: [],
      draftAnswerText: '',
    },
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

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const raw = request ? request.url : String(input);
    const url = new URL(raw, location.href);
    if (!url.pathname.startsWith('/v1/')) return nativeFetch(input, init);
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    if (path === '/v1/books/book-a/pdf') {
      const headers = request ? request.headers : new Headers(init?.headers);
      return pdfResponse(pdfBytes, headers);
    }
    if (path === '/v1/books/book-a' && method === 'GET') {
      return jsonResponse({ book, chapters: [chapter], latestJob: null });
    }
    if (path === '/v1/books/book-a/pages' && method === 'GET') {
      const layer = url.searchParams.get('layer') === 'ocr' ? 'ocr' : 'native';
      return jsonResponse({
        bookId: 'book-a',
        layerType: layer,
        pages: layer === 'ocr' ? [] : pages,
      });
    }
    if (path === '/v1/books/book-a/chapters' && method === 'GET') {
      return jsonResponse({ bookId: 'book-a', chapters: [chapter] });
    }
    if (path === '/v1/books/book-a/progress') {
      return jsonResponse({ progress });
    }
    if (path === '/v1/books/book-a/notes' && method === 'GET') {
      return jsonResponse({
        bookId: 'book-a',
        notes: [],
        relocatedCount: 0,
        needsReanchorCount: 0,
      });
    }
    if (path === '/v1/books/book-a/sessions/active' && method === 'GET') {
      return jsonResponse({ session: null });
    }
    if (
      path === '/v1/books/book-a/chapters/ch-1/pre-reading' &&
      method === 'GET'
    ) {
      return jsonResponse({
        bookId: 'book-a',
        chapterId: 'ch-1',
        bookGoal: null,
        chapterGoal: null,
        preReadingStatus: 'not_started',
        questions: [],
      });
    }
    if (
      path === '/v1/books/book-a/chapters/ch-1/checkpoints' &&
      method === 'GET'
    ) {
      return jsonResponse({ bookId: 'book-a', chapterId: 'ch-1', checkpoints });
    }
    if (
      path === '/v1/books/book-a/chapters/ch-1/post-reading' &&
      method === 'GET'
    ) {
      return jsonResponse(postReading);
    }
    if (path === '/v1/books/book-a/companion/threads' && method === 'GET') {
      return jsonResponse({ threads: [] });
    }
    if (path === '/v1/books/book-a/prep' && method === 'GET') {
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
    if (path === '/v1/capabilities' && method === 'GET') {
      return jsonResponse(caps);
    }
    if (path === '/v1/settings/cognitive' && method === 'GET') {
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
    if (path === '/v1/models' && method === 'GET') {
      return jsonResponse({ models: [] });
    }
    if (path === '/v1/models/routing-defaults' && method === 'GET') {
      return jsonResponse({ slots: [] });
    }
    if (path === '/v1/chat/threads' && method === 'GET') {
      return jsonResponse({ threads: [] });
    }
    return jsonResponse({});
  };

  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root element for reader layout fixture');
  createRoot(root).render(
    <DialogueDrawerProvider offline={false} bookId="book-a">
      <ZenPdfReaderView bookId="book-a" isOffline={false} />
    </DialogueDrawerProvider>,
  );
}

void mountReaderLayoutFixture();
