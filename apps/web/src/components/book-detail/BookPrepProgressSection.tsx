import { useState } from 'react';
import {
  isTerminalJobStatus,
  type BookChapterSummary,
  type BookDetailResponse,
  type BookSummary,
  type CapabilitiesResponse,
  type ParseJobSummary,
  type PrepRerunStrategy,
  type PrepStrategy,
  type SectionKind,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { prepClient } from '../../lib/prep-client.ts';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import {
  PrepStrategySwitch,
  ReclassifyChaptersButton,
} from './BookPrepControls.tsx';
import { PrepChapterListSection } from './PrepChapterListSection.tsx';
import { usePreparation } from './usePreparation.ts';
import { PrepRerunDialog } from './PrepRerunDialog.tsx';
import { BookLearningRecordsSection } from './BookLearningRecordsSection.tsx';
import { TermHint } from '../shared/TermHint.tsx';
import {
  blockedReasons,
  bookStatusLabels,
  hasExtractedKnowledge,
  hasPreparedStructure,
  languageHint,
} from './prep-state.ts';
import type { RedetectRunOptions } from './RedetectChaptersDialog.tsx';

interface Props {
  book: BookSummary;
  chapters: readonly BookChapterSummary[];
  chapterMaintenance?: BookDetailResponse['chapterMaintenance'];
  capabilities: CapabilitiesResponse | null;
  redetectPending?: boolean;
  redetectNotice?: string | null;
  redetectError?: string | null;
  redetectNeedsClearPrep?: boolean;
  redetectNeedsClearLearningHistory?: boolean;
  onRedetectChapters?: (options: RedetectRunOptions) => void;
  onChaptersUpdated?: (
    chapters: readonly BookChapterSummary[],
    refresh?: boolean,
  ) => void;
  onBookUpdated?: (book: BookSummary) => void;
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

export function BookPrepProgressSection({
  book,
  chapters,
  chapterMaintenance,
  capabilities,
  redetectPending = false,
  redetectNotice = null,
  redetectError = null,
  redetectNeedsClearPrep = false,
  redetectNeedsClearLearningHistory = false,
  onRedetectChapters,
  onChaptersUpdated,
  onBookUpdated,
  onJump,
}: Props) {
  const { id } = book;
  const { prep, pending, error, submit, refresh, refreshToken } =
    usePreparation(id);
  const [kindOverridesState, setKindOverridesState] = useState<{
    readonly bookId: string;
    readonly overrides: ReadonlyMap<string, BookChapterSummary>;
  }>(() => ({ bookId: id, overrides: new Map() }));
  const [prepEnabledOverridesState, setPrepEnabledOverridesState] = useState<{
    readonly bookId: string;
    readonly overrides: ReadonlyMap<string, boolean>;
  }>(() => ({ bookId: id, overrides: new Map() }));
  const [reclassifying, setReclassifying] = useState(false);
  const kindOverrides =
    kindOverridesState.bookId === id
      ? kindOverridesState.overrides
      : new Map<string, BookChapterSummary>();
  const prepEnabledOverrides =
    prepEnabledOverridesState.bookId === id
      ? prepEnabledOverridesState.overrides
      : new Map<string, boolean>();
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
  function changeChapterPrepEnabled(chapterId: string, prepEnabled: boolean) {
    const previous =
      prepEnabledOverrides.get(chapterId) ??
      chapters.find((item) => item.id === chapterId)?.prepEnabled ??
      true;
    void submit(async (signal) => {
      setPrepEnabledOverridesState((current) => {
        const next = new Map(current.bookId === id ? current.overrides : []);
        next.set(chapterId, prepEnabled);
        return { bookId: id, overrides: next };
      });
      try {
        const response = await prepClient.updateChapterPrepEnabled(
          id,
          chapterId,
          prepEnabled,
          signal,
        );
        if (signal.aborted) return;
        setKindOverridesState((current) => {
          const next = new Map(current.bookId === id ? current.overrides : []);
          next.set(chapterId, response.chapter);
          return { bookId: id, overrides: next };
        });
        onChaptersUpdated?.(
          chapters.map((item) =>
            item.id === chapterId ? response.chapter : item,
          ),
        );
      } catch (err) {
        if (!signal.aborted) {
          setPrepEnabledOverridesState((current) => {
            const next = new Map(
              current.bookId === id ? current.overrides : [],
            );
            next.set(chapterId, previous);
            return { bookId: id, overrides: next };
          });
        }
        throw err;
      }
    });
  }
  function changePrepStrategy(strategy: PrepStrategy) {
    void submit(async (signal) => {
      const updated = await libraryClient.updateBookMetadata(
        id,
        { prepStrategy: strategy },
        signal,
      );
      if (!signal.aborted) onBookUpdated?.(updated);
    });
  }
  function reclassifyChapters() {
    void submit(async (signal) => {
      setReclassifying(true);
      try {
        const result = await libraryClient.reclassifyBookChapters(id, signal);
        if (!signal.aborted) {
          setKindOverridesState({ bookId: id, overrides: new Map() });
          setPrepEnabledOverridesState({ bookId: id, overrides: new Map() });
          onChaptersUpdated?.(result.chapters);
        }
      } finally {
        setReclassifying(false);
      }
    });
  }
  const hint =
    prep && languageHint(prep.chapters, prep.qaLanguage, prep.sourceLanguage);
  const questionsOnlyAvailable = !!prep?.chapters.some(
    (chapter) =>
      chapter.sectionKind === 'content' &&
      chapter.prepEnabled &&
      hasPreparedStructure(chapter),
  );
  const stage2OnlyAvailable = !!prep?.chapters.some(
    (chapter) =>
      chapter.sectionKind === 'content' &&
      chapter.prepEnabled &&
      hasExtractedKnowledge(chapter),
  );
  function rerun(chapterId: string | null, strategy: PrepRerunStrategy) {
    void submit((signal) =>
      chapterId
        ? prepClient.rerunChapterPrep(id, chapterId, strategy, signal)
        : prepClient.rerunBookPrep(id, strategy, signal),
    );
  }
  const hasLearningHistory =
    (chapterMaintenance?.hasRealLearningHistory ?? false) ||
    redetectNeedsClearLearningHistory;
  const hasExistingPrep =
    (chapterMaintenance?.hasExistingPrep ?? false) || redetectNeedsClearPrep;
  const redetectDisabled =
    pending || !!active || book.importStatus !== 'readable' || !prep;
  return (
    <>
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs text-[var(--qiandu-ink)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-1 font-serif text-sm font-bold">
            认知备课
            <TermHint term="prep" />
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {prep && (
              <PrepStrategySwitch
                value={prep.prepStrategy}
                disabled={pending}
                onChange={changePrepStrategy}
              />
            )}
            <ReclassifyChaptersButton
              disabled={redetectDisabled}
              disabledReason={
                active ? '备课进行中，完成后可重新归类章节。' : null
              }
              pending={reclassifying}
              onClick={reclassifyChapters}
            />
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
        prepEnabledOverrides={prepEnabledOverrides}
        blocked={blocked}
        disabled={disabled}
        pending={pending}
        redetectDisabled={redetectDisabled}
        redetectPending={redetectPending}
        hasExistingPrep={hasExistingPrep}
        hasLearningHistory={hasLearningHistory}
        hasActiveJob={chapterMaintenance?.hasActiveJob ?? false}
        redetectNotice={redetectNotice}
        redetectError={redetectError}
        mergeDisabled={pending || !!active || book.importStatus !== 'readable'}
        onRedetectChapters={onRedetectChapters}
        chapterMaintenance={chapterMaintenance}
        onChaptersUpdated={
          onChaptersUpdated
            ? (updatedChapters, shouldRefresh = true) => {
                onChaptersUpdated(updatedChapters, shouldRefresh);
                if (!shouldRefresh) refresh();
              }
            : undefined
        }
        onChapterSectionKindChange={changeChapterSectionKind}
        onChapterPrepEnabledChange={changeChapterPrepEnabled}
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
