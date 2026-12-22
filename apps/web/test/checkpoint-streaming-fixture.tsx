import { createRoot } from 'react-dom/client';
import '../src/styles/index.css';
import {
  buildChapterCheckpointsRoute,
  buildCheckpointConfirmRoute,
  buildCheckpointDraftRoute,
  buildCheckpointSubmitRoute,
  type CapabilitiesResponse,
  type ChapterCheckpointsResponse,
  type CheckpointItemView,
  type CheckpointStreamEvent,
  type ConfirmCheckpointResponse,
} from '@qiandu/shared';
import { CheckpointPanel } from '../src/components/reader/CheckpointPanel.tsx';
import { useChapterCheckpoints } from '../src/components/reader/useChapterCheckpoints.ts';

const NOW = '2026-12-21T00:00:00.000Z';
const BOOK_ID = 'book-a';
const CHAPTER_ID = 'ch-1';
const STORAGE_KEY = 'qiandu-checkpoint-streaming-server';

const ok = { available: true, reason: null } as const;
const caps: CapabilitiesResponse = {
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
      id: 'model-1',
      providerId: 'provider-1',
      providerKind: 'http',
      tier: 'standard',
      displayName: '合成判定模型',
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

const catalogModel = {
  id: 'model-1',
  providerId: 'provider-1',
  providerKind: 'http',
  providerDisplayName: '合成接入点',
  providerSortOrder: 0,
  modelId: 'synth-model',
  displayName: '合成判定模型',
  protocol: 'openai-chat',
  effectiveProtocol: 'openai-chat',
  tier: 'standard',
  contextWindow: 128_000,
  maxOutput: 8_192,
  inputModalities: ['text'],
  reasoningLevels: ['low', 'medium', 'high'],
  capabilitySource: 'synced',
  unitPrice: null,
  enabled: true,
  sortOrder: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const initialItem: CheckpointItemView = {
  questionId: 'q1',
  questionType: 'cluster_checkpoint',
  clusterId: 'cluster-1',
  clusterClaim: '用自己的话解释，记忆更牢。',
  stale: false,
  status: 'previewing',
  unitIds: ['unit-1'],
  startAnchor: null,
  endAnchor: null,
  stem: '为什么用自己的话复述有助于记忆？',
  coverageObjects: [
    {
      objectId: 'o1',
      statement: '主动提取能巩固记忆',
      objectType: 'concept',
      status: 'candidate',
      anchors: [],
      lastVerdict: null,
      lastRating: null,
      dueAt: null,
    },
  ],
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: '初始草稿',
  pendingVerdict: null,
  confirmedSummary: null,
  rescueExplanation: null,
  threads: [],
  activeThreadId: null,
  confirmedThreadId: null,
};

function loadServerState(): CheckpointItemView {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as CheckpointItemView;
  } catch {
    // Ignore synthetic storage failures and start from the baseline item.
  }
  return structuredClone(initialItem);
}

let serverState = loadServerState();

function persistServerState(next: CheckpointItemView): void {
  serverState = next;
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface SubmitHandle {
  readonly body: { readonly answerText?: string } & Record<string, unknown>;
  readonly raw: string[];
  readonly emit: (event: CheckpointStreamEvent) => void;
  readonly close: () => void;
  readonly fail: (error?: unknown) => void;
  readonly state: () => 'open' | 'closed' | 'errored';
  readonly aborted: () => boolean;
}

interface Harness {
  readonly requests: Array<{
    readonly url: string;
    readonly method: string;
    readonly body: unknown;
  }>;
  readonly submits: SubmitHandle[];
  readonly confirmRequests: unknown[];
  aborted: number;
  readonly server: () => CheckpointItemView;
}

declare global {
  interface Window {
    harness: Harness;
  }
}

function createSubmitHandle(
  init: RequestInit,
  body: SubmitHandle['body'],
): Response {
  const encoder = new TextEncoder();
  let state: 'open' | 'closed' | 'errored' = 'open';
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let wasAborted = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      state = 'closed';
    },
  });
  const raw: string[] = [];
  const handle: SubmitHandle = {
    body,
    raw,
    state: () => state,
    aborted: () => wasAborted,
    emit(event) {
      if (state !== 'open')
        throw new Error('Synthetic SSE stream is not open.');
      const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      raw.push(frame);
      if (event.type === 'done') {
        persistServerState({
          ...serverState,
          status: 'answering',
          draftAnswerText: body.answerText ?? serverState.draftAnswerText,
          pendingVerdict: event.verdict,
          confirmedSummary: null,
        });
      }
      streamController.enqueue(encoder.encode(frame));
    },
    close() {
      if (state !== 'open') return;
      state = 'closed';
      streamController.close();
    },
    fail(error?: unknown) {
      if (state !== 'open') return;
      state = 'errored';
      streamController.error(
        error ?? new TypeError('Synthetic network failure.'),
      );
    },
  };
  init.signal?.addEventListener(
    'abort',
    () => {
      wasAborted = true;
      window.harness.aborted += 1;
      handle.fail(
        init.signal?.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      );
    },
    { once: true },
  );
  window.harness.submits.push(handle);
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

