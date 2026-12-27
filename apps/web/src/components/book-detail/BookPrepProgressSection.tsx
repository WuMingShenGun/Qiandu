import { useEffect, useRef, useState } from 'react';
import {
  isTerminalJobStatus,
  type BookChapterSummary,
  type BookPrepResponse,
  type BookSummary,
  type CapabilitiesResponse,
  type ParseJobSummary,
  type PrepRerunStrategy,
  type SectionKind,
} from '@qiandu/shared';
import { prepClient } from '../../lib/prep-client.ts';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import { PrepChapterListSection } from './PrepChapterListSection.tsx';
import { PrepRerunDialog } from './PrepRerunDialog.tsx';
import { BookLearningRecordsSection } from './BookLearningRecordsSection.tsx';
import {
  blockedReasons,
  bookStatusLabels,
  hasExtractedKnowledge,
  hasPreparedStructure,
  languageHint,
} from './prep-state.ts';

interface Props {
  book: BookSummary;
  chapters: readonly BookChapterSummary[];
  capabilities: CapabilitiesResponse | null;
  redetectPending?: boolean;
  redetectNotice?: string | null;
  redetectError?: string | null;
  onRedetectChapters?: (clearExistingPrep: boolean) => void;
  onJump: (page: number) => void;
}

export function PrepJobProgress({
  job,
  neutral = false,
}: {
  job: ParseJobSummary;
  neutral?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <p className="flex justify-between text-[var(--qiandu-muted)]">
        <span>
          {!neutral && job.stage === 'qc' ? '质量检查 · ' : ''}
          {job.processedPages} / {job.totalPages} 章
        </span>
        <span>{job.progressPercent}%</span>
      </p>
      <progress
        aria-label={neutral ? '结构生成进度' : '备课进度'}
        className={`h-1.5 w-full ${neutral ? 'accent-[var(--qiandu-muted)]' : 'accent-[var(--qiandu-sage)]'}`}
        max={100}
        value={job.progressPercent}
      />
    </div>
  );
}

export function usePreparation(bookId: string) {
  const [trackedBookId, setTrackedBookId] = useState(bookId);
  const [prep, setPrep] = useState<BookPrepResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const previousJob = useRef<ParseJobSummary | null | undefined>(undefined);
  const mutation = useRef<AbortController | null>(null);
  const refresh = () => setRevision((previous) => previous + 1);
  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setPrep(null);
    setError(null);
    setPending(false);
  }
  useEffect(
    () => () => {
      mutation.current?.abort();
      mutation.current = null;
      previousJob.current = undefined;
    },
    [bookId],
  );
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    function observeJob(job: ParseJobSummary | null) {
      const previous = previousJob.current;
      previousJob.current = job;
      if (
        previous !== undefined &&
        job &&
        isTerminalJobStatus(job.status) &&
        (previous?.id !== job.id ||
          previous.attempt !== job.attempt ||
          !isTerminalJobStatus(previous.status))
      )
        setRefreshToken((token) => token + 1);
    }
    async function load(chaptersOnly = false) {
      const current = ++sequence;
      const snapshot = await prepClient.getBookPrep(bookId, signal);
      if (signal.aborted || current !== sequence || mutation.current) return;
      if (!chaptersOnly) observeJob(snapshot.latestPrepJob);
      setPrep((previous) =>
        chaptersOnly && previous
          ? { ...snapshot, latestPrepJob: previous.latestPrepJob }
          : snapshot,
      );
      return snapshot.latestPrepJob;
    }
    async function follow() {
      const active = await load();
      if (!active || isTerminalJobStatus(active.status)) return;
      let completed = active.processedPages;
      const last = await prepClient.streamJobEvents(active.id, {
        signal,
        onEvent: ({ job }) => {
          if (signal.aborted || mutation.current) return;
          observeJob(job);
          setPrep(
            (previous) => previous && { ...previous, latestPrepJob: job },
          );
          if (
            job.processedPages !== completed &&
            !isTerminalJobStatus(job.status)
          ) {
            completed = job.processedPages;
            void load(true).catch(() => undefined);
          }
        },
      });
      if (signal.aborted || mutation.current) return;
      await load();
      if (!last || !isTerminalJobStatus(last.status))
        throw new Error('进度连接已断开。');
    }
    void follow().catch((error) => {
      if (!signal.aborted && !mutation.current)
        setError(
          error instanceof Error ? error.message : '无法获取最新备课进度。',
        );
    });
    return () => controller.abort();
  }, [bookId, revision, pending]);

  async function submit(action: (signal: AbortSignal) => Promise<unknown>) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPending(true);
    setError(null);
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setPending(false);
        refresh();
      }
    }
  }
  return {
    prep,
    refreshToken,
    pending,
    error,
    submit,
    refresh: () => {
      setError(null);
      refresh();
    },
  };
}

