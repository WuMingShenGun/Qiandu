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
import { QuizConfigForm } from './QuizConfigForm.tsx';
import { QuizActiveCard } from './QuizActiveCard.tsx';
import { QuizVerdictCard } from './QuizVerdictCard.tsx';

export function QuizWorkshopView({ bookId }: { bookId: string }) {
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
      .catch((e: unknown) =>
        setError(
          formatApiErrorMessage({
            status: (e as { status?: number }).status,
            code: (e as { code?: string }).code,
            fallback: '无法加载演练工坊',
          }).userMessage,
        ),
      );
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
  if (book && book.readingMode !== 'cognitive')
    return <main className="p-8">此书暂不开放深度测验工坊。</main>;
  return (
    <main className="mx-auto max-w-4xl space-y-5 px-4 py-8 font-sans">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <a href={`#/books/${encodeURIComponent(bookId)}`} className="text-xs">
            返回书籍详情
          </a>
          <h1 className="font-serif text-2xl">深度测验工坊</h1>
          {book && <p className="text-sm">《{book.title}》</p>}
        </div>
        <a
          href={`#/books/${encodeURIComponent(bookId)}/read`}
          className="rounded border px-3 py-2"
        >
          前往阅读器
        </a>
      </header>
      <nav className="flex gap-2">
        <button onClick={() => setMode('new')}>新建演练</button>
        <button onClick={() => setMode('history')}>历史演练记录</button>
      </nav>
      {error && (
        <p role="alert" className="rounded border p-3">
          {error}
        </p>
      )}
      {!aiAvailable && mode === 'new' && !detail && (
        <p role="status" className="rounded border p-3">
          {navigator.onLine
            ? '请开启 AI 功能并允许本书内容外发后生成演练。'
            : '当前离线，恢复网络后可生成演练。'}
        </p>
      )}
      {mode === 'history' ? (
        <ul className="space-y-2">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                className="w-full rounded border p-3 text-left"
                onClick={() => void open(s.id)}
              >
                {new Date(s.createdAt).toLocaleString('zh-CN')} ·{' '}
                {s.answeredCount}/{s.itemCount} 题
              </button>
            </li>
          ))}
        </ul>
      ) : detail && item ? (
        <>
          <nav aria-label="题目导航" className="flex gap-2">
            {detail.items.map((entry, index) => (
              <button
                key={entry.id}
                aria-current={index === current ? 'step' : undefined}
                onClick={() => setCurrent(index)}
                className="rounded border px-3 py-1"
              >
                {entry.itemIndex}
                {entry.answeredAt ? ' ✓' : ' ·'}
              </button>
            ))}
          </nav>
          {item.answeredAt ? (
            <QuizVerdictCard
              item={item}
              onFollowup={(message) => void followup(message)}
              onSync={() => void sync()}
              onSaveNote={() => void save()}
            />
          ) : (
            <QuizActiveCard
              item={item}
              busy={busy}
              thought={thought}
              feedback={feedback}
              onSubmit={(stance, answer) => void grade(stance, answer)}
              onCancel={() => controller?.abort()}
            />
          )}
        </>
      ) : (
        <QuizConfigForm
          chapters={chapters}
          allowAiReadNotes={allowNotes}
          disabled={loading || !aiAvailable}
          onCreate={(request) => void create(request)}
        />
      )}
    </main>
  );
}
