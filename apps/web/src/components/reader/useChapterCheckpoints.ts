import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import {
  createGenerationGuard,
  REASONING_LEVELS,
  type CapabilitiesResponse,
  type CheckpointItemView,
  type CheckpointStreamEvent,
  type CheckpointThreadView,
  type ConfirmCheckpointRequest,
  type ConfirmedCheckpointSummary,
  type ModelCatalogEntry,
  type ReasoningLevel,
  type TierModelDefaultSlot,
  VERDICT_RETRY_STATUS,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { checkpointClient as client } from '../../lib/checkpoint-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import {
  chooseModel as nextModelChoice,
  chooseReasoning as nextReasoningChoice,
  resolveModelSelector,
  usableModels,
  type ModelChoice,
} from '../shared/model-defaults.ts';
import {
  checkpointCues,
  isUnsentCheckpointDraft,
  checkpointDraftsAfter,
  checkpointError,
  type Adjustments,
} from './checkpoint-ui-state.ts';
import {
  readCompanionView,
  resolveInitialCompanionView,
  writeCompanionView,
} from './reader-sidebar-storage.ts';

type Issue = ReturnType<typeof checkpointError>;
interface ChapterData {
  bookId: string;
  chapterId: string;
  items: readonly CheckpointItemView[];
  selected: string | null;
  busy: string | null;
  errors: Record<string, Issue | undefined>;
  deferred: readonly string[];
  drafts: Record<string, string | undefined>;
  threadSelection: Record<string, string | undefined>;
  focusRequest: { questionId: string; nonce: number } | null;
  streaming: {
    readonly questionId: string;
    readonly threadId: string | null;
    readonly thought: string;
    readonly feedback: string;
    readonly status: string;
  } | null;
}

interface Scope {
  signal: AbortSignal;
  valid: () => boolean;
  locked: boolean;
  pending: Map<string, { save: () => void; timer: number }>;
  versions: Map<string, number>;
}

export function parseModelChoice(value: unknown): ModelChoice {
  if (!value || typeof value !== 'object') return {};
  const record = value as {
    readonly model?: unknown;
    readonly reasoningLevel?: unknown;
  };
  const model =
    typeof record.model === 'string' && record.model.length > 0
      ? record.model
      : undefined;
  const reasoningLevel = REASONING_LEVELS.find(
    (level) => level === record.reasoningLevel,
  );
  return {
    ...(model ? { model } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
  };
}

export function storeModelChoice(key: string, next: ModelChoice): ModelChoice {
  const sanitized = parseModelChoice(next);
  try {
    sessionStorage.setItem(key, JSON.stringify(sanitized));
  } catch {
    return sanitized;
  }
  return sanitized;
}

export function useModelChoice(bookId: string, stage = 'checkpoint') {
  const key = `qiandu:${stage}-model:${bookId}`;
  const [choice, setChoiceState] = useState<ModelChoice>(() => {
    try {
      return parseModelChoice(
        JSON.parse(sessionStorage.getItem(key) ?? 'null'),
      );
    } catch {
      return {};
    }
  });
  function setChoice(next: ModelChoice) {
    setChoiceState(storeModelChoice(key, next));
  }
  return { choice, setChoice };
}
const emptyItems: readonly CheckpointItemView[] = [];
/**
 * Unsent draft key: per thread in thread mode so text typed in one thread
 * never appears in another, per question for legacy unthreaded checkpoints.
 */
export const threadDraftKey = (questionId: string, threadId: string | null) =>
  threadId ? `${questionId}:${threadId}` : questionId;
const threadStorageKey = (bookId: string, questionId: string) =>
  `qiandu:checkpoint-thread:${bookId}:${questionId}`;
function readStoredThread(bookId: string, questionId: string) {
  try {
    return (
      sessionStorage.getItem(threadStorageKey(bookId, questionId)) ?? undefined
    );
  } catch {
    return undefined;
  }
}
function writeStoredThread(
  bookId: string,
  questionId: string,
  threadId: string | null | undefined,
) {
  try {
    if (threadId)
      sessionStorage.setItem(threadStorageKey(bookId, questionId), threadId);
    else sessionStorage.removeItem(threadStorageKey(bookId, questionId));
  } catch {
    // Ignore storage unavailability.
  }
}
const requestId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
const localTime = () => ({ tzOffset: -new Date().getTimezoneOffset() });

const emptyModels: readonly ModelCatalogEntry[] = [];
function useCheckpointModels(
  enabled: boolean,
  caps: CapabilitiesResponse | null,
) {
  const [catalog, setCatalog] = useState<readonly ModelCatalogEntry[]>([]);
  const [routingDefaults, setRoutingDefaults] = useState<
    readonly TierModelDefaultSlot[] | null
  >(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      modelsClient.listModels({ signal }).then(
        ({ models }) => models,
        () => null,
      ),
      modelsClient.getTierRoutingDefaults(signal).then(
        ({ slots }) => slots,
        () => null,
      ),
    ]).then(([models, slots]) => {
      if (signal.aborted) return;
      setCatalog(models ?? emptyModels);
      setRoutingDefaults(slots);
    });
    return () => controller.abort();
  }, [enabled]);
  return enabled
    ? { models: usableModels(catalog, caps), routingDefaults }
    : { models: emptyModels, routingDefaults: null };
}

