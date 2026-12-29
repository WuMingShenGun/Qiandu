import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CompanionCursor,
  CompanionIntensity,
  CompanionStanceKey,
  CompanionThreadDetail,
  CompanionThreadSummary,
  CompanionTrackMode,
  CompanionTurnAction,
} from '@qiandu/shared';
import { ApiClientError } from '../../../lib/auth-client.ts';
import { reasonText } from '../../../lib/error-messages.ts';
import { isGenuineNetworkError } from '../../../lib/network-error.ts';
import { companionClient } from '../../../lib/companion-client.ts';

function describeError(error: unknown): string {
  if (error instanceof ApiClientError) {
    const reason =
      error.reason && error.reason in reasonText
        ? reasonText[error.reason as keyof typeof reasonText]
        : '';
    return [reason, error.message].filter(Boolean).join(' · ');
  }
  if (isGenuineNetworkError(error)) return '网络连接中断，请重试。';
  if (error instanceof Error && error.message) return error.message;
  return '未能完成请求，请重试。';
}

function describeStreamError(error: {
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
}): string {
  const reason =
    error.reason && error.reason in reasonText
      ? reasonText[error.reason as keyof typeof reasonText]
      : '';
  return (
    [reason, error.message].filter(Boolean).join(' · ') ||
    '伴读回合未能完成，请重试。'
  );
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
}

