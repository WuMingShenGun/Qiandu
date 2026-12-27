import { useEffect, useRef, useState } from 'react';
import type { BookSummary, ReviewFreezeStateView } from '@qiandu/shared';
import { libraryClient } from '../lib/library-client.ts';
import { reviewClient } from '../lib/review-client.ts';

function localTimeInput() {
  const now = new Date();
  const tzOffsetMinutes = -now.getTimezoneOffset();
  const localDay = new Date(now.getTime() + tzOffsetMinutes * 60_000)
    .toISOString()
    .slice(0, 10);
  return { localDay, tzOffsetMinutes };
}

export function VacationBufferBar({
  freezeState,
  busy,
  onRefresh,
  onError,
}: {
  freezeState: ReviewFreezeStateView;
  busy: boolean;
  onRefresh: () => void | Promise<void>;
  onError: (message: string) => void;
}) {
  const [actionBusy, setActionBusy] = useState(false);
  const [postponeOpen, setPostponeOpen] = useState(false);
  const [books, setBooks] = useState<readonly BookSummary[]>([]);
  const [booksLoaded, setBooksLoaded] = useState(false);
  const [selectedBookId, setSelectedBookId] = useState('');
  const [customDays, setCustomDays] = useState('3');
  const [feedback, setFeedback] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!postponeOpen || booksLoaded) return;
    const controller = new AbortController();
    void libraryClient
      .listBooks({ signal: controller.signal })
      .then((result) => {
        if (!mounted.current) return;
        const cognitiveBooks = result.books.filter(
          (book) => book.readingMode === 'cognitive',
        );
        setBooks(cognitiveBooks);
        setBooksLoaded(true);
        setSelectedBookId((prev) => prev || cognitiveBooks[0]?.id || '');
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted || !mounted.current) return;
        onError(
          failure instanceof Error ? failure.message : '无法加载书籍列表',
        );
      });
    return () => controller.abort();
  }, [postponeOpen, booksLoaded, onError]);

  const disabled = busy || actionBusy;

  async function runFreezeAction(
    action: () => Promise<string>,
    fallbackMessage: string,
  ) {
    setActionBusy(true);
    setFeedback('');
    onError('');
    try {
      const message = await action();
      await onRefresh();
      if (mounted.current) setFeedback(message);
    } catch (failure) {
      if (mounted.current) {
        onError(failure instanceof Error ? failure.message : fallbackMessage);
      }
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }

  function handlePause() {
    void runFreezeAction(async () => {
      await reviewClient.pauseVacation();
      return '已开启休假免扰，复习到期日将在结束休假时自动顺延。';
    }, '开启休假免扰失败');
  }

  function handleResume() {
    void runFreezeAction(async () => {
      const response = await reviewClient.resumeVacation(localTimeInput());
      if (response.backlogSoftLandingUntilDay) {
        return `已结束休假，顺延 ${response.shiftedDays} 天（${response.affectedItems} 条）；已开启归来缓冲期至 ${response.backlogSoftLandingUntilDay}。`;
      }
      return `已结束休假，顺延 ${response.shiftedDays} 天（${response.affectedItems} 条）。`;
    }, '结束休假失败');
  }

  function handleClearSoftLanding() {
    void runFreezeAction(async () => {
      await reviewClient.clearSoftLanding();
      return '已提前结束归来缓冲期，恢复每日新知入队。';
    }, '恢复每日新知失败');
  }

  function handlePostpone(days: number) {
    if (!selectedBookId) {
      onError('请先选择需要顺延的书籍');
      return;
    }
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      onError('顺延天数需为 1 到 365 之间的整数');
      return;
    }
    void runFreezeAction(async () => {
      const response = await reviewClient.postponeDue({
        scope: 'book',
        bookId: selectedBookId,
        days,
        ...localTimeInput(),
      });
      setPostponeOpen(false);
      return `已将所选书籍的 ${response.affectedItems} 条复习项顺延 ${days} 天（至 ${response.postponedUntilAt.slice(0, 10)}）。`;
    }, '按书顺延失败');
  }

  if (freezeState.vacationPausedAt !== null) {
    const startDay = freezeState.vacationPausedAt.slice(0, 10);
    return (
      <section
        aria-label="休假免扰状态"
        data-freeze-mode="paused"
        className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50/80 p-4 text-amber-950"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium">
            休假免扰中（始于 {startDay}）·
            复习到期日将在结束休假时自动顺延，记忆参数不受影响
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={handleResume}
            className="rounded-lg bg-amber-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
          >
            结束休假并恢复复习
          </button>
        </div>
        {feedback && (
          <p role="status" className="text-xs text-amber-900">
            {feedback}
          </p>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label="休假与顺延"
      data-freeze-mode={
        freezeState.isSoftLandingActive ? 'soft_landing' : 'normal'
      }
      className="space-y-3 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-4"
    >
      {freezeState.isSoftLandingActive &&
        freezeState.backlogSoftLandingUntilDay && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-sm text-amber-950">
            <p>
              归来缓冲期（至 {freezeState.backlogSoftLandingUntilDay}
              ）：暂停新知识点入队，优先清理待安排复习
            </p>
            <button
              type="button"
              disabled={disabled}
              onClick={handleClearSoftLanding}
              className="rounded-lg border border-amber-400 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 disabled:opacity-50"
            >
              立即恢复每日新知
            </button>
          </div>
        )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={handlePause}
          className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-sm font-medium text-[var(--qiandu-ink)] disabled:opacity-50"
        >
          开启休假免扰
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-expanded={postponeOpen}
          onClick={() => setPostponeOpen((open) => !open)}
          className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-sm font-medium text-[var(--qiandu-ink)] disabled:opacity-50"
        >
          按书顺延到期
        </button>
      </div>
      {postponeOpen && (
        <div className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 text-sm">
          {!booksLoaded ? (
            <p className="text-xs text-[var(--qiandu-muted)]">正在加载书籍…</p>
          ) : books.length === 0 ? (
            <p className="text-xs text-[var(--qiandu-muted)]">
              暂无可顺延的认知理解书籍
            </p>
          ) : (
            <>
              <label className="flex flex-col gap-1 text-xs text-[var(--qiandu-muted)]">
                <span>选择书籍</span>
                <select
                  value={selectedBookId}
                  onChange={(event) => setSelectedBookId(event.target.value)}
                  className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1.5 text-sm text-[var(--qiandu-ink)]"
                >
                  {books.map((book) => (
                    <option key={book.id} value={book.id}>
                      {book.title}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handlePostpone(3)}
                  className="rounded-lg border border-[var(--qiandu-border)] px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                >
                  +3 天
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handlePostpone(7)}
                  className="rounded-lg border border-[var(--qiandu-border)] px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                >
                  +7 天
                </button>
                <label className="flex items-center gap-1.5 text-xs text-[var(--qiandu-muted)]">
                  <span>自定义</span>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={customDays}
                    onChange={(event) => setCustomDays(event.target.value)}
                    aria-label="自定义顺延天数"
                    className="w-16 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs text-[var(--qiandu-ink)]"
                  />
                  <span>天</span>
                </label>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handlePostpone(Number(customDays))}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
                >
                  确认顺延
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {feedback && (
        <p role="status" className="text-xs text-[var(--qiandu-muted)]">
          {feedback}
        </p>
      )}
    </section>
  );
}