const nativeFetch = window.fetch.bind(window);
const harness: Harness = {
  requests: [],
  submits: [],
  confirmRequests: [],
  aborted: 0,
  server: () => structuredClone(serverState),
};
window.harness = harness;

window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const path = new URL(url, location.href).pathname;
  const method = (init.method ?? 'GET').toUpperCase();
  let body: Record<string, unknown> = {};
  if (typeof init.body === 'string') {
    try {
      body = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      body = { raw: init.body };
    }
  }
  harness.requests.push({ url: path, method, body });

  if (method === 'GET' && path === '/v1/models') {
    return jsonResponse({ models: [catalogModel] });
  }
  if (method === 'GET' && path === '/v1/models/routing-defaults') {
    return jsonResponse({
      slots: [
        {
          tier: 'standard',
          catalogModelId: 'model-1',
          missingBoundModelId: null,
          reasoningLevel: 'medium',
          updatedAt: NOW,
        },
      ],
    });
  }
  if (
    method === 'GET' &&
    path === buildChapterCheckpointsRoute(BOOK_ID, CHAPTER_ID)
  ) {
    const response: ChapterCheckpointsResponse = {
      bookId: BOOK_ID,
      chapterId: CHAPTER_ID,
      checkpoints: [serverState],
    };
    return jsonResponse(response);
  }
  if (method === 'POST' && path === buildCheckpointDraftRoute(BOOK_ID, 'q1')) {
    return jsonResponse(serverState);
  }
  if (method === 'POST' && path === buildCheckpointSubmitRoute(BOOK_ID, 'q1')) {
    return createSubmitHandle(
      init,
      body as { readonly answerText?: string } & Record<string, unknown>,
    );
  }
  if (
    method === 'POST' &&
    path === buildCheckpointConfirmRoute(BOOK_ID, 'q1')
  ) {
    harness.confirmRequests.push(body);
    const verdict = serverState.pendingVerdict;
    if (!verdict) {
      return jsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
    }
    const results: ConfirmCheckpointResponse['results'] =
      verdict.pointJudgments.map((point) => ({
        objectId: point.objectId,
        finalStatus: 'judged',
        finalRating: point.suggestedRating,
        ratingSource: 'user_confirmed',
        dueAt: '2026-12-24T00:00:00.000Z',
        masteryScore: 72,
        masteryColor: 'yellow',
        stateWrite: false,
      }));
    const response: ConfirmCheckpointResponse = {
      eventId: verdict.eventId,
      idempotentReplay: false,
      confirmedAt: NOW,
      results,
    };
    persistServerState({
      ...serverState,
      status: 'answered',
      draftAnswerText: '',
      pendingVerdict: null,
      confirmedSummary: {
        eventId: verdict.eventId,
        confirmedAt: NOW,
        stateWrite: false,
        finalRating: null,
        thought: verdict.thought ?? null,
        pointJudgments: verdict.pointJudgments.map(
          ({ objectId, statement, verdict: pointVerdict }) => ({
            objectId,
            statement,
            verdict: pointVerdict,
          }),
        ),
        results,
      },
    });
    return jsonResponse(response);
  }
  return nativeFetch(input, init);
};

function Fixture() {
  const checkpoints = useChapterCheckpoints({
    bookId: BOOK_ID,
    chapterId: CHAPTER_ID,
    sessionId: 'session-1',
    allowed: true,
    capabilities: caps,
    page: 1,
    onRecover: () => undefined,
  });
  const item = checkpoints.selected ?? checkpoints.items[0];
  if (!item) {
    return (
      <output data-checkpoints-ready="false">
        {checkpoints.loading ? '加载中' : checkpoints.failure || '暂无检查点'}
      </output>
    );
  }
  return (
    <div data-checkpoints-ready="true">
      <CheckpointPanel
        controller={checkpoints}
        item={item}
        allowPaste
        onJump={() => undefined}
        onClose={() => undefined}
      />
    </div>
  );
}

createRoot(document.querySelector<HTMLElement>('#root')!).render(<Fixture />);