export function useCompanionThread({
  bookId,
  currentPhysicalPage,
}: {
  readonly bookId: string;
  readonly currentPhysicalPage: number;
}) {
  const [threads, setThreads] = useState<readonly CompanionThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CompanionThreadDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [streamingThought, setStreamingThought] = useState('');
  const [pendingUserText, setPendingUserText] = useState('');
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);

  const mountedRef = useRef(true);
  const detailSeqRef = useRef(0);
  const turnControllerRef = useRef<AbortController | null>(null);
  const pendingRequestIdRef = useRef<string | null>(null);
  const activeThreadRef = useRef<string | null>(null);

  useEffect(() => {
    activeThreadRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      turnControllerRef.current?.abort();
      const threadId = activeThreadRef.current;
      const requestId = pendingRequestIdRef.current;
      if (threadId && requestId)
        void companionClient
          .cancel(bookId, threadId, requestId)
          .catch(() => undefined);
    };
  }, [bookId]);

  const refreshThreads = useCallback(
    async (signal?: AbortSignal) => {
      const response = await companionClient.listThreads(bookId, signal);
      if (!mountedRef.current) return response.threads;
      setThreads(response.threads);
      return response.threads;
    },
    [bookId],
  );

  const loadDetail = useCallback(
    async (threadId: string, options?: { readonly quiet?: boolean }) => {
      const seq = ++detailSeqRef.current;
      if (!options?.quiet) setDetailLoading(true);
      try {
        const response = await companionClient.getThread(bookId, threadId);
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setDetail(response.detail);
        setActiveThreadId(threadId);
        setLoadError('');
      } catch (failure) {
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setLoadError(describeError(failure));
      } finally {
        if (mountedRef.current && seq === detailSeqRef.current)
          setDetailLoading(false);
      }
    },
    [bookId],
  );

  const reload = useCallback(() => {
    setLoading(true);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function run() {
      try {
        const response = await companionClient.listThreads(
          bookId,
          controller.signal,
        );
        if (!active) return;
        setThreads(response.threads);
        const first = response.threads[0];
        if (first) {
          const detailResponse = await companionClient.getThread(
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
  }, [bookId, attempt]);

  const selectThread = useCallback(
    async (threadId: string) => {
      if (busy || threadId === activeThreadId) return;
      setError('');
      setNotice('');
      setActiveThreadId(threadId);
      await loadDetail(threadId);
    },
    [activeThreadId, busy, loadDetail],
  );

  const createThread = useCallback(
    async (chapterId?: string, title?: string) => {
      if (busy) return null;
      setError('');
      setNotice('');
      try {
        const response = await companionClient.createThread(bookId, {
          ...(chapterId ? { chapterId } : {}),
          ...(title ? { title } : {}),
        });
        if (!mountedRef.current) return null;
        detailSeqRef.current += 1;
        setDetail(response.detail);
        setActiveThreadId(response.detail.thread.id);
        await refreshThreads().catch(() => undefined);
        return response.detail;
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        return null;
      }
    },
    [bookId, busy, refreshThreads],
  );

  const renameThread = useCallback(
    async (title: string) => {
      const threadId = activeThreadRef.current;
      if (!threadId) return;
      setError('');
      try {
        const response = await companionClient.updateThread(bookId, threadId, {
          title,
        });
        if (!mountedRef.current) return;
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
        if (mountedRef.current) setError(describeError(failure));
      }
    },
    [bookId],
  );

  const deleteThread = useCallback(
    async (threadId: string) => {
      setError('');
      try {
        const wasActive = activeThreadRef.current === threadId;
        await companionClient.deleteThread(bookId, threadId);
        if (!mountedRef.current) return;
        const remaining = await refreshThreads();
        if (wasActive) {
          detailSeqRef.current += 1;
          setDetail(null);
          setActiveThreadId(null);
          if (remaining[0]) await loadDetail(remaining[0].id);
        }
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
        throw failure;
      }
    },
    [bookId, loadDetail, refreshThreads],
  );

  const updateThreadSettings = useCallback(
    async (patch: {
      readonly trackMode?: CompanionTrackMode;
      readonly intensity?: CompanionIntensity;
    }) => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy) return;
      setError('');
      try {
        const response = await companionClient.updateThread(
          bookId,
          threadId,
          patch,
        );
        if (!mountedRef.current) return;
        setDetail((current) =>
          current && current.thread.id === threadId
            ? {
                ...current,
                thread: response.detail.thread,
                cursor: response.detail.cursor,
              }
            : current,
        );
        setThreads((current) =>
          current.map((thread) =>
            thread.id === threadId ? response.detail.thread : thread,
          ),
        );
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
      }
    },
    [bookId, busy],
  );

  const switchChapter = useCallback(
    async (chapterId: string) => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy) return;
      setError('');
      setNotice('');
      try {
        const response = await companionClient.updateThread(bookId, threadId, {
          chapterId,
        });
        if (!mountedRef.current) return;
        detailSeqRef.current += 1;
        setDetail(response.detail);
        setThreads((current) =>
          current.map((thread) =>
            thread.id === threadId ? response.detail.thread : thread,
          ),
        );
      } catch (failure) {
        if (mountedRef.current) setError(describeError(failure));
      }
    },
    [bookId, busy],
  );

  const sendTurn = useCallback(
    async (input: CompanionTurnInput): Promise<boolean> => {
      const threadId = activeThreadRef.current;
      if (!threadId || busy) return false;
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
        await companionClient.turn(
          bookId,
          threadId,
          {
            requestId,
            action: input.action,
            ...(input.text !== undefined ? { text: input.text } : {}),
            ...(input.stanceKey !== undefined
              ? { stanceKey: input.stanceKey }
              : {}),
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
    [bookId, busy, currentPhysicalPage],
  );

  const cancel = useCallback(() => {
    const threadId = activeThreadRef.current;
    const requestId = pendingRequestIdRef.current;
    turnControllerRef.current?.abort();
    if (threadId && requestId)
      void companionClient
        .cancel(bookId, threadId, requestId)
        .catch(() => undefined);
  }, [bookId]);

  const activeThread =
    detail?.thread ??
    threads.find((thread) => thread.id === activeThreadId) ??
    null;
  const cursor: CompanionCursor | null = detail?.cursor ?? null;

  return {
    threads,
    activeThreadId,
    activeThread,
    detail,
    messages: detail?.messages ?? [],
    cursor,
    activeBeatSpan: detail?.activeBeatSpan ?? null,
    needsLessonUpgrade: detail?.needsLessonUpgrade ?? false,
    loading,
    detailLoading,
    busy,
    error,
    notice,
    loadError,
    streamingText,
    streamingThought,
    pendingUserText,
    reload,
    selectThread,
    createThread,
    renameThread,
    deleteThread,
    updateThreadSettings,
    switchChapter,
    sendTurn,
    cancel,
  };
}
