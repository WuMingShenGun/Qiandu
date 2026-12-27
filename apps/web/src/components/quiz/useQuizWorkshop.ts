import { useEffect, useState } from 'react';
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
import { libraryClient } from '../../lib/library-client.ts';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { authClient } from '../../lib/auth-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { quizClient } from '../../lib/quiz-client.ts';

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
  const [current, setCurrent] = useState(0);
  const [allowNotes, setAllowNotes] = useState(false);
  const [controller, setController] = useState<AbortController | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void Promise.all([
      libraryClient.getBookDetail(bookId, abort.signal),
      authClient.getPrivacyReadingSettings(abort.signal),
      capabilitiesClient.getCapabilities({ bookId, signal: abort.signal }),
      quizClient.listQuizSessions(bookId, abort.signal),
    ])
      .then(([result, privacy, capabilities, list]) => {
        if (abort.signal.aborted) return;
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
        if (abort.signal.aborted) return;
        setError(
          formatApiErrorMessage({
            status: (e as { status?: number }).status,
            code: (e as { code?: string }).code,
            fallback: '无法加载演练工坊',
          }).userMessage,
        );
      });
    return () => abort.abort();
  }, [bookId]);
  async function create(request: CreateQuizSessionRequest) {
    setLoading(true);
    setError('');
    try {
      const result = await quizClient.createQuizSession(bookId, request);
      setDetail(result);
      setCurrent(0);
      setMode('new');
      setSessions((old) => [result.session, ...old]);
    } catch (e) {
      setError(
        formatApiErrorMessage({
          status: (e as { status?: number }).status,
          code: (e as { code?: string }).code,
          fallback: '暂时无法生成演练',
        }).userMessage,
      );
    } finally {
      setLoading(false);
    }
  }
  async function open(id: string) {
    try {
      setDetail(await quizClient.getQuizSession(bookId, id));
      setCurrent(0);
      setMode('new');
    } catch (e) {
      setError(
        formatApiErrorMessage({
          status: (e as { status?: number }).status,
          code: (e as { code?: string }).code,
        }).userMessage,
      );
    }
  }
  const item = detail?.items[current];
  async function grade(stance: QuizStance | null, answer: string) {
    if (!item || !detail) return;
    const abort = new AbortController();
    setController(abort);
    setBusy(true);
    setThought('');
    setFeedback('');
    try {
      const result = await quizClient.streamGradeQuizItem(
        bookId,
        detail.session.id,
        item.id,
        {
          requestId: crypto.randomUUID(),
          userStance: stance,
          answerText: answer,
        },
        abort.signal,
        (event: QuizGradeStreamEvent) => {
          if (event.type === 'thought_delta') setThought((v) => v + event.text);
          if (event.type === 'text_delta') setFeedback((v) => v + event.text);
        },
      );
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
      if (!abort.signal.aborted)
        setError(
          formatApiErrorMessage({
            status: (e as { status?: number }).status,
            code: (e as { code?: string }).code,
          }).userMessage,
        );
    } finally {
      setBusy(false);
      setController(null);
    }
  }
  async function followup(message: string) {
    if (!item || !detail) return;
    try {
      const result = await quizClient.streamFollowupQuizItem(
        bookId,
        detail.session.id,
        item.id,
        { message },
        undefined,
        (event: QuizFollowupStreamEvent) => {
          if (event.type === 'text_delta') setFeedback((v) => v + event.text);
        },
      );
      setDetail((old) =>
        old
          ? {
              ...old,
              items: old.items.map((v) => (v.id === item.id ? result.item : v)),
            }
          : old,
      );
    } catch (e) {
      setError(
        formatApiErrorMessage({
          status: (e as { status?: number }).status,
          code: (e as { code?: string }).code,
        }).userMessage,
      );
    }
  }
  async function sync() {
    if (!item || !detail) return;
    try {
      await quizClient.syncQuizItemToReview(
        bookId,
        detail.session.id,
        item.id,
        {},
      );
      await open(detail.session.id);
    } catch (e) {
      setError(
        formatApiErrorMessage({
          status: (e as { status?: number }).status,
          code: (e as { code?: string }).code,
        }).userMessage,
      );
    }
  }
  async function save() {
    if (!item || !detail) return;
    try {
      await quizClient.saveQuizItemAsNote(bookId, detail.session.id, item.id);
      await open(detail.session.id);
    } catch (e) {
      setError(
        formatApiErrorMessage({
          status: (e as { status?: number }).status,
          code: (e as { code?: string }).code,
        }).userMessage,
      );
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
    current,
    setCurrent,
    allowNotes,
    controller,
    open,
    create,
    grade,
    followup,
    sync,
    save,
  };
}
