import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  createGenerationGuard,
  type PostReadingMode,
  type PostReadingStateResponse,
  type PostReadingStep,
  type PostStepAction,
  type ReadingProgressRecord,
  type ReasoningLevel,
} from '@qiandu/shared';
import { postReadingClient as client } from '../../lib/post-reading-client.ts';
import {
  chooseModel as nextModelChoice,
  chooseReasoning as nextReasoningChoice,
  resolveModelSelector,
} from '../shared/model-defaults.ts';
import { checkpointError, type Adjustments } from './checkpoint-ui-state.ts';
import { pendingRecallRecoveryId } from './post-reading-ui-state.ts';
import { resolvePostViewValidation } from './reader-sidebar-storage.ts';
import {
  type ChapterCheckpoints,
  useModelChoice,
} from './useChapterCheckpoints.ts';

const requestId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
type Draft = { answerText: string; implementationIntention?: string };
type Scope = {
  signal: AbortSignal;
  valid: () => boolean;
  locked: boolean;
  pending?: { save: () => void; cancel: () => void };
  version: number;
};
export type PostController = ReturnType<typeof usePostReading>;

export function usePostReading(
  {
    bookId,
    chapterId,
    models,
    routingDefaults,
    reason,
    select,
    postView,
    setPostView,
    markPostRecovered,
    items,
    loading: checkpointsLoading,
  }: ChapterCheckpoints,
  progress: ReadingProgressRecord | null,
  sessionId: string | undefined,
  onRecover: () => void,
) {
  const gated = !!reason;
  const [guard] = useState(createGenerationGuard);
  const [loaded, setLoaded] = useState<PostReadingStateResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const scopeRef = useRef<Scope | null>(null);
  const openedEvents = useRef(new Set<string>());
  const writes = useRef(Promise.resolve());
  const confirmation = useRef<{ key: string; requestId: string } | null>(null);
  const { choice, setChoice } = useModelChoice(bookId, 'post');
  const selector = resolveModelSelector({
    task: 'post',
    choice,
    slots: routingDefaults,
    models,
  });
  function chooseModel(value: string) {
    setChoice(
      nextModelChoice({
        task: 'post',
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
        task: 'post',
        choice,
        level,
        slots: routingDefaults,
        models,
      }),
    );
  }
  const state =
    loaded && loaded.chapterId === chapterId && loaded.bookId === bookId
      ? loaded
      : null;
  const time = { tzOffset: -new Date().getTimezoneOffset() };
  const validatePostView = useEffectEvent((next: PostReadingStateResponse) => {
    if (postView?.chapterId !== next.chapterId) return;
    const summary = next.consolidation;
    const evaluated = summary?.objects.some((object) => object.lastVerdict);
    const hasConsolidation = !!(summary?.completedMode || evaluated);
    const hasPost = !!(next.prepared || next.mode || items.length > 0);
    const action = resolvePostViewValidation({
      stage: postView.stage,
      hasConsolidation,
      hasPost,
      checkpointsLoading,
    });
    if (action === 'post_reading') {
      setPostView(
        { chapterId: next.chapterId, stage: 'post_reading' },
        { persist: false },
      );
    } else if (action === 'clear') {
      setPostView(null, { persist: false });
    }
  });
  const recover = useEffectEvent((next: PostReadingStateResponse) => {
    const eventId = pendingRecallRecoveryId(progress, next);
    if (eventId && !openedEvents.current.has(eventId)) {
      openedEvents.current.add(eventId);
      markPostRecovered(next.chapterId);
      select(null, { persist: false });
      setPostView({ chapterId: next.chapterId, stage: 'post_reading' });
      onRecover();
      return;
    }
    validatePostView(next);
  });
  useEffect(() => {
    if (!state || checkpointsLoading || postView?.chapterId !== state.chapterId)
      return;
    validatePostView(state);
  }, [state, checkpointsLoading, postView?.chapterId, postView?.stage]);
  useEffect(() => {
    if (!chapterId) return;
    const requestedChapter = chapterId;
    const controller = new AbortController();
    const token = guard.begin(bookId, chapterId);
    const valid = () => guard.isCurrent(token);
    const scope: Scope = {
      signal: controller.signal,
      locked: false,
      valid,
      version: 0,
    };
    scopeRef.current = scope;
    void writes.current.then(async () => {
      if (!valid()) return;
      try {
        const next = await client.get(
          bookId,
          requestedChapter,
          controller.signal,
        );
        if (
          valid() &&
          next.bookId === bookId &&
          next.chapterId === requestedChapter
        ) {
          setLoaded(next);
          setError('');
          setDraft(null);
          recover(next);
        }
      } catch (cause) {
        if (valid()) setError(checkpointError(cause).message);
      } finally {
        if (valid()) setBusy(false);
      }
    });
    const flush = () => scope.pending?.save();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      guard.invalidate();
      controller.abort();
      scopeRef.current = null;
    };
  }, [bookId, chapterId, guard, attempt]);

  function edit(step: PostReadingStep, next: Draft) {
    const scope = scopeRef.current;
    if (!chapterId || !scope || scope.locked) return;
    scope.pending?.cancel();
    const version = ++scope.version;
    setDraft(next);
    setError('');
    const cancel = () => {
      window.clearTimeout(timer);
      scope.pending = undefined;
    };
    const save = () => {
      if (scope.pending?.save !== save) return;
      cancel();
      writes.current = writes.current.then(async () => {
        try {
          await client.step(
            bookId,
            chapterId,
            { step, action: 'save_draft', ...next, ...time, sessionId },
            { keepalive: true },
          );
        } catch {
          if (scope.valid() && scope.version === version)
            setError('草稿未能保存，请重试。');
        }
      });
    };
    const timer = window.setTimeout(save, 400);
    scope.pending = { save, cancel };
  }
  async function run(
    action: (signal: AbortSignal) => Promise<PostReadingStateResponse>,
  ) {
    const scope = scopeRef.current;
    if (!scope || scope.locked) return;
    scope.locked = true;
    scope.pending?.cancel();
    scope.version++;
    setBusy(true);
    try {
      await writes.current;
      if (!scope.valid()) return;
      setError('');
      const next = await action(scope.signal);
      if (scope.valid()) {
        setLoaded(next);
        setDraft(null);
      }
    } catch (cause) {
      if (scope.valid()) setError(checkpointError(cause).message);
    } finally {
      scope.locked = false;
      if (scope.valid()) setBusy(false);
    }
  }
  const explicitModel = selector.request.model
    ? models.find((entry) => entry.id === selector.request.model)
    : undefined;
  const ai = () => ({
    ...selector.request,
    providerId: explicitModel?.providerId,
    requestId: requestId(),
  });
  function step(action: PostStepAction) {
    if (!chapterId) return;
    const invoke =
      (action.step === 'apply' || action.step === 'explain') &&
      (action.action === 'start' || action.action === 'submit');
    return run((signal) =>
      client.step(
        bookId,
        chapterId,
        { ...action, ...time, sessionId, ...(invoke ? ai() : {}) },
        { signal },
      ),
    );
  }
  function submit(answerText: string) {
    if (!chapterId) return;
    return run(async (signal) => {
      await client.submit(
        bookId,
        chapterId,
        { ...time, ...ai(), sessionId, answerText },
        signal,
      );
      return client.get(bookId, chapterId, signal);
    });
  }
  function confirm(eventId: string, adjustments: Adjustments) {
    if (!chapterId) return;
    return run(async (signal) => {
      const input = { eventId, adjustments, ...time, sessionId };
      const key = JSON.stringify(input);
      if (confirmation.current?.key !== key)
        confirmation.current = { key, requestId: requestId() };
      await client.confirm(
        bookId,
        chapterId,
        { ...input, requestId: confirmation.current.requestId },
        signal,
      );
      return client.get(bookId, chapterId, signal);
    });
  }
  return {
    state,
    busy,
    error,
    draft,
    edit,
    models,
    selector,
    choice,
    chooseModel,
    chooseReasoning,
    step,
    submit,
    confirm,
    aiDisabled: gated || busy || selector.unavailable,
    gated,
    mode: (mode: PostReadingMode) =>
      chapterId &&
      run((signal) =>
        client.mode(bookId, chapterId, { mode, sessionId }, signal),
      ),
    reload: () => {
      setBusy(true);
      setAttempt((previous) => previous + 1);
    },
  };
}
