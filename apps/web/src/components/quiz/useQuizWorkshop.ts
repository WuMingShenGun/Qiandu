import { useEffect, useRef, useState } from 'react';
import type {
  BookChapterSummary,
  BookSummary,
  QuizSessionDetailResponse,
  QuizSessionSummary,
  QuizGradeStreamEvent,
  QuizFollowupStreamEvent,
  CreateQuizSessionRequest,
  QuizStance,
} from '@qiandu/shared';
import { ApiClientError, authClient } from '../../lib/auth-client.ts';
import { libraryClient } from '../../lib/library-client.ts';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { quizClient } from '../../lib/quiz-client.ts';

function formatError(err: unknown, fallback?: string): string {
  if (err instanceof ApiClientError) {
    return formatApiErrorMessage({
      status: err.status,
      code: err.code,
      reason: err.reason,
      rawMessage: err.message,
      fallback,
    }).userMessage;
  }
  return formatApiErrorMessage({
    rawMessage: err instanceof Error ? err.message : null,
    fallback,
  }).userMessage;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function useQuizWorkshop(bookId: string) {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [chapters, setChapters] = useState<readonly BookChapterSummary[]>([]);
  const [sessions, setSessions] = useState<readonly QuizSessionSummary[]>([]);
  const [detail, setDetail] = useState<QuizSessionDetailResponse | null>(null);
  const [mode, setMode] = useState<'new' | 'history'>('new');
  const [loading, setLoading] = useState(false);
  const [aiAvailable, setAiAvailable] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [thought, setThought] = useState('');
  const [feedback, setFeedback] = useState('');
  const [followupBusy, setFollowupBusy] = useState(false);
  const [followupFeedback, setFollowupFeedback] = useState('');
  const [current, setCurrent] = useState(0);
  const [allowNotes, setAllowNotes] = useState(false);

  const bookIdRef = useRef(bookId);
  const mountedRef = useRef(true);
  const gradeAbortRef = useRef<AbortController | null>(null);
  const followupAbortRef = useRef<AbortController | null>(null);
  const actionControllersRef = useRef<Set<AbortController>>(new Set());

  const isStale = (requestedBookId: string, signal?: AbortSignal) =>
    !mountedRef.current ||
    bookIdRef.current !== requestedBookId ||
    Boolean(signal?.aborted);

  const trackController = (controller: AbortController) => {
    actionControllersRef.current.add(controller);
    return () => {
      actionControllersRef.current.delete(controller);
    };
  };

  useEffect(() => {
    mountedRef.current = true;
    bookIdRef.current = bookId;
    const requestedBookId = bookId;
    const abort = new AbortController();
    const controllers = actionControllersRef.current;
    void Promise.all([
      libraryClient.getBookDetail(bookId, abort.signal),
      authClient.getPrivacyReadingSettings(abort.signal),
      capabilitiesClient.getCapabilities({ bookId, signal: abort.signal }),
      quizClient.listQuizSessions(bookId, abort.signal),
    ])
      .then(([result, privacy, capabilities, list]) => {
        if (isStale(requestedBookId, abort.signal)) return;
        setError('');
        setBook(result.book);
        setChapters(result.chapters);
        setAllowNotes(privacy.allowAiReadNotes);
        setAiAvailable(
          capabilities.aiEnabled &&
            result.book.allowOutboundContent &&
            navigator.onLine,
        );
        setSessions(list.sessions);
      })
      .catch((e: unknown) => {
        if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
        setError(formatError(e, '无法加载演练工坊'));
      });
    return () => {
      mountedRef.current = false;
      abort.abort();
      gradeAbortRef.current?.abort();
      gradeAbortRef.current = null;
      followupAbortRef.current?.abort();
      followupAbortRef.current = null;
      for (const active of controllers) {
        active.abort();
      }
      controllers.clear();
    };
  }, [bookId]);

  async function create(request: CreateQuizSessionRequest) {
    const requestedBookId = bookId;
    const abort = new AbortController();
    const untrack = trackController(abort);
    setLoading(true);
    setError('');
    try {
      const result = await quizClient.createQuizSession(
        requestedBookId,
        request,
        abort.signal,
      );
      if (isStale(requestedBookId, abort.signal)) return;
      setDetail(result);
      setCurrent(0);
      setMode('new');
      setSessions((old) => [result.session, ...old]);
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
      setError(formatError(e, '暂时无法生成演练'));
    } finally {
      untrack();
      if (!isStale(requestedBookId)) setLoading(false);
    }
  }

  async function open(id: string): Promise<boolean> {
    const requestedBookId = bookId;
    const abort = new AbortController();
    const untrack = trackController(abort);
    try {
      const next = await quizClient.getQuizSession(
        requestedBookId,
        id,
        abort.signal,
      );
      if (isStale(requestedBookId, abort.signal)) return false;
      setDetail(next);
      setCurrent(0);
      setMode('new');
      return true;
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) {
        return false;
      }
      setError(formatError(e));
      return false;
    } finally {
      untrack();
    }
  }

  const item = detail?.items[current];

  async function grade(stance: QuizStance | null, answer: string) {
    if (!item || !detail || gradeAbortRef.current) return;
    const requestedBookId = bookId;
    const abort = new AbortController();
    gradeAbortRef.current = abort;
    setBusy(true);
    setError('');
    setThought('');
    setFeedback('');
    try {
      const result = await quizClient.streamGradeQuizItem(
        requestedBookId,
        detail.session.id,
        item.id,
        {
          requestId: crypto.randomUUID(),
          userStance: stance,
          answerText: answer,
        },
        abort.signal,
        (event: QuizGradeStreamEvent) => {
          if (isStale(requestedBookId, abort.signal)) return;
          if (event.type === 'thought_delta') setThought((v) => v + event.text);
          if (event.type === 'text_delta') setFeedback((v) => v + event.text);
        },
      );
      if (isStale(requestedBookId, abort.signal)) return;
      setDetail((old) =>
        old
          ? {
              ...old,
              session: { ...old.session, status: result.sessionStatus },
              items: old.items.map((v) => (v.id === item.id ? result.item : v)),
            }
          : old,
      );
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
      setError(formatError(e));
    } finally {
      if (gradeAbortRef.current === abort) gradeAbortRef.current = null;
      if (!isStale(requestedBookId)) setBusy(false);
    }
  }

  function abortGrade() {
    gradeAbortRef.current?.abort();
  }

  async function followup(message: string) {
    if (!item || !detail || followupAbortRef.current) return;
    const requestedBookId = bookId;
    const abort = new AbortController();
    followupAbortRef.current = abort;
    setFollowupBusy(true);
    setError('');
    setFollowupFeedback('');
    try {
      const result = await quizClient.streamFollowupQuizItem(
        requestedBookId,
        detail.session.id,
        item.id,
        { message },
        abort.signal,
        (event: QuizFollowupStreamEvent) => {
          if (isStale(requestedBookId, abort.signal)) return;
          if (event.type === 'text_delta') {
            setFollowupFeedback((v) => v + event.text);
          }
        },
      );
      if (isStale(requestedBookId, abort.signal)) return;
      setDetail((old) =>
        old
          ? {
              ...old,
              items: old.items.map((v) => (v.id === item.id ? result.item : v)),
            }
          : old,
      );
      setFollowupFeedback('');
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
      setError(formatError(e));
    } finally {
      if (followupAbortRef.current === abort) followupAbortRef.current = null;
      if (!isStale(requestedBookId)) setFollowupBusy(false);
    }
  }

  function abortFollowup() {
    followupAbortRef.current?.abort();
  }

  async function sync(objectIds?: readonly string[]) {
    if (!item || !detail) return;
    const requestedBookId = bookId;
    const abort = new AbortController();
    const untrack = trackController(abort);
    setError('');
    let mutated = false;
    try {
      const res = await quizClient.syncQuizItemToReview(
        requestedBookId,
        detail.session.id,
        item.id,
        objectIds ? { objectIds } : {},
        abort.signal,
      );
      mutated = true;
      if (isStale(requestedBookId, abort.signal)) return;
      setDetail((old) =>
        old
          ? {
              ...old,
              items: old.items.map((v) =>
                v.id === item.id ? { ...v, fsrsSyncedAt: res.fsrsSyncedAt } : v,
              ),
            }
          : old,
      );
      const refreshed = await quizClient.getQuizSession(
        requestedBookId,
        detail.session.id,
        abort.signal,
      );
      if (!isStale(requestedBookId, abort.signal)) setDetail(refreshed);
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
      setError(
        mutated
          ? `已同步至复习进度，但刷新详情失败：${formatError(e)}`
          : formatError(e),
      );
    } finally {
      untrack();
    }
  }

  async function save() {
    if (!item || !detail) return;
    const requestedBookId = bookId;
    const abort = new AbortController();
    const untrack = trackController(abort);
    setError('');
    let mutated = false;
    try {
      const res = await quizClient.saveQuizItemAsNote(
        requestedBookId,
        detail.session.id,
        item.id,
        abort.signal,
      );
      mutated = true;
      if (isStale(requestedBookId, abort.signal)) return;
      setDetail((old) =>
        old
          ? {
              ...old,
              items: old.items.map((v) =>
                v.id === item.id ? { ...v, savedNoteId: res.note.id } : v,
              ),
            }
          : old,
      );
      const refreshed = await quizClient.getQuizSession(
        requestedBookId,
        detail.session.id,
        abort.signal,
      );
      if (!isStale(requestedBookId, abort.signal)) setDetail(refreshed);
    } catch (e) {
      if (isStale(requestedBookId, abort.signal) || isAbortError(e)) return;
      setError(
        mutated
          ? `已存为本书笔记，但刷新详情失败：${formatError(e)}`
          : formatError(e),
      );
    } finally {
      untrack();
    }
  }

  return {
    book,
    chapters,
    sessions,
    detail,
    mode,
    setMode,
    loading,
    aiAvailable,
    error,
    busy,
    thought,
    feedback,
    followupBusy,
    followupFeedback,
    current,
    setCurrent,
    allowNotes,
    abortGrade,
    abortFollowup,
    open,
    create,
    grade,
    followup,
    sync,
    save,
  };
}
