import { createRoot } from 'react-dom/client';
import '../src/styles/index.css';
import {
  buildChapterCheckpointsRoute,
  buildCheckpointConfirmRoute,
  buildCheckpointCreateThreadRoute,
  buildCheckpointDraftRoute,
  buildCheckpointFollowupRoute,
  buildCheckpointPreviewAdjustRoute,
  buildCheckpointSubmitRoute,
  type CapabilitiesResponse,
  type ChapterCheckpointsResponse,
  type CheckpointItemView,
  type CheckpointMessageRecord,
  type CheckpointPointResult,
  type CheckpointThreadView,
  type ConfirmCheckpointResponse,
  type ConfirmedCheckpointSummary,
  type PendingCheckpointVerdict,
} from '@qiandu/shared';
import { CheckpointPanel } from '../src/components/reader/CheckpointPanel.tsx';
import { useChapterCheckpoints } from '../src/components/reader/useChapterCheckpoints.ts';

const BOOK_ID = 'book-a';
const CHAPTER_ID = 'ch-1';
const NOW = '2026-12-21T00:00:00.000Z';
const STORAGE_KEY = 'qiandu-checkpoint-multi-thread-server';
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
  contextWindow: 128000,
  maxOutput: 8192,
  inputModalities: ['text'],
  reasoningLevels: ['low', 'medium', 'high'],
  capabilitySource: 'synced',
  unitPrice: null,
  enabled: true,
  sortOrder: 0,
  createdAt: NOW,
  updatedAt: NOW,
};
const sourceQuote = '主动提取能巩固记忆。';
const anchor = {
  kind: 'quote' as const,
  physicalPage: 1,
  printedPage: '1',
  layerType: 'native' as const,
  quote: sourceQuote,
  startOffset: 0,
  endOffset: sourceQuote.length,
  contextBefore: '',
  contextAfter: '',
};
const coverage = [
  {
    objectId: 'o1',
    statement: '主动提取能巩固记忆',
    objectType: 'concept' as const,
    status: 'candidate' as const,
    anchors: [anchor],
    lastVerdict: null,
    lastRating: null,
    dueAt: null,
  },
  {
    objectId: 'o2',
    statement: '反馈有助于纠错',
    objectType: 'concept' as const,
    status: 'candidate' as const,
    anchors: [anchor],
    lastVerdict: null,
    lastRating: null,
    dueAt: null,
  },
];
const initialItem: CheckpointItemView = {
  questionId: 'q1',
  questionType: 'cluster_checkpoint',
  clusterId: 'cluster-1',
  clusterClaim: '用自己的话解释，记忆更牢。',
  stale: false,
  status: 'previewing',
  unitIds: ['unit-1'],
  startAnchor: anchor,
  endAnchor: anchor,
  stem: '如何巩固记忆？',
  coverageObjects: coverage,
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: '',
  pendingVerdict: null,
  confirmedSummary: null,
  rescueExplanation: null,
  threads: [],
  activeThreadId: null,
  confirmedThreadId: null,
};

