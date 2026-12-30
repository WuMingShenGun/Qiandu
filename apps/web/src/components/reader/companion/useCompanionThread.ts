import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CompanionCreateThreadRequest,
  CompanionCursor,
  CompanionIntensity,
  CompanionSelectionQuote,
  CompanionStanceKey,
  CompanionThreadDetail,
  CompanionThreadSummary,
  CompanionTrackMode,
  CompanionTurnAction,
  PointAdjustmentAction,
} from '@qiandu/shared';
import { ApiClientError } from '../../../lib/auth-client.ts';
import { localizedErrorText } from '../../../lib/error-messages.ts';
import { isGenuineNetworkError } from '../../../lib/network-error.ts';
import { companionClient } from '../../../lib/companion-client.ts';

type CompanionThreadClient = typeof companionClient;

export function describeError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (
      error.status === 409 &&
      error.code === 'SUBMISSION_CONFLICT' &&
      /[\u4e00-\u9fff]/.test(error.rawMessage) &&
      !/[A-Za-z]{3,}/.test(error.rawMessage)
    )
      return error.rawMessage.trim();
    return localizedErrorText({
      reason: error.reason,
      code: error.code,
      status: error.status,
      fallback: '未能完成请求，请重试。',
    });
  }
  if (isGenuineNetworkError(error)) return '网络连接中断，请重试。';
  return '未能完成请求，请重试。';
}

export function describeStreamError(error: {
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
}): string {
  return localizedErrorText({
    reason: error.reason,
    code: error.code,
    fallback: '伴读回合未能完成，请重试。',
  });
}

function newRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
    return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface CompanionTurnInput {
  readonly action: CompanionTurnAction;
  readonly text?: string;
  readonly stanceKey?: CompanionStanceKey;
  readonly selectionQuote?: CompanionSelectionQuote;
  readonly noteId?: string;
}

interface CompanionInterjectionPayload {
  readonly text?: string;
  readonly selectionQuote?: CompanionSelectionQuote;
  readonly noteId?: string;
  readonly chapterId?: string;
}