export function BookPrepProgressSection({
  book,
  chapters,
  capabilities,
  redetectPending = false,
  redetectNotice = null,
  redetectError = null,
  onRedetectChapters,
  onJump,
}: Props) {
  const { id } = book;
  const { prep, pending, error, submit, refresh, refreshToken } =
    usePreparation(id);
  const [kindOverridesState, setKindOverridesState] = useState<{
    readonly bookId: string;
    readonly overrides: ReadonlyMap<string, BookChapterSummary>;
  }>(() => ({ bookId: id, overrides: new Map() }));
  const kindOverrides =
    kindOverridesState.bookId === id
      ? kindOverridesState.overrides
      : new Map<string, BookChapterSummary>();
  const job = prep?.latestPrepJob;
  const active = job && !isTerminalJobStatus(job.status);
  const failedChapters =
    prep?.chapters.filter(
      ({ chapterPrepState }) => chapterPrepState.status === 'failed',
    ).length ?? 0;
  const reason = capabilities?.features.prep.reason;
  const setupRequired =
    book.importStatus === 'readable' &&
    book.allowOutboundContent &&
    needsModelSetup(reason);
  const blocked =
    book.importStatus !== 'readable'
      ? '解析完成后即可备课。'
      : !book.allowOutboundContent
        ? blockedReasons.book_not_authorized
        : capabilities?.aiEnabled === false
          ? blockedReasons.ai_off
          : reason
            ? blockedReasons[reason]
            : !capabilities?.features.prep.available
              ? '暂时无法确认备课能力。'
              : null;
  const disabled = pending || !!active || !!blocked || !prep;
  function changeChapterSectionKind(
    chapterId: string,
    sectionKind: SectionKind,
  ) {
    void submit(async (signal) => {
      const response = await prepClient.updateChapterSectionKind(
        id,
        chapterId,
        sectionKind,
        signal,
      );
      if (signal.aborted) return;
      setKindOverridesState((current) => {
        const next = new Map(current.bookId === id ? current.overrides : []);
        next.set(chapterId, response.chapter);
        return { bookId: id, overrides: next };
      });
    });
  }
  const hint =
    prep && languageHint(prep.chapters, prep.qaLanguage, prep.sourceLanguage);
  const questionsOnlyAvailable = !!prep?.chapters.some(
    (chapter) =>
      chapter.sectionKind === 'content' && hasPreparedStructure(chapter),
  );
  const stage2OnlyAvailable = !!prep?.chapters.some(
    (chapter) =>
      chapter.sectionKind === 'content' && hasExtractedKnowledge(chapter),
  );
  function rerun(chapterId: string | null, strategy: PrepRerunStrategy) {
    void submit((signal) =>
      chapterId
        ? prepClient.rerunChapterPrep(id, chapterId, strategy, signal)
        : prepClient.rerunBookPrep(id, strategy, signal),
    );
  }
  const hasLearningHistory =
    prep?.chapters.some((chapter) => chapter.evaluatedObjectCount > 0) ?? false;
  const hasExistingPrep = Boolean(
    prep &&
    (prep.prepStatus !== 'not_started' ||
      prep.latestPrepJob !== null ||
      prep.chapters.some(
        (chapter) =>
          chapter.preparedAt !== null ||
          chapter.objectCount > 0 ||
          chapter.unitCount > 0 ||
          chapter.clusterCount > 0 ||
          chapter.questionCount > 0,
      )),
  );
  const redetectDisabled =
    pending || !!active || book.importStatus !== 'readable' || !prep;
  return (
    <>
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs text-[var(--qiandu-ink)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-serif text-sm font-bold">认知备课</h2>
          <span role="status" className="text-[var(--qiandu-sage)]">
            {active
              ? '备课中'
              : job?.status === 'canceled'
                ? '备课已取消'
                : prep
                  ? bookStatusLabels[prep.prepStatus]
                  : '正在获取进度…'}
          </span>
        </div>
        {prep && (
          <>
            {job && <PrepJobProgress job={job} />}
            {!active && failedChapters > 0 && (
              <p className="text-[var(--qiandu-warn-text)]">
                {failedChapters} 章备课失败。断点重试会保留已完成的章节。
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {active ? (
                <button
                  className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2"
                  disabled={pending}
                  onClick={() =>
                    void submit((signal) =>
                      prepClient.cancelJob(job.id, signal),
                    )
                  }
                >
                  取消
                </button>
              ) : setupRequired ? (
                <AiUnavailableInlineCard reason={reason} />
              ) : (
                <>
                  {!job && (
                    <button
                      className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
                      disabled={disabled}
                      onClick={() =>
                        void submit((signal) =>
                          prepClient.startBookPrep(id, signal),
                        )
                      }
                    >
                      开始备课
                    </button>
                  )}
                  {job &&
                    (job.status === 'failed' ||
                      job.status === 'canceled' ||
                      (job.status === 'succeeded' &&
                        failedChapters > 0 &&
                        job.totalPages === prep.chapters.length)) && (
                      <button
                        className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
                        disabled={disabled}
                        onClick={() =>
                          void submit((signal) =>
                            prepClient.retryJob(job.id, signal),
                          )
                        }
                      >
                        断点重试
                      </button>
                    )}
                  {job && (
                    <PrepRerunDialog
                      onConfirm={rerun}
                      disabled={disabled}
                      questionsOnlyAvailable={questionsOnlyAvailable}
                      stage2OnlyAvailable={stage2OnlyAvailable}
                    />
                  )}
                </>
              )}
              <label className="flex flex-wrap items-center gap-2">
                问答输出语言
                <select
                  className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-2"
                  value={prep.qaLanguage}
                  disabled={pending}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (value === 'zh' || value === 'book')
                      void submit((signal) =>
                        prepClient.updateBookQaLanguage(id, value, signal),
                      );
                  }}
                >
                  <option value="zh">中文（默认）</option>
                  <option value="book">跟随原书语言</option>
                </select>
              </label>
            </div>
          </>
        )}
        {hint && <p className="text-[var(--qiandu-muted)]">{hint}</p>}
        {blocked && !setupRequired && (
          <p className="text-[var(--qiandu-muted)]">{blocked}</p>
        )}
        {error && (
          <p role="alert" className="text-[var(--qiandu-warn-text)]">
            {error}{' '}
            <button className="underline" disabled={pending} onClick={refresh}>
              刷新进度
            </button>
          </p>
        )}
      </section>
      <PrepChapterListSection
        bookId={id}
        chapters={chapters}
        prep={prep}
        kindOverrides={kindOverrides}
        blocked={blocked}
        disabled={disabled}
        pending={pending}
        redetectDisabled={redetectDisabled}
        redetectPending={redetectPending}
        hasExistingPrep={hasExistingPrep}
        hasLearningHistory={hasLearningHistory}
        redetectNotice={redetectNotice}
        redetectError={redetectError}
        onRedetectChapters={onRedetectChapters}
        onChapterSectionKindChange={changeChapterSectionKind}
        onRerun={rerun}
        onJump={onJump}
      />
      <BookLearningRecordsSection
        refreshToken={refreshToken}
        bookId={id}
        chapters={chapters}
        onJump={onJump}
      />
    </>
  );
}
