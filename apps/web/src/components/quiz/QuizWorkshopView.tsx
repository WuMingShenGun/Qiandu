import { QuizActiveCard } from './QuizActiveCard.tsx';
import { QuizConfigForm } from './QuizConfigForm.tsx';
import { QuizVerdictCard } from './QuizVerdictCard.tsx';
import { useQuizWorkshop } from './useQuizWorkshop.ts';

export function QuizWorkshopView({ bookId }: { bookId: string }) {
  const {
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
  } = useQuizWorkshop(bookId);
  const item = detail?.items[current];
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
          {sessions.map((session) => (
            <li key={session.id}>
              <button
                className="w-full rounded border p-3 text-left"
                onClick={() => void open(session.id)}
              >
                {new Date(session.createdAt).toLocaleString('zh-CN')} ·{' '}
                {session.answeredCount}/{session.itemCount} 题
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
                {entry.itemIndex + 1}
                {entry.answeredAt ? ' ✓' : ' ·'}
              </button>
            ))}
          </nav>
          {item.answeredAt ? (
            <QuizVerdictCard
              key={item.id}
              item={item}
              onFollowup={(message) => void followup(message)}
              onSync={() => void sync()}
              onSaveNote={() => void save()}
            />
          ) : (
            <QuizActiveCard
              key={item.id}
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
          loading={loading}
          disabled={loading || !aiAvailable}
          onCreate={(request) => void create(request)}
        />
      )}
    </main>
  );
}