export function useCompanionThread({
  bookId,
  currentPhysicalPage,
  client = companionClient,
}: {
  readonly bookId: string;
  readonly currentPhysicalPage: number;
  readonly client?: CompanionThreadClient;
}) {
  const [threads, setThreads] = useState<readonly CompanionThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CompanionThreadDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [settingsPending, setSettingsPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [streamingThought, setStreamingThought] = useState('');
  const [pendingUserText, setPendingUserText] = useState('');
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);

  const mountedRef = useRef(true);
  const detailSeqRef = useRef(0);
  const settingsPendingRef = useRef(0);
  const mutatingRef = useRef(false);
  const confirmingRef = useRef(false);
  const pendingConfirmEventRef = useRef<string | null>(null);
  const turnControllerRef = useRef<AbortController | null>(null);
  const pendingRequestIdRef = useRef<string | null>(null);
  const activeThreadRef = useRef<string | null>(null);

  useEffect(() => {
    activeThreadRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    pendingConfirmEventRef.current =
      detail?.pendingConfirmDraft?.eventId ?? null;
  }, [detail?.pendingConfirmDraft?.eventId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      turnControllerRef.current?.abort();
      const threadId = activeThreadRef.current;
      const requestId = pendingRequestIdRef.current;
      if (threadId && requestId)
        void client.cancel(bookId, threadId, requestId).catch(() => undefined);
    };
  }, [bookId, client]);

  const refreshThreads = useCallback(
    async (signal?: AbortSignal) => {
      const response = await client.listThreads(bookId, signal);
      if (!mountedRef.current) return response.threads;
      setThreads(response.threads);
      setRefreshError('');
      return response.threads;
    },
    [bookId, client],
  );

  const loadDetail = useCallback(
    async (
      threadId: string,
      options?: { readonly quiet?: boolean },
    ): Promise<CompanionThreadDetail | null> => {
      const seq = ++detailSeqRef.current;
      if (!options?.quiet) setDetailLoading(true);
      try {
        const response = await client.getThread(bookId, threadId);
        if (!mountedRef.current || seq !== detailSeqRef.current) return null;
        setDetail(response.detail);
        setActiveThreadId(threadId);
        setLoadError('');
        return response.detail;
      } catch (failure) {
        if (!mountedRef.current || seq !== detailSeqRef.current) return null;
        setLoadError(describeError(failure));
        return null;
      } finally {
        if (mountedRef.current && seq === detailSeqRef.current)
          setDetailLoading(false);
      }
    },
    [bookId, client],
  );

  const reload = useCallback(() => {
    setLoading(true);
    setRefreshError('');
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function run() {
      try {
        const response = await client.listThreads(bookId, controller.signal);
        if (!active) return;
        setThreads(response.threads);
        setRefreshError('');
        const first = response.threads[0];
        if (first) {
          const detailResponse = await client.getThread(
            bookId,
            first.id,
            controller.signal,
          );
          if (!active) return;
          detailSeqRef.current += 1;
          setDetail(detailResponse.detail);
          setActiveThreadId(first.id);
        } else {
          detailSeqRef.current += 1;
          setDetail(null);
          setActiveThreadId(null);
        }
        setLoadError('');
        setLoading(false);
      } catch (failure) {
        if (!active) return;
        setLoadError(describeError(failure));
        setLoading(false);
      }
    }
    void run();
    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId, attempt, client]);

  const selectThread = useCallback(
    async (threadId: string) => {
      if (busy || threadId === activeThreadId) return;
      setError('');
      setNotice('');
      setRefreshError('');
      setDetail(null);
      setActiveThreadId(threadId);
      await loadDetail(threadId);
    },
    [activeThreadId, busy, loadDetail],
  );

  const createThreadRequest = useCallback(
    async (payload: CompanionCreateThreadRequest) => {
      if (busy || mutatingRef.current) return null;
      mutatingRef.current = true;
      setMutating(true);
      setError('');
      setNotice('');
      setRefreshError('');
      const seq = ++detailSeqRef.current;
      try {
        const response = await client.createThread(bookId, payload);
        if (!mountedRef.current) return null;
        if (seq === detailSeqRef.current) {
          setDetail(response.detail);
          setActiveThreadId(response.detail.thread.id);
          setLoadError('');
        }
        try {
          await refreshThreads();
        } catch (failure) {
          if (mountedRef.current)
            setRefreshError(
              `已新建伴读对话，但刷新对话列表失败：${describeError(failure)}`,
            );
        }
        return response.detail;
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        return null;
      } finally {
        mutatingRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [bookId, busy, client, refreshThreads],
  );

  const createThread = useCallback(
    async (chapterId?: string, title?: string) =>
      createThreadRequest({
        ...(chapterId ? { chapterId } : {}),
        ...(title ? { title } : {}),
      }),
    [createThreadRequest],
  );

  const createThreadAtPage = useCallback(
    async (physicalPage: number) => createThreadRequest({ physicalPage }),
    [createThreadRequest],
  );

  const renameThread = useCallback(
    async (title: string) => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy || mutatingRef.current) return;
      const seq = ++detailSeqRef.current;
      settingsPendingRef.current += 1;
      setSettingsPending(true);
      setError('');
      try {
        const response = await client.updateThread(bookId, threadId, {
          title,
        });
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setDetail((current) =>
          current && current.thread.id === threadId
            ? { ...current, thread: response.detail.thread }
            : current,
        );
        setThreads((current) =>
          current.map((thread) =>
            thread.id === threadId ? response.detail.thread : thread,
          ),
        );
      } catch (failure) {
        if (mountedRef.current && seq === detailSeqRef.current)
          setError(describeError(failure));
      } finally {
        settingsPendingRef.current = Math.max(
          0,
          settingsPendingRef.current - 1,
        );
        if (mountedRef.current && settingsPendingRef.current === 0)
          setSettingsPending(false);
      }
    },
    [bookId, busy, client],
  );

  const deleteThread = useCallback(
    async (threadId: string) => {
      setError('');
      setRefreshError('');
      const wasActive = activeThreadRef.current === threadId;
      try {
        await client.deleteThread(bookId, threadId);
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        throw failure;
      }
      if (!mountedRef.current) return;
      const seq = wasActive ? ++detailSeqRef.current : detailSeqRef.current;
      setThreads((current) =>
        current.filter((thread) => thread.id !== threadId),
      );
      if (wasActive) {
        setDetail(null);
        setActiveThreadId(null);
        setLoadError('');
      }
      try {
        const remaining = await refreshThreads();
        if (!mountedRef.current) return;
        if (wasActive && seq === detailSeqRef.current && remaining[0])
          await loadDetail(remaining[0].id);
      } catch (failure) {
        if (!mountedRef.current) return;
        setRefreshError(
          `已删除这条伴读对话，但刷新对话列表失败：${describeError(failure)}`,
        );
      }
    },
    [bookId, client, loadDetail, refreshThreads],
  );

  const retryThreadList = useCallback(async () => {
    setRefreshError('');
    try {
      const remaining = await refreshThreads();
      if (!mountedRef.current) return;
      if (!activeThreadRef.current && remaining[0])
        await loadDetail(remaining[0].id);
    } catch (failure) {
      if (mountedRef.current)
        setRefreshError(`刷新对话列表失败：${describeError(failure)}`);
    }
  }, [loadDetail, refreshThreads]);

  const updateThreadSettings = useCallback(
    async (patch: {
      readonly trackMode?: CompanionTrackMode;
      readonly intensity?: CompanionIntensity;
    }) => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy || mutatingRef.current) return;
      const seq = ++detailSeqRef.current;
      settingsPendingRef.current += 1;
      setSettingsPending(true);
      setError('');
      try {
        const response = await client.updateThread(bookId, threadId, patch);
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setDetail((current) =>
          current && current.thread.id === threadId ? response.detail : current,
        );
        setThreads((current) =>
          current.map((thread) =>
            thread.id === threadId ? response.detail.thread : thread,
          ),
        );
      } catch (failure) {
        if (mountedRef.current && seq === detailSeqRef.current)
          setError(describeError(failure));
      } finally {
        settingsPendingRef.current = Math.max(
          0,
          settingsPendingRef.current - 1,
        );
        if (mountedRef.current && settingsPendingRef.current === 0)
          setSettingsPending(false);
      }
    },
    [bookId, busy, client],
  );

  const refreshThreadDetail = useCallback(async () => {
    const threadId = activeThreadRef.current;
    if (!threadId) return null;
    return loadDetail(threadId, { quiet: true });
  }, [loadDetail]);

  const switchChapter = useCallback(
    async (chapterId: string) => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy || mutatingRef.current) return;
      mutatingRef.current = true;
      setMutating(true);
      setError('');
      setNotice('');
      const seq = ++detailSeqRef.current;
      try {
        const response = await client.updateThread(bookId, threadId, {
          chapterId,
        });
        if (!mountedRef.current) return;
        if (seq === detailSeqRef.current) {
          setDetail(response.detail);
          setLoadError('');
        }
        setThreads((current) =>
          current.map((thread) =>
            thread.id === threadId ? response.detail.thread : thread,
          ),
        );
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
      } finally {
        mutatingRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [bookId, busy, client],
  );

  const sendTurn = useCallback(
    async (
      input: CompanionTurnInput,
      options?: { readonly threadId?: string },
    ): Promise<boolean> => {
      const threadId = options?.threadId ?? activeThreadRef.current;
      if (!threadId || busy) return false;
      if (options?.threadId) activeThreadRef.current = options.threadId;
      const requestId = newRequestId();
      const controller = new AbortController();
      turnControllerRef.current = controller;
      pendingRequestIdRef.current = requestId;
      setBusy(true);
      setError('');
      setNotice('');
      setStreamingText('');
      setStreamingThought('');
      setPendingUserText(input.text?.trim() || '');
      let streamError: {
        readonly code?: string;
        readonly reason?: string;
        readonly message?: string;
      } | null = null;
      let canceled = false;
      let terminal = false;
      try {
        await client.turn(
          bookId,
          threadId,
          {
            requestId,
            action: input.action,
            ...(input.text !== undefined ? { text: input.text } : {}),
            ...(input.stanceKey !== undefined
              ? { stanceKey: input.stanceKey }
              : {}),
            ...(input.selectionQuote !== undefined
              ? { selectionQuote: input.selectionQuote }
              : {}),
            ...(input.noteId !== undefined ? { noteId: input.noteId } : {}),
            currentPhysicalPage,
          },
          (event) => {
            if (!mountedRef.current) return;
            if (event.type === 'thought_delta') {
              setStreamingThought((current) => current + event.text);
            } else if (event.type === 'text_delta') {
              setStreamingText((current) => current + event.text);
            } else if (event.type === 'done') {
              terminal = true;
              detailSeqRef.current += 1;
              setDetail((current) => {
                if (!current || current.thread.id !== threadId) return current;
                const existingIds = new Set(
                  current.messages.map((message) => message.id),
                );
                const appended = event.messages.filter(
                  (message) => !existingIds.has(message.id),
                );
                return {
                  ...current,
                  thread: event.thread,
                  cursor: event.cursor,
                  activeBeatSpan: event.activeBeatSpan,
                  needsLessonUpgrade: event.needsLessonUpgrade,
                  pendingConfirmDraft: event.pendingConfirmDraft,
                  messages: [...current.messages, ...appended],
                };
              });
              setThreads((current) => {
                const others = current.filter(
                  (thread) => thread.id !== event.thread.id,
                );
                return [event.thread, ...others];
              });
            } else if (event.type === 'canceled') {
              canceled = true;
              terminal = true;
            } else if (event.type === 'error') {
              terminal = true;
              streamError = event.error.error;
            }
          },
          controller.signal,
        );
        if (!mountedRef.current) return false;
        if (streamError) {
          setError(describeStreamError(streamError));
          return false;
        }
        if (canceled) {
          setNotice('已停止生成。');
          return false;
        }
        if (!terminal) {
          setError('连接中断，请重试。');
          return false;
        }
        return true;
      } catch (failure) {
        if (!mountedRef.current) return false;
        if (
          controller.signal.aborted ||
          (failure instanceof DOMException && failure.name === 'AbortError')
        ) {
          setNotice('已停止生成。');
          return false;
        }
        setError(describeError(failure));
        return false;
      } finally {
        if (turnControllerRef.current === controller)
          turnControllerRef.current = null;
        if (pendingRequestIdRef.current === requestId)
          pendingRequestIdRef.current = null;
        if (mountedRef.current) {
          setBusy(false);
          setStreamingText('');
          setStreamingThought('');
          setPendingUserText('');
        }
      }
    },
    [bookId, busy, client, currentPhysicalPage],
  );

  const confirmPending = useCallback(
    async (options: {
      readonly adjustments?: Readonly<Record<string, PointAdjustmentAction>>;
      readonly downgradeAll?: boolean;
      readonly updateConfirmed?: boolean;
    }): Promise<boolean> => {
      const threadId = activeThreadRef.current;
      const eventId = pendingConfirmEventRef.current;
      if (
        !threadId ||
        !eventId ||
        busy ||
        mutatingRef.current ||
        confirmingRef.current
      )
        return false;
      confirmingRef.current = true;
      setConfirming(true);
      setError('');
      setNotice('');
      try {
        const response = await client.confirm(bookId, threadId, {
          eventId,
          requestId: newRequestId(),
          ...(options.adjustments
            ? { adjustments: { ...options.adjustments } }
            : {}),
          ...(options.downgradeAll !== undefined
            ? { downgradeAll: options.downgradeAll }
            : {}),
          ...(options.updateConfirmed !== undefined
            ? { updateConfirmed: options.updateConfirmed }
            : {}),
        });
        if (!mountedRef.current) return false;
        setDetail((current) =>
          current && current.thread.id === threadId ? response.detail : current,
        );
        setThreads((current) => {
          const others = current.filter(
            (thread) => thread.id !== response.detail.thread.id,
          );
          return [response.detail.thread, ...others];
        });
        return true;
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        return false;
      } finally {
        confirmingRef.current = false;
        if (mountedRef.current) setConfirming(false);
      }
    },
    [bookId, busy, client],
  );

  const backtrack = useCallback(
    async (beforeMessageId: string): Promise<boolean> => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy || mutatingRef.current || confirmingRef.current)
        return false;
      mutatingRef.current = true;
      setMutating(true);
      setError('');
      setNotice('');
      const seq = ++detailSeqRef.current;
      try {
        const response = await client.backtrack(bookId, threadId, {
          beforeMessageId,
        });
        if (!mountedRef.current) return false;
        if (seq === detailSeqRef.current) {
          setDetail(response.detail);
          setActiveThreadId(response.detail.thread.id);
          activeThreadRef.current = response.detail.thread.id;
          setLoadError('');
        }
        setThreads((current) => [
          response.detail.thread,
          ...current.filter(
            (thread) => thread.id !== response.detail.thread.id,
          ),
        ]);
        setNotice('已从此处分叉新对话，原对话保持不变。');
        return true;
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        return false;
      } finally {
        mutatingRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [bookId, busy, client],
  );

  const askInterjection = useCallback(
    (payload: CompanionInterjectionPayload): boolean => {
      if (
        busy ||
        mutatingRef.current ||
        confirmingRef.current ||
        turnControllerRef.current !== null
      )
        return false;
      void (async () => {
        let threadId = activeThreadRef.current;
        if (!threadId) {
          const created = await createThread(payload.chapterId);
          if (!created) return;
          threadId = created.thread.id;
          activeThreadRef.current = threadId;
        }
        await sendTurn(
          {
            action: 'interjection',
            ...(payload.text !== undefined ? { text: payload.text } : {}),
            ...(payload.selectionQuote
              ? { selectionQuote: payload.selectionQuote }
              : {}),
            ...(payload.noteId ? { noteId: payload.noteId } : {}),
          },
          { threadId },
        );
      })();
      return true;
    },
    [busy, createThread, sendTurn],
  );

  const cancel = useCallback(() => {
    const threadId = activeThreadRef.current;
    const requestId = pendingRequestIdRef.current;
    turnControllerRef.current?.abort();
    if (threadId && requestId)
      void client.cancel(bookId, threadId, requestId).catch(() => undefined);
  }, [bookId, client]);

  const activeDetail =
    detail && activeThreadId && detail.thread.id === activeThreadId
      ? detail
      : null;
  const activeThread =
    activeDetail?.thread ??
    threads.find((thread) => thread.id === activeThreadId) ??
    null;
  const cursor: CompanionCursor | null = activeDetail?.cursor ?? null;

  return {
    threads,
    activeThreadId,
    activeThread,
    detail: activeDetail,
    messages: activeDetail?.messages ?? [],
    cursor,
    activeBeatSpan: activeDetail?.activeBeatSpan ?? null,
    needsLessonUpgrade: activeDetail?.needsLessonUpgrade ?? false,
    loading,
    detailLoading,
    busy,
    mutating: mutating || settingsPending,
    confirming,
    error,
    notice,
    refreshError,
    loadError,
    streamingText,
    streamingThought,
    pendingUserText,
    reload,
    retryThreadList,
    selectThread,
    createThread,
    createThreadAtPage,
    renameThread,
    deleteThread,
    updateThreadSettings,
    refreshThreadDetail,
    switchChapter,
    sendTurn,
    askInterjection,
    backtrack,
    confirmPending,
    cancel,
  };
}