export type ChapterCheckpoints = ReturnType<typeof useChapterCheckpoints>;

export function useChapterCheckpoints({
  bookId,
  chapterId,
  sessionId,
  allowed,
  capabilities,
  page,
  onRecover,
}: {
  bookId: string;
  chapterId?: string;
  sessionId?: string;
  allowed: boolean;
  capabilities: CapabilitiesResponse | null;
  page: number;
  onRecover: () => void;
}) {
  const openRecovered = useEffectEvent(onRecover);
  const openedEvents = useRef(new Set<string>());
  const [guard] = useState(createGenerationGuard);
  const scopeRef = useRef<Scope | null>(null);
  const flushDrafts = useCallback(() => {
    const scope = scopeRef.current;
    if (scope) for (const entry of scope.pending.values()) entry.save();
  }, []);
  const activeSubmit = useRef<AbortController | null>(null);
  const manualCancel = useRef(false);
  const threadSwitch = useRef(false);
  const writes = useRef(Promise.resolve());
  const confirmRetry = useRef<{
    key: string;
    body: ConfirmCheckpointRequest;
  } | null>(null);
  const { choice, setChoice } = useModelChoice(bookId);
  const [attempt, setAttempt] = useState(0);
  const [postView, setPostViewState] = useState<{
    readonly chapterId: string;
    readonly stage: 'post_reading' | 'consolidation';
  } | null>();
  const recoveredPostChapterRef = useRef<{
    bookId: string;
    chapterId: string;
  } | null>(null);
  const markPostRecovered = useCallback(
    (recoveredChapterId: string) => {
      recoveredPostChapterRef.current = {
        bookId,
        chapterId: recoveredChapterId,
      };
    },
    [bookId],
  );
  const [loaded, setLoaded] = useState<ChapterData | null>(null);
  const setPostView = useCallback(
    (
      view: {
        readonly chapterId: string;
        readonly stage: 'post_reading' | 'consolidation';
      } | null,
      options?: { readonly persist?: boolean },
    ) => {
      setPostViewState(view);
      if (view) {
        setLoaded((previous) =>
          previous?.bookId === bookId && previous.chapterId === view.chapterId
            ? { ...previous, selected: null }
            : previous,
        );
        if (options?.persist !== false) {
          writeCompanionView(bookId, view.chapterId, { kind: view.stage });
        }
      } else if (chapterId && options?.persist !== false) {
        writeCompanionView(bookId, chapterId, { kind: 'pre_reading' });
      }
    },
    [bookId, chapterId],
  );
  const [failure, setFailure] = useState('');
  const [fallback, setFallback] = useState<{
    bookId: string;
    caps: CapabilitiesResponse;
  } | null>(null);
  const [requestedChapter, setRequestedChapter] = useState(chapterId);
  if (requestedChapter !== chapterId) {
    setRequestedChapter(chapterId);
    setLoaded(null);
    setFailure('');
    setPostViewState(undefined);
  }
  const caps =
    capabilities ?? (fallback?.bookId === bookId ? fallback.caps : null);
  const needsCapabilities = !!chapterId && !caps;
  useEffect(() => {
    if (!needsCapabilities) return;
    const controller = new AbortController();
    const { signal } = controller;
    void capabilitiesClient.getForBook(bookId, signal).then(
      (response) => {
        if (!signal.aborted) setFallback({ bookId, caps: response });
      },
      (error) => {
        if (!signal.aborted) setFailure(checkpointError(error).message);
      },
    );
    return () => controller.abort();
  }, [bookId, needsCapabilities, attempt]);
  const reason =
    !caps || !chapterId
      ? null
      : !caps.aiEnabled
        ? 'ai_off'
        : !allowed
          ? 'book_not_authorized'
          : !caps.features.checkpoint.available
            ? (caps.features.checkpoint.reason ?? 'feature_disabled')
            : null;
  const canLoadCheckpoints = !!caps && !reason;
  const data =
    canLoadCheckpoints &&
    loaded?.bookId === bookId &&
    loaded.chapterId === chapterId
      ? loaded
      : null;

  useEffect(() => {
    if (!chapterId || !canLoadCheckpoints) return;
    const controller = new AbortController();
    const { signal } = controller;
    const token = guard.begin(bookId, chapterId);
    const valid = () => guard.isCurrent(token);
    const scope: Scope = {
      signal,
      valid,
      locked: false,
      pending: new Map(),
      versions: new Map(),
    };
    scopeRef.current = scope;
    async function load(id: string) {
      try {
        await writes.current;
        if (!valid()) return;
        const list = await client.listChapterCheckpoints(bookId, id, signal);
        if (!valid() || list.chapterId !== id || list.bookId !== bookId) return;
        const persisted = readCompanionView(bookId, id);
        const recovery = resolveInitialCompanionView({
          items: list.checkpoints,
          openedEvents: openedEvents.current,
          persisted,
        });
        if (recovery.shouldPersist) {
          writeCompanionView(bookId, id, recovery.shouldPersist);
        }
        const recallRecoveredHere =
          recoveredPostChapterRef.current?.bookId === bookId &&
          recoveredPostChapterRef.current.chapterId === id;
        setFailure('');
        if (recovery.openCompanion) {
          recoveredPostChapterRef.current = null;
          setPostViewState(null);
        } else if (!recallRecoveredHere) {
          setPostViewState(
            recovery.postViewStage
              ? { chapterId: id, stage: recovery.postViewStage }
              : null,
          );
        }
        setLoaded({
          bookId,
          chapterId: id,
          items: list.checkpoints,
          selected:
            !recovery.openCompanion && recallRecoveredHere
              ? null
              : recovery.selected,
          busy: null,
          errors: {},
          deferred: [],
          drafts: Object.fromEntries(
            list.checkpoints
              .filter(isUnsentCheckpointDraft)
              .map((item) => [item.questionId, item.draftAnswerText]),
          ),
          threadSelection: {},
          focusRequest: null,
          streaming: null,
        });
        if (recovery.openCompanion) openRecovered();
      } catch (error) {
        if (valid()) {
          setLoaded(null);
          setFailure(checkpointError(error).message);
        }
      }
    }
    void load(chapterId);
    window.addEventListener('pagehide', flushDrafts);
    return () => {
      window.removeEventListener('pagehide', flushDrafts);
      flushDrafts();
      guard.invalidate();
      controller.abort();
      scopeRef.current = null;
    };
  }, [bookId, chapterId, canLoadCheckpoints, attempt, guard, flushDrafts]);

  function update(change: (previous: ChapterData) => ChapterData) {
    setLoaded((previous) =>
      previous?.bookId === bookId && previous.chapterId === chapterId
        ? change(previous)
        : previous,
    );
  }
  const select = useCallback(
    (selected: string | null, options?: { readonly persist?: boolean }) => {
      const active = activeSubmit.current;
      if (active) {
        manualCancel.current = false;
        active.abort(
          new DOMException('Checkpoint selection changed.', 'AbortError'),
        );
      }
      setPostViewState(null);
      setLoaded((previous) =>
        previous?.bookId === bookId && previous.chapterId === chapterId
          ? { ...previous, selected }
          : previous,
      );
      if (chapterId && options?.persist !== false) {
        writeCompanionView(
          bookId,
          chapterId,
          selected
            ? { kind: 'cluster', questionId: selected }
            : { kind: 'pre_reading' },
        );
      }
    },
    [bookId, chapterId],
  );
  const cancelSubmit = useCallback(() => {
    const active = activeSubmit.current;
    if (!active) return;
    manualCancel.current = true;
    active.abort(new DOMException('Canceled.', 'AbortError'));
  }, []);
  function resolveThreadId(
    item: CheckpointItemView,
    selection: Record<string, string | undefined> = {},
  ) {
    const threads = item.threads ?? [];
    if (!threads.length) return null;
    const stored = readStoredThread(bookId, item.questionId);
    return (
      [
        selection[item.questionId],
        stored,
        item.activeThreadId,
        threads[0]?.id,
      ].find(
        (id): id is string =>
          !!id && threads.some((thread) => thread.id === id),
      ) ?? null
    );
  }
  function clearPending(scope: Scope, questionId: string) {
    const pending = scope.pending.get(questionId);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    scope.pending.delete(questionId);
  }
  function selectThread(item: CheckpointItemView, threadId: string) {
    const scope = scopeRef.current;
    if (
      !scope ||
      !(item.threads ?? []).some((thread) => thread.id === threadId)
    )
      return;
    const active = activeSubmit.current;
    if (active) {
      manualCancel.current = false;
      // Only a real move is silent; re-selecting the streaming thread keeps
      // its existing cancellation feedback.
      threadSwitch.current =
        resolveThreadId(item, data?.threadSelection ?? {}) !== threadId;
      active.abort(
        new DOMException('Checkpoint thread changed.', 'AbortError'),
      );
    }
    clearPending(scope, item.questionId);
    writeStoredThread(bookId, item.questionId, threadId);
    update((previous) => ({
      ...previous,
      threadSelection: {
        ...previous.threadSelection,
        [item.questionId]: threadId,
      },
      // The other thread's preview, failure and busy state end here.
      streaming: null,
      errors: { ...previous.errors, [item.questionId]: undefined },
    }));
  }
  async function createThread(item: CheckpointItemView) {
    const scope = scopeRef.current;
    if (!scope || scope.locked || !data) return false;
    const { questionId } = item;
    scope.locked = true;
    clearPending(scope, questionId);
    update((previous) => ({
      ...previous,
      busy: questionId,
      errors: { ...previous.errors, [questionId]: undefined },
    }));
    try {
      await writes.current;
      if (!scope.valid()) return false;
      const result = await client.createCheckpointThread(
        bookId,
        questionId,
        { sessionId, ...localTime() },
        scope.signal,
      );
      if (!scope.valid()) return false;
      writeStoredThread(bookId, questionId, result.threadId);
      update((previous) => ({
        ...previous,
        items: previous.items.map((entry) =>
          entry.questionId === questionId ? result.checkpoint : entry,
        ),
        threadSelection: {
          ...previous.threadSelection,
          [questionId]: result.threadId,
        },
        drafts: { ...previous.drafts, [questionId]: undefined },
        focusRequest: {
          questionId,
          nonce: (previous.focusRequest?.nonce ?? 0) + 1,
        },
        errors: { ...previous.errors, [questionId]: undefined },
      }));
      return true;
    } catch (error) {
      if (scope.valid()) {
        const issue = checkpointError(error);
        update((previous) => ({
          ...previous,
          errors: { ...previous.errors, [questionId]: issue },
        }));
      }
      return false;
    } finally {
      scope.locked = false;
      if (scope.valid()) update((previous) => ({ ...previous, busy: null }));
    }
  }
  async function deleteThread(item: CheckpointItemView, threadId: string) {
    const scope = scopeRef.current;
    if (!scope || scope.locked || !data) return false;
    const { questionId } = item;
    scope.locked = true;
    clearPending(scope, questionId);
    update((previous) => ({
      ...previous,
      busy: questionId,
      errors: { ...previous.errors, [questionId]: undefined },
    }));
    try {
      await writes.current;
      if (!scope.valid()) return false;
      const result = await client.deleteCheckpointThread(
        bookId,
        questionId,
        threadId,
        scope.signal,
      );
      if (!scope.valid()) return false;
      const previousSelected = resolveThreadId(item, data.threadSelection);
      let nextSelected =
        previousSelected === threadId
          ? result.activeThreadId
          : previousSelected;
      if (
        !nextSelected ||
        !result.checkpoint.threads.some((thread) => thread.id === nextSelected)
      )
        nextSelected =
          result.activeThreadId ?? result.checkpoint.threads[0]?.id ?? null;
      writeStoredThread(bookId, questionId, nextSelected);
      const deletedSelected = previousSelected === threadId;
      update((previous) => ({
        ...previous,
        items: previous.items.map((entry) =>
          entry.questionId === questionId ? result.checkpoint : entry,
        ),
        threadSelection: {
          ...previous.threadSelection,
          [questionId]: nextSelected ?? undefined,
        },
        drafts: deletedSelected
          ? {
              ...previous.drafts,
              [threadDraftKey(questionId, threadId)]: undefined,
            }
          : previous.drafts,
        errors: { ...previous.errors, [questionId]: undefined },
      }));
      return true;
    } catch (error) {
      if (scope.valid()) {
        const issue = checkpointError(error);
        update((previous) => ({
          ...previous,
          errors: { ...previous.errors, [questionId]: issue },
        }));
      }
      return false;
    } finally {
      scope.locked = false;
      if (scope.valid()) update((previous) => ({ ...previous, busy: null }));
    }
  }
  async function backtrackThread(
    item: CheckpointItemView,
    threadId: string,
    messageId: string,
  ) {
    const scope = scopeRef.current;
    if (!scope || scope.locked || !data) return false;
    const { questionId } = item;
    scope.locked = true;
    clearPending(scope, questionId);
    update((previous) => ({
      ...previous,
      busy: questionId,
      errors: { ...previous.errors, [questionId]: undefined },
    }));
    try {
      await writes.current;
      if (!scope.valid()) return false;
      const result = await client.backtrackCheckpointThread(
        bookId,
        questionId,
        threadId,
        { messageId, ...localTime() },
        scope.signal,
      );
      if (!scope.valid()) return false;
      writeStoredThread(bookId, questionId, result.thread.id);
      update((previous) => ({
        ...previous,
        items: previous.items.map((entry) =>
          entry.questionId === questionId ? result.checkpoint : entry,
        ),
        threadSelection: {
          ...previous.threadSelection,
          [questionId]: result.thread.id,
        },
        drafts: {
          ...previous.drafts,
          [threadDraftKey(questionId, result.thread.id)]:
            result.prefillAnswerText,
        },
        focusRequest: {
          questionId,
          nonce: (previous.focusRequest?.nonce ?? 0) + 1,
        },
        errors: { ...previous.errors, [questionId]: undefined },
      }));
      return true;
    } catch (error) {
      if (scope.valid()) {
        const issue = checkpointError(error);
        update((previous) => ({
          ...previous,
          errors: { ...previous.errors, [questionId]: issue },
        }));
      }
      return false;
    } finally {
      scope.locked = false;
      if (scope.valid()) update((previous) => ({ ...previous, busy: null }));
    }
  }
  function edit(questionId: string, answerText: string) {
    const scope = scopeRef.current;
    if (!scope || scope.locked) return;
    const version = (scope.versions.get(questionId) ?? 0) + 1;
    scope.versions.set(questionId, version);
    const entry = data?.items.find((item) => item.questionId === questionId);
    const threadMode = (entry?.threads?.length ?? 0) > 0;
    const draftKey = threadDraftKey(
      questionId,
      entry ? resolveThreadId(entry, data?.threadSelection ?? {}) : null,
    );
    update((previous) => ({
      ...previous,
      drafts: { ...previous.drafts, [draftKey]: answerText },
      errors: { ...previous.errors, [questionId]: undefined },
    }));
    if (threadMode) return;
    const save = () => {
      if (scope.pending.get(questionId)?.save !== save) return;
      window.clearTimeout(timer);
      scope.pending.delete(questionId);
      writes.current = writes.current.then(async () => {
        try {
          await client.saveCheckpointDraft(
            bookId,
            questionId,
            {
              action: 'save_draft',
              answerText,
              sessionId,
              ...localTime(),
            },
            AbortSignal.timeout(30000),
          );
        } catch (error) {
          if (scope.valid() && scope.versions.get(questionId) === version) {
            const issue = checkpointError(error);
            update((previous) => ({
              ...previous,
              errors: { ...previous.errors, [questionId]: issue },
            }));
          }
        }
      });
    };
    window.clearTimeout(scope.pending.get(questionId)?.timer);
    const timer = window.setTimeout(save, 450);
    scope.pending.set(questionId, { save, timer });
  }

  const items = data?.items ?? emptyItems;
  const { models, routingDefaults } = useCheckpointModels(
    !!chapterId && canLoadCheckpoints,
    caps,
  );
  const selector = resolveModelSelector({
    task: 'learn',
    choice,
    slots: routingDefaults,
    models,
  });
  function chooseModel(value: string) {
    setChoice(
      nextModelChoice({
        task: 'learn',
        choice,
        value,
        slots: routingDefaults,
        models,
      }),
    );
  }
  function chooseReasoning(level: ReasoningLevel | undefined) {
    setChoice(
      nextReasoningChoice({
        task: 'learn',
        choice,
        level,
        slots: routingDefaults,
        models,
      }),
    );
  }
  const selected = items.find((item) => item.questionId === data?.selected);

  async function run(
    item: CheckpointItemView,
    operation:
      | 'skip'
      | 'later'
      | 'hint'
      | 'rescue'
      | 'submit'
      | 'confirm'
      | 'followup'
      | 'regrade',
    adjustments?: Adjustments,
  ) {
    const scope = scopeRef.current;
    if (!scope || scope.locked || !data) return false;
    const { questionId } = item;
    const streamingOp =
      operation === 'submit' ||
      operation === 'followup' ||
      operation === 'regrade';
    const itemThreads = item.threads ?? [];
    const selectedThreadId = itemThreads.length
      ? resolveThreadId(item, data.threadSelection)
      : null;
    const activeThread = selectedThreadId
      ? (itemThreads.find((thread) => thread.id === selectedThreadId) ?? null)
      : null;
    const pendingVerdict = activeThread
      ? activeThread.pendingVerdict
      : item.pendingVerdict;
    const streamThreadId = activeThread?.id ?? null;
    const draftKey = threadDraftKey(questionId, streamThreadId);
    const answerText =
      operation === 'followup' || operation === 'regrade'
        ? (data.drafts[draftKey] ?? '')
        : operation === 'submit'
          ? (data.drafts[draftKey] ??
            (itemThreads.length ? '' : item.draftAnswerText))
          : (data.drafts[draftKey] ?? item.draftAnswerText);
    if (
      (operation === 'followup' || operation === 'regrade') &&
      (!answerText.trim() || !activeThread)
    )
      return false;
    scope.locked = true;
    const pending = scope.pending.get(questionId);
    if (operation === 'hint') pending?.save();
    else if (pending) {
      window.clearTimeout(pending.timer);
      scope.pending.delete(questionId);
    }
    update((previous) => ({
      ...previous,
      busy: questionId,
      errors: { ...previous.errors, [questionId]: undefined },
      streaming: streamingOp
        ? {
            questionId,
            threadId: streamThreadId,
            thought: '',
            feedback: '',
            status: '',
          }
        : previous.streaming,
    }));
    let submitController: AbortController | undefined;
    let abortFromScope: (() => void) | undefined;
    if (streamingOp) {
      submitController = new AbortController();
      const controller = submitController;
      abortFromScope = () =>
        controller.abort(
          scope.signal.reason ?? new DOMException('Aborted', 'AbortError'),
        );
      if (scope.signal.aborted) abortFromScope();
      else
        scope.signal.addEventListener('abort', abortFromScope, { once: true });
      manualCancel.current = false;
      activeSubmit.current = controller;
    }
    try {
      await writes.current;
      if (!scope.valid()) return false;
      const { signal } = scope;
      const requestSignal = submitController?.signal ?? signal;
      const common = { sessionId, ...localTime() };
      const explicitModel = selector.request.model
        ? models.find((entry) => entry.id === selector.request.model)
        : undefined;
      const ai = {
        ...common,
        ...selector.request,
        providerId: explicitModel?.providerId,
        requestId: requestId(),
      };
      const patchStream = (
        change: (
          previous: NonNullable<ChapterData['streaming']>,
        ) => ChapterData['streaming'],
      ) =>
        update((previous) =>
          previous.streaming?.questionId === questionId &&
          previous.streaming.threadId === streamThreadId
            ? { ...previous, streaming: change(previous.streaming) }
            : previous,
        );
      let next: CheckpointItemView;
      let nextSelectedThreadId: string | undefined;
      let clearDraft = false;
      if (operation === 'skip' || operation === 'later') {
        next = await client.saveCheckpointDraft(
          bookId,
          questionId,
          { ...common, action: operation, answerText },
          signal,
        );
      } else if (operation === 'hint') {
        next = await client.requestCheckpointHint(
          bookId,
          questionId,
          ai,
          signal,
        );
      } else if (operation === 'rescue') {
        next = await client.rescueCheckpoint(bookId, questionId, ai, signal);
      } else if (operation === 'submit' || operation === 'regrade') {
        if (!answerText.trim()) return false;
        let doneThread: CheckpointThreadView | undefined;
        const verdict = await client.submitCheckpoint(
          bookId,
          questionId,
          {
            ...ai,
            answerText,
            ...(activeThread ? { threadId: activeThread.id } : {}),
            ...(operation === 'regrade'
              ? { mode: 'supplement_regrade' as const }
              : {}),
          },
          requestSignal,
          (event: CheckpointStreamEvent) => {
            if (requestSignal.aborted || !scope.valid()) return;
            if (event.type === 'thought_delta')
              patchStream((previous) => ({
                ...previous,
                thought: previous.thought + event.text,
              }));
            else if (event.type === 'text_delta')
              patchStream((previous) => ({
                ...previous,
                feedback: previous.feedback + event.text,
              }));
            else if (event.type === 'status')
              patchStream((previous) =>
                // A controlled retry discards the whole first attempt.
                event.message === VERDICT_RETRY_STATUS
                  ? {
                      ...previous,
                      thought: '',
                      feedback: '',
                      status: event.message,
                    }
                  : { ...previous, status: event.message },
              );
            else if (event.type === 'done' && event.thread)
              doneThread = event.thread;
          },
        );
        if (!scope.valid()) return false;
        if (doneThread) {
          const confirmed = doneThread;
          const threads = itemThreads.some(
            (thread) => thread.id === confirmed.id,
          )
            ? itemThreads.map((thread) =>
                thread.id === confirmed.id ? confirmed : thread,
              )
            : [...itemThreads, confirmed];
          nextSelectedThreadId = confirmed.id;
          next = {
            ...item,
            threads,
            activeThreadId: confirmed.id,
            status: item.confirmedSummary ? item.status : 'answering',
            draftAnswerText: item.confirmedSummary
              ? item.draftAnswerText
              : answerText,
            pendingVerdict: item.confirmedSummary ? null : verdict,
          };
        } else {
          next = {
            ...item,
            status: item.confirmedSummary ? item.status : 'answering',
            draftAnswerText: item.confirmedSummary
              ? item.draftAnswerText
              : answerText,
            pendingVerdict: item.confirmedSummary ? null : verdict,
          };
        }
        clearDraft = true;
      } else if (operation === 'followup') {
        if (!activeThread) return false;
        const result = await client.followupCheckpoint(
          bookId,
          questionId,
          { ...ai, threadId: activeThread.id, question: answerText },
          requestSignal,
          (event) => {
            if (requestSignal.aborted || !scope.valid()) return;
            if (event.type === 'thought_delta')
              patchStream((previous) => ({
                ...previous,
                thought: previous.thought + event.text,
              }));
            else if (event.type === 'text_delta')
              patchStream((previous) => ({
                ...previous,
                feedback: previous.feedback + event.text,
              }));
            else if (event.type === 'status')
              patchStream((previous) => ({
                ...previous,
                status: event.message,
              }));
          },
        );
        if (!scope.valid()) return false;
        const updatedThread = result.thread;
        nextSelectedThreadId = updatedThread.id;
        next = {
          ...item,
          threads: itemThreads.map((thread) =>
            thread.id === updatedThread.id ? updatedThread : thread,
          ),
          activeThreadId: updatedThread.id,
        };
        clearDraft = true;
      } else {
        if (!pendingVerdict || (!activeThread && itemThreads.length > 0))
          return false;
        const updateConfirmed = !!item.confirmedSummary;
        const input = {
          ...common,
          eventId: pendingVerdict.eventId,
          adjustments,
          ...(activeThread ? { threadId: activeThread.id } : {}),
          ...(updateConfirmed ? { updateConfirmed: true } : {}),
        };
        const key = JSON.stringify([bookId, questionId, input]);
        if (confirmRetry.current?.key !== key)
          confirmRetry.current = {
            key,
            body: { ...input, requestId: requestId() },
          };
        const result = await client.confirmCheckpoint(
          bookId,
          questionId,
          confirmRetry.current.body,
          signal,
        );
        if (!scope.valid()) return false;
        confirmRetry.current = null;
        const confirmedSummary: ConfirmedCheckpointSummary = {
          ...result,
          pointJudgments: pendingVerdict.pointJudgments,
          stateWrite: result.results.some((row) => row.stateWrite),
          finalRating: null,
          thought: pendingVerdict.thought ?? null,
        };
        if (itemThreads.length) {
          // The server decides which thread owns the confirmed judgment.
          const confirmedId =
            result.confirmedThreadId ?? activeThread?.id ?? null;
          const threads = itemThreads.map((thread) => {
            if (thread.id === confirmedId)
              return {
                ...thread,
                isConfirmed: true,
                pendingVerdict: null,
                confirmedSummary,
              };
            return {
              ...thread,
              isConfirmed: false,
              confirmedSummary: null,
              // The event is settled on every thread that shared it.
              pendingVerdict:
                thread.pendingVerdict?.eventId === pendingVerdict.eventId
                  ? null
                  : thread.pendingVerdict,
            };
          });
          nextSelectedThreadId = confirmedId ?? undefined;
          next = {
            ...item,
            threads,
            activeThreadId: confirmedId,
            confirmedThreadId: confirmedId,
            status: 'answered',
            draftAnswerText: '',
            pendingVerdict: null,
            confirmedSummary,
          };
        } else {
          next = {
            ...item,
            status: 'answered',
            draftAnswerText: '',
            pendingVerdict: null,
            confirmedSummary,
          };
        }
        clearDraft = true;
      }
      if (!scope.valid()) return false;
      if (nextSelectedThreadId)
        writeStoredThread(bookId, questionId, nextSelectedThreadId);
      update((previous) => ({
        ...previous,
        drafts:
          clearDraft ||
          (!!streamThreadId && (operation === 'later' || operation === 'skip'))
            ? { ...previous.drafts, [draftKey]: undefined }
            : streamThreadId
              ? previous.drafts
              : checkpointDraftsAfter(
                  previous.drafts,
                  next,
                  operation === 'hint' ? answerText : undefined,
                ),
        threadSelection: nextSelectedThreadId
          ? {
              ...previous.threadSelection,
              [questionId]: nextSelectedThreadId,
            }
          : previous.threadSelection,
        items: previous.items.map((entry) =>
          entry.questionId === questionId ? next : entry,
        ),
        deferred:
          operation === 'later'
            ? [...previous.deferred, questionId]
            : previous.deferred.filter((id) => id !== questionId),
        errors: { ...previous.errors, [questionId]: undefined },
      }));
      return true;
    } catch (error) {
      if (scope.valid()) {
        if (streamingOp && submitController?.signal.aborted) {
          if (threadSwitch.current) {
            // The reader moved to another thread; nothing failed there.
          } else if (manualCancel.current)
            update((previous) => ({
              ...previous,
              errors: {
                ...previous.errors,
                [questionId]: {
                  message: '已停止生成，回答已保留，可重新提交。',
                  switchModel: false,
                },
              },
            }));
        } else {
          const issue = checkpointError(error);
          update((previous) => ({
            ...previous,
            errors: { ...previous.errors, [questionId]: issue },
          }));
        }
      }
      return false;
    } finally {
      if (abortFromScope)
        scope.signal.removeEventListener('abort', abortFromScope);
      if (submitController && activeSubmit.current === submitController)
        activeSubmit.current = null;
      manualCancel.current = false;
      threadSwitch.current = false;
      scope.locked = false;
      if (scope.valid())
        update((previous) => ({
          ...previous,
          busy: null,
          streaming: null,
        }));
    }
  }
  return {
    bookId,
    chapterId,
    postView,
    setPostView,
    markPostRecovered,
    enabled: !!chapterId,
    items,
    selected,
    select,
    models,
    routingDefaults,
    choice,
    selector,
    chooseModel,
    chooseReasoning,
    ...checkpointCues(items, page, data?.deferred, data?.drafts),
    run,
    edit,
    drafts: data?.drafts,
    flushDrafts,
    busy: data?.busy,
    streaming: data?.streaming ?? null,
    cancelSubmit,
    activeThreadId: (item: CheckpointItemView) =>
      resolveThreadId(item, data?.threadSelection ?? {}),
    selectThread,
    createThread,
    deleteThread,
    backtrackThread,
    focusRequest: data?.focusRequest ?? null,
    errors: data?.errors,
    deferred: data?.deferred,
    reason,
    loading: !!chapterId && !reason && !data && !failure,
    failure: reason ? '' : failure,
    retry: () => {
      setFailure('');
      setAttempt((value) => value + 1);
    },
  };
}