interface StoredEvent {
  verdict: PendingCheckpointVerdict;
  confirmed: boolean;
}
interface ServerState {
  item: CheckpointItemView;
  events: Record<string, StoredEvent>;
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function loadState(): ServerState {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as ServerState;
  } catch {
    // Fall back to a clean fixture state.
  }
  return { item: clone(initialItem), events: {} };
}
const state = loadState();
let tick = 0;
function stamp() {
  tick += 1;
  return new Date(Date.UTC(2026, 11, 21, 0, 0, tick)).toISOString();
}
function newId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}
function persist() {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota failures in the synthetic fixture.
  }
}
function currentItem(): CheckpointItemView {
  return clone(state.item);
}
function listResponse(): ChapterCheckpointsResponse {
  return {
    bookId: BOOK_ID,
    chapterId: CHAPTER_ID,
    checkpoints: [currentItem()],
  };
}
function threadHasVerdict(thread: CheckpointThreadView) {
  return (
    !!thread.pendingVerdict ||
    thread.isConfirmed ||
    thread.messages.some(
      (message) =>
        message.role === 'assistant' && message.intent === 'grade_feedback',
    )
  );
}
function syncItem(overrides: Partial<CheckpointItemView> = {}) {
  const threads = state.item.threads;
  const confirmed = [...threads].reverse().find((thread) => thread.isConfirmed);
  const active = threads.find(
    (thread) => thread.id === state.item.activeThreadId,
  );
  const pending = confirmed ? null : (active?.pendingVerdict ?? null);
  state.item = {
    ...state.item,
    ...overrides,
    threads,
    confirmedThreadId: confirmed?.id ?? null,
    confirmedSummary: confirmed?.confirmedSummary ?? null,
    pendingVerdict: pending,
    status: confirmed ? 'answered' : pending ? 'answering' : 'previewing',
    draftAnswerText: confirmed ? '' : state.item.draftAnswerText,
  };
  persist();
}
function errorResponse(status: number, code: string, message: string) {
  return new Response(
    JSON.stringify({ error: { code, message, retryable: false } }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}
function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
function makeResults(
  verdict: PendingCheckpointVerdict,
  adjustments: Record<string, string> = {},
  downgradeAll = false,
): CheckpointPointResult[] {
  return verdict.pointJudgments.map((point) => {
    const action =
      adjustments[point.objectId] ??
      (downgradeAll ? 'downgrade_one' : 'accept');
    if (action === 'disable') {
      return {
        objectId: point.objectId,
        finalStatus: 'disabled' as const,
        finalRating: null,
        ratingSource: null,
        dueAt: null,
        masteryScore: null,
        masteryColor: 'gray' as const,
        stateWrite: false,
      };
    }
    const finalRating =
      action === 'downgrade_one'
        ? point.suggestedRating === 'good'
          ? 'hard'
          : 'again'
        : point.suggestedRating;
    return {
      objectId: point.objectId,
      finalStatus: 'judged' as const,
      finalRating,
      ratingSource:
        action === 'downgrade_one'
          ? ('user_downgraded' as const)
          : ('user_confirmed' as const),
      dueAt:
        finalRating === 'hard'
          ? '2026-12-22T00:00:00.000Z'
          : '2026-12-24T00:00:00.000Z',
      masteryScore: 82,
      masteryColor: 'green' as const,
      stateWrite: true,
    };
  });
}
function makeVerdict(
  eventId: string,
  answerText: string,
): PendingCheckpointVerdict {
  const results = makeResults({
    eventId,
    modelUsed: 'synth-model',
    providerName: '合成提供方',
    reasoningLevel: 'medium',
    wholeSuggestedRating: 'good',
    overallFeedback: '',
    pointJudgments: coverage.map((object, index) => ({
      objectId: object.objectId,
      statement: object.statement,
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      feedback: `第 ${index + 1} 点要点清晰。`,
      verbatimCopyDetected: false,
      evidenceAnchors: [anchor],
      evidenceSource: 'model' as const,
    })),
    previewDueByObjectId: {},
  });
  return {
    eventId,
    modelUsed: 'synth-model',
    providerName: '合成提供方',
    reasoningLevel: 'medium',
    thought: '逐点核对回答与原文，再整理判定。',
    wholeSuggestedRating: 'good',
    overallFeedback: `整体反馈：${answerText} 抓住了要点。`,
    pointJudgments: coverage.map((object, index) => ({
      objectId: object.objectId,
      statement: object.statement,
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      feedback: `第 ${index + 1} 点要点清晰。`,
      verbatimCopyDetected: false,
      evidenceAnchors: [anchor],
      evidenceSource: 'model' as const,
    })),
    previewDueByObjectId: {
      o1: '2026-12-24T00:00:00.000Z',
      o2: '2026-12-24T00:00:00.000Z',
    },
    previewResults: results,
  };
}

interface StreamHandle {
  readonly kind: 'submit' | 'followup';
  readonly body: Record<string, unknown>;
  readonly emit: (event: unknown) => void;
  readonly close: () => void;
  readonly fail: (error?: unknown) => void;
  readonly complete: () => void;
  readonly aborted: () => boolean;
}
interface MultiThreadHarness {
  readonly requests: Array<{
    url: string;
    method: string;
    body: Record<string, unknown>;
  }>;
  readonly submits: StreamHandle[];
  readonly followups: StreamHandle[];
  readonly confirmRequests: Array<Record<string, unknown>>;
  readonly previewRequests: Array<Record<string, unknown>>;
  readonly createdThreadIds: string[];
  readonly deletedThreadIds: string[];
  readonly backtrackRequests: Array<Record<string, unknown>>;
  aborted: number;
  readonly state: () => CheckpointItemView;
}
declare global {
  interface Window {
    multiThreadHarness: MultiThreadHarness;
  }
}
function createStream(
  init: RequestInit,
  body: Record<string, unknown>,
  kind: 'submit' | 'followup',
): Response {
  const encoder = new TextEncoder();
  let streamState: 'open' | 'closed' | 'errored' = 'open';
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wasAborted = false;
  const stream = new ReadableStream<Uint8Array>({
    start(control) {
      controller = control;
    },
    cancel() {
      streamState = 'closed';
    },
  });
  function rawEmit(event: unknown) {
    if (streamState !== 'open') return;
    const payload = event as { type: string };
    controller.enqueue(
      encoder.encode(
        `event: ${payload.type}\ndata: ${JSON.stringify(event)}\n\n`,
      ),
    );
  }
  function close() {
    if (streamState !== 'open') return;
    streamState = 'closed';
    controller.close();
  }
  function completeSubmit() {
    const answerText = String(body.answerText ?? '');
    let threadId = body.threadId ? String(body.threadId) : undefined;
    let threads = state.item.threads;
    if (!threadId) {
      const seq =
        threads.reduce((max, thread) => Math.max(max, thread.seq), 0) + 1;
      threadId = newId('thread');
      const created: CheckpointThreadView = {
        id: threadId,
        seq,
        title: `对话 ${seq}`,
        parentThreadId: null,
        forkedBeforeMessageId: null,
        isConfirmed: false,
        pendingVerdict: null,
        confirmedSummary: null,
        messages: [],
        createdAt: stamp(),
        updatedAt: stamp(),
      };
      threads = [...threads, created];
    }
    const thread = threads.find((entry) => entry.id === threadId)!;
    const regrade =
      body.mode === 'supplement_regrade' || threadHasVerdict(thread);
    const eventId = newId('event');
    const verdict = makeVerdict(eventId, answerText);
    const now = stamp();
    const userMessage: CheckpointMessageRecord = {
      id: newId('msg'),
      threadId: thread.id,
      role: 'user',
      intent: regrade ? 'supplement_regrade' : 'answer',
      content: answerText,
      thought: null,
      evidenceAnchors: [],
      learningEventId: null,
      modelMeta: null,
      createdAt: now,
    };
    const assistantMessage: CheckpointMessageRecord = {
      id: newId('msg'),
      threadId: thread.id,
      role: 'assistant',
      intent: 'grade_feedback',
      content: verdict.overallFeedback,
      thought: verdict.thought ?? null,
      evidenceAnchors: [anchor],
      learningEventId: eventId,
      modelMeta: {
        modelUsed: verdict.modelUsed,
        providerName: verdict.providerName,
        reasoningLevel: verdict.reasoningLevel,
      },
      createdAt: now,
    };
    const updatedThread: CheckpointThreadView = {
      ...thread,
      pendingVerdict: verdict,
      messages: [...thread.messages, userMessage, assistantMessage],
      updatedAt: now,
    };
    state.events[eventId] = { verdict: clone(verdict), confirmed: false };
    state.item = {
      ...state.item,
      threads: threads.map((entry) =>
        entry.id === updatedThread.id ? updatedThread : entry,
      ),
      activeThreadId: updatedThread.id,
    };
    syncItem();
    rawEmit({
      type: 'done',
      verdict,
      threadId: updatedThread.id,
      thread: clone(updatedThread),
      messages: [userMessage, assistantMessage],
    });
    close();
  }
  function completeFollowup() {
    const threadId = String(body.threadId ?? '');
    const question = String(body.question ?? '');
    const thread = state.item.threads.find((entry) => entry.id === threadId);
    if (!thread) return;
    const now = stamp();
    const userMessage: CheckpointMessageRecord = {
      id: newId('msg'),
      threadId,
      role: 'user',
      intent: 'followup',
      content: question,
      thought: null,
      evidenceAnchors: [],
      learningEventId: null,
      modelMeta: null,
      createdAt: now,
    };
    const assistantMessage: CheckpointMessageRecord = {
      id: newId('msg'),
      threadId,
      role: 'assistant',
      intent: 'tutor_reply',
      content: `追问回答：${question}（p. 1）`,
      thought: '先解释提取机制。',
      evidenceAnchors: [anchor],
      learningEventId: null,
      modelMeta: {
        modelUsed: 'synth-model',
        providerName: '合成提供方',
        reasoningLevel: 'medium',
      },
      createdAt: now,
    };
    const updatedThread: CheckpointThreadView = {
      ...thread,
      messages: [...thread.messages, userMessage, assistantMessage],
      updatedAt: now,
    };
    state.item = {
      ...state.item,
      threads: state.item.threads.map((entry) =>
        entry.id === threadId ? updatedThread : entry,
      ),
      activeThreadId: threadId,
    };
    syncItem();
    rawEmit({
      type: 'done',
      threadId,
      thread: clone(updatedThread),
      userMessage,
      assistantMessage,
    });
    close();
  }
  const handle: StreamHandle = {
    kind,
    body,
    aborted: () => wasAborted,
    emit(event) {
      if (streamState !== 'open') return;
      if ((event as { type?: string }).type === 'done') {
        if (kind === 'submit' && 'verdict' in (event as object)) {
          completeSubmit();
          return;
        }
        if (kind === 'followup' && 'userMessage' in (event as object)) {
          completeFollowup();
          return;
        }
      }
      rawEmit(event);
    },
    close,
    fail(error) {
      if (streamState !== 'open') return;
      streamState = 'errored';
      controller.error(error ?? new TypeError('Synthetic network failure.'));
    },
    complete() {
      if (streamState !== 'open') return;
      if (kind === 'submit') completeSubmit();
      else completeFollowup();
    },
  };
  init.signal?.addEventListener(
    'abort',
    () => {
      wasAborted = true;
      window.multiThreadHarness.aborted += 1;
      handle.fail(
        init.signal?.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      );
    },
    { once: true },
  );
  if (kind === 'submit') window.multiThreadHarness.submits.push(handle);
  else window.multiThreadHarness.followups.push(handle);
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}
const nativeFetch = window.fetch.bind(window);
const harness: MultiThreadHarness = {
  requests: [],
  submits: [],
  followups: [],
  confirmRequests: [],
  previewRequests: [],
  createdThreadIds: [],
  deletedThreadIds: [],
  backtrackRequests: [],
  aborted: 0,
  state: () => currentItem(),
};
window.multiThreadHarness = harness;

function confirmThread(body: Record<string, unknown>) {
  harness.confirmRequests.push(clone(body));
  const eventId = String(body.eventId ?? '');
  const stored = state.events[eventId];
  if (!stored) return errorResponse(404, 'NOT_FOUND', 'Missing verdict.');
  const verdict = stored.verdict;
  if (state.item.confirmedSummary && body.updateConfirmed !== true)
    return errorResponse(
      409,
      'SUBMISSION_CONFLICT',
      'Checkpoint already has a confirmed judgment; resubmit with updateConfirmed: true to update.',
    );
  const results = makeResults(
    verdict,
    (body.adjustments as Record<string, string> | undefined) ?? {},
    body.downgradeAll === true,
  );
  const confirmedAt = stamp();
  const summary: ConfirmedCheckpointSummary = {
    eventId,
    confirmedAt,
    stateWrite: results.some((result) => result.stateWrite),
    finalRating: 'hard',
    thought: verdict.thought ?? null,
    pointJudgments: verdict.pointJudgments.map((point) => ({
      objectId: point.objectId,
      statement: point.statement,
      verdict: point.verdict,
    })),
    results,
  };
  // Mirrors the server: an explicit threadId that references the event owns
  // the confirmation; otherwise the first referencing thread does.
  const references = (thread: CheckpointThreadView) =>
    thread.pendingVerdict?.eventId === eventId ||
    thread.messages.some((message) => message.learningEventId === eventId);
  const target =
    state.item.threads.find(
      (thread) => thread.id === body.threadId && references(thread),
    ) ??
    state.item.threads.find(references) ??
    state.item.threads.find(
      (thread) => thread.id === state.item.activeThreadId,
    );
  if (!target) return errorResponse(409, 'SUBMISSION_CONFLICT', 'No thread.');
  stored.confirmed = true;
  const threads = state.item.threads.map((thread) =>
    thread.id === target.id
      ? {
          ...thread,
          isConfirmed: true,
          pendingVerdict: null,
          confirmedSummary: summary,
          updatedAt: confirmedAt,
        }
      : {
          ...thread,
          isConfirmed: false,
          confirmedSummary: null,
          pendingVerdict:
            thread.pendingVerdict?.eventId === eventId
              ? null
              : thread.pendingVerdict,
        },
  );
  state.item = {
    ...state.item,
    threads,
    activeThreadId: target.id,
    confirmedThreadId: target.id,
    confirmedSummary: summary,
    pendingVerdict: null,
    status: 'answered',
    draftAnswerText: '',
  };
  syncItem();
  const response: ConfirmCheckpointResponse = {
    eventId,
    idempotentReplay: false,
    confirmedAt,
    results,
    confirmedThreadId: target.id,
  };
  return jsonResponse(response);
}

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
      body = {};
    }
  }
  harness.requests.push({ url: path, method, body: clone(body) });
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
  )
    return jsonResponse(listResponse());
  if (method === 'POST' && path === buildCheckpointDraftRoute(BOOK_ID, 'q1'))
    return jsonResponse(currentItem());
  if (
    method === 'POST' &&
    path === buildCheckpointCreateThreadRoute(BOOK_ID, 'q1')
  ) {
    const seq =
      state.item.threads.reduce((max, thread) => Math.max(max, thread.seq), 0) +
      1;
    const now = stamp();
    const thread: CheckpointThreadView = {
      id: newId('thread'),
      seq,
      title: `对话 ${seq}`,
      parentThreadId: null,
      forkedBeforeMessageId: null,
      isConfirmed: false,
      pendingVerdict: null,
      confirmedSummary: null,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    harness.createdThreadIds.push(thread.id);
    state.item = {
      ...state.item,
      threads: [...state.item.threads, thread],
      activeThreadId: thread.id,
    };
    syncItem();
    return jsonResponse({
      checkpoint: currentItem(),
      threadId: thread.id,
      thread: clone(thread),
    });
  }
  if (
    method === 'DELETE' &&
    path.startsWith('/v1/books/book-a/checkpoints/q1/threads/')
  ) {
    const threadId = decodeURIComponent(path.split('/').pop() ?? '');
    const thread = state.item.threads.find((entry) => entry.id === threadId);
    if (!thread) return errorResponse(404, 'NOT_FOUND', 'Missing thread.');
    if (thread.isConfirmed)
      return errorResponse(
        409,
        'SUBMISSION_CONFLICT',
        'Confirmed checkpoint thread cannot be deleted.',
      );
    harness.deletedThreadIds.push(threadId);
    const remaining = state.item.threads.filter(
      (entry) => entry.id !== threadId,
    );
    let nextActive = state.item.activeThreadId;
    if (nextActive === threadId)
      nextActive =
        [...remaining].sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) ||
            right.seq - left.seq,
        )[0]?.id ?? null;
    state.item = {
      ...state.item,
      threads: remaining,
      activeThreadId: nextActive,
    };
    syncItem();
    return jsonResponse({
      checkpoint: currentItem(),
      activeThreadId: state.item.activeThreadId,
    });
  }
  if (
    method === 'POST' &&
    path.startsWith('/v1/books/book-a/checkpoints/q1/threads/') &&
    path.endsWith('/backtrack')
  ) {
    const parts = path.split('/');
    const threadId = decodeURIComponent(parts.at(-2) ?? '');
    const thread = state.item.threads.find((entry) => entry.id === threadId);
    if (!thread) return errorResponse(404, 'NOT_FOUND', 'Missing thread.');
    const messageId = String(body.messageId ?? '');
    const index = thread.messages.findIndex(
      (message) => message.id === messageId,
    );
    if (index < 0) return errorResponse(404, 'NOT_FOUND', 'Missing message.');
    const target = thread.messages[index]!;
    if (target.role !== 'user')
      return errorResponse(
        400,
        'VALIDATION_ERROR',
        'Only reader messages can be backtracked.',
      );
    harness.backtrackRequests.push(clone(body));
    const copied = thread.messages.slice(0, index);
    const lastGrade = [...copied]
      .reverse()
      .find((message) => message.intent === 'grade_feedback');
    const inheritedEvent = lastGrade?.learningEventId
      ? state.events[lastGrade.learningEventId]
      : undefined;
    const pendingVerdict =
      inheritedEvent && !inheritedEvent.confirmed
        ? clone(inheritedEvent.verdict)
        : null;
    const seq =
      state.item.threads.reduce((max, entry) => Math.max(max, entry.seq), 0) +
      1;
    const now = stamp();
    const id = newId('thread');
    const derived: CheckpointThreadView = {
      id,
      seq,
      title: `对话 ${seq}`,
      parentThreadId: thread.id,
      forkedBeforeMessageId: target.id,
      isConfirmed: false,
      pendingVerdict,
      confirmedSummary: null,
      messages: copied.map((message) => ({
        ...message,
        id: newId('msg'),
        threadId: id,
      })),
      createdAt: now,
      updatedAt: now,
    };
    state.item = {
      ...state.item,
      threads: [...state.item.threads, derived],
      activeThreadId: id,
    };
    syncItem();
    return jsonResponse({
      checkpoint: currentItem(),
      thread: clone(derived),
      prefillAnswerText: target.content,
    });
  }
  if (method === 'POST' && path === buildCheckpointSubmitRoute(BOOK_ID, 'q1'))
    return createStream(init, body, 'submit');
  if (method === 'POST' && path === buildCheckpointFollowupRoute(BOOK_ID, 'q1'))
    return createStream(init, body, 'followup');
  if (
    method === 'POST' &&
    path === buildCheckpointPreviewAdjustRoute(BOOK_ID, 'q1')
  ) {
    harness.previewRequests.push(clone(body));
    const stored = state.events[String(body.eventId ?? '')];
    if (!stored) return errorResponse(404, 'NOT_FOUND', 'Missing verdict.');
    const results = makeResults(
      stored.verdict,
      (body.adjustments as Record<string, string> | undefined) ?? {},
      body.downgradeAll === true,
    );
    return jsonResponse({
      results,
      previewDueByObjectId: Object.fromEntries(
        results.map((result) => [result.objectId, result.dueAt]),
      ),
    });
  }
  if (method === 'POST' && path === buildCheckpointConfirmRoute(BOOK_ID, 'q1'))
    return confirmThread(body);
  if (
    method === 'POST' &&
    path === buildCheckpointSubmitRoute(BOOK_ID, 'single')
  )
    return errorResponse(404, 'NOT_FOUND', 'Not found.');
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
