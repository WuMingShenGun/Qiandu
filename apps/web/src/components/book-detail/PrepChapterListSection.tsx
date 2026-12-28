import {
  type BookChapterSummary,
  type BookPrepResponse,
  type BookDetailResponse,
  type PrepRerunStrategy,
  type SectionKind,
} from '@qiandu/shared';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { buildBookReadHashUrl } from '../../lib/hash-route.ts';
import {
  SECTION_KIND_SOURCE_LABELS,
  chapterHierarchyDepth,
  chapterOwnPageLabel,
  groupChaptersForPrep,
  isPreparableChapter,
  mergeChapterClassification,
} from '../../lib/section-kind.ts';
import { SectionKindSelect } from '../shared/SectionKindSelect.tsx';
import { TermHint } from '../shared/TermHint.tsx';
import { PrepRerunDialog } from './PrepRerunDialog.tsx';
import { RedetectChaptersDialog } from './RedetectChaptersDialog.tsx';
import type { RedetectRunOptions } from './RedetectChaptersDialog.tsx';
import {
  ChapterMergeCheckbox,
  ChapterMergeControls,
  useChapterMerge,
} from './ChapterMergeControls.tsx';
import {
  chapterBadge,
  hasExtractedKnowledge,
  hasPreparedStructure,
} from './prep-state.ts';

interface PrepChapterListSectionProps {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly prep: BookPrepResponse | null;
  readonly kindOverrides: ReadonlyMap<string, BookChapterSummary>;
  readonly prepEnabledOverrides?: ReadonlyMap<string, boolean>;
  readonly blocked: string | null;
  readonly disabled: boolean;
  readonly pending: boolean;
  readonly redetectDisabled?: boolean;
  readonly redetectPending?: boolean;
  readonly hasExistingPrep?: boolean;
  readonly hasLearningHistory?: boolean;
  readonly hasActiveJob?: boolean;
  readonly redetectNotice?: string | null;
  readonly redetectError?: string | null;
  readonly mergeDisabled?: boolean;
  readonly onRedetectChapters?: (options: RedetectRunOptions) => void;
  readonly chapterMaintenance?: BookDetailResponse['chapterMaintenance'];
  readonly onChaptersUpdated?: (
    chapters: readonly BookChapterSummary[],
    refresh?: boolean,
  ) => void;
  readonly onChapterSectionKindChange: (
    chapterId: string,
    sectionKind: SectionKind,
  ) => void;
  readonly onChapterPrepEnabledChange?: (
    chapterId: string,
    prepEnabled: boolean,
  ) => void;
  readonly onRerun: (
    chapterId: string | null,
    strategy: PrepRerunStrategy,
  ) => void;
  readonly onJump: (page: number) => void;
}

export function PrepChapterListSection({
  bookId,
  chapters,
  prep,
  kindOverrides,
  prepEnabledOverrides,
  blocked,
  disabled,
  pending,
  redetectDisabled = false,
  redetectPending = false,
  hasExistingPrep = false,
  hasLearningHistory = false,
  hasActiveJob = false,
  redetectNotice = null,
  redetectError = null,
  mergeDisabled = false,
  onRedetectChapters,
  chapterMaintenance,
  onChaptersUpdated,
  onChapterSectionKindChange,
  onChapterPrepEnabledChange,
  onRerun,
  onJump,
}: PrepChapterListSectionProps) {
  const mergeState = useChapterMerge(
    bookId,
    chapters,
    chapterMaintenance ?? {
      hasActiveJob,
      hasExistingPrep,
      hasRealLearningHistory: hasLearningHistory,
      chapters: [],
    },
    onChaptersUpdated
      ? (result) => onChaptersUpdated(result.chapters, false)
      : undefined,
    onChaptersUpdated ? () => onChaptersUpdated(chapters, false) : undefined,
  );
  if (chapters.length === 0) return null;
  const displayChapters = chapters.map((chapter) =>
    mergeChapterClassification(chapter, kindOverrides.get(chapter.id)),
  );
  const { content, notPrepared } = groupChaptersForPrep(displayChapters);
  const byChapter = new Map(
    prep?.chapters.map((chapter) => [chapter.chapterId, chapter]),
  );
  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-1 font-serif text-sm font-bold text-[var(--qiandu-ink)]">
          目录与章节
          <TermHint term="chapter-group" />
        </h2>
        {onRedetectChapters && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <RedetectChaptersDialog
              disabled={redetectDisabled}
              pending={redetectPending}
              hasExistingPrep={hasExistingPrep}
              hasLearningHistory={hasLearningHistory}
              hasActiveJob={hasActiveJob}
              onConfirm={onRedetectChapters}
            />
            <ChapterMergeControls disabled={mergeDisabled} state={mergeState} />
          </div>
        )}
      </div>
      {mergeState.active && !onRedetectChapters && (
        <ChapterMergeControls disabled={mergeDisabled} state={mergeState} />
      )}
      {redetectNotice && (
        <p role="status" className="text-[var(--qiandu-sage)]">
          {redetectNotice}
        </p>
      )}
      {redetectError && (
        <p role="alert" className="text-[var(--qiandu-warn-text)]">
          {redetectError}
        </p>
      )}
      {content.length > 0 && (
        <ol className="space-y-2" aria-label="正文章节">
          {content.map((chapter) => {
            const info = byChapter.get(chapter.id);
            const prepEnabled =
              prepEnabledOverrides?.get(chapter.id) ?? chapter.prepEnabled;
            const preparable = isPreparableChapter(chapter);
            const depth = chapterHierarchyDepth(content, chapter);
            const ownPageLabel = chapterOwnPageLabel(chapter, displayChapters);
            return (
              <li
                key={chapter.id}
                data-chapter-id={chapter.id}
                data-prep-enabled={prepEnabled ? 'true' : 'false'}
                className="space-y-2 rounded-lg bg-[var(--qiandu-surface)] px-3 py-2 text-[var(--qiandu-muted)]"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <ChapterMergeCheckbox chapter={chapter} state={mergeState} />
                  <a
                    href={`${buildBookReadHashUrl(bookId)}?page=${chapter.startPhysicalPage}`}
                    onClick={() => onJump(chapter.startPhysicalPage)}
                    style={
                      depth > 0 ? { paddingLeft: `${depth * 14}px` } : undefined
                    }
                    className="mr-auto font-serif text-[13px] font-medium text-[var(--qiandu-ink)] hover:underline"
                  >
                    {chapter.title} · p.{chapter.startPrintedPage}–
                    {chapter.endPrintedPage}
                  </a>
                  {ownPageLabel && (
                    <span className="rounded-full border border-[var(--qiandu-border)] px-2 py-1 text-[11px]">
                      {ownPageLabel}
                    </span>
                  )}
                  {preparable && (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--qiandu-ink)]">
                      <input
                        type="checkbox"
                        aria-label={`纳入备课：${chapter.title}`}
                        checked={prepEnabled}
                        disabled={pending}
                        onChange={(event) =>
                          onChapterPrepEnabledChange?.(
                            chapter.id,
                            event.currentTarget.checked,
                          )
                        }
                        className="h-3.5 w-3.5 accent-[var(--qiandu-accent)] disabled:opacity-50"
                      />
                      <span>纳入备课</span>
                    </label>
                  )}
                  <SectionKindSelect
                    chapterId={chapter.id}
                    chapterTitle={chapter.title}
                    value={chapter.sectionKind}
                    disabled={pending}
                    onChange={onChapterSectionKindChange}
                  />
                  <span className="text-[11px] text-[var(--qiandu-muted)]">
                    {SECTION_KIND_SOURCE_LABELS[chapter.kindSource]}
                  </span>
                  {preparable && !prepEnabled && (
                    <span className="rounded-full border border-[var(--qiandu-border)] px-2 py-1 text-[11px] text-[var(--qiandu-muted)]">
                      未纳入备课
                    </span>
                  )}
                  {preparable && prepEnabled && info && (
                    <>
                      <span className="rounded-full bg-[var(--qiandu-wash)] px-2 py-1 text-[var(--qiandu-ink)]">
                        {chapterBadge(info.chapterPrepState)}
                      </span>
                      <span>
                        已判定 {info.evaluatedObjectCount}/{info.objectCount}
                      </span>
                    </>
                  )}
                  {preparable && prepEnabled && !blocked && (
                    <PrepRerunDialog
                      chapter={chapter}
                      disabled={disabled}
                      questionsOnlyAvailable={
                        !!info && hasPreparedStructure(info)
                      }
                      stage2OnlyAvailable={
                        !!info && hasExtractedKnowledge(info)
                      }
                      onConfirm={onRerun}
                    />
                  )}
                </div>
                {prepEnabled &&
                  info?.chapterPrepState.status === 'failed' &&
                  info.chapterPrepState.errorCode &&
                  (() => {
                    const formatted = formatApiErrorMessage({
                      code: info.chapterPrepState.errorCode,
                      fallback: '备课失败，可重试',
                    });
                    return (
                      <div className="space-y-1 text-[var(--qiandu-warn-text)]">
                        <p>{formatted.userMessage}</p>
                        {formatted.rawDetail && (
                          <details>
                            <summary className="cursor-pointer text-[11px] text-[var(--qiandu-muted)]">
                              查看技术详情
                            </summary>
                            <code className="text-[11px]">
                              {formatted.rawDetail}
                            </code>
                          </details>
                        )}
                      </div>
                    );
                  })()}
                {prepEnabled && info && info.staleClusterCount > 0 && (
                  <p>{info.staleClusterCount} 个论点引用已变更，暂停出题。</p>
                )}
                {prepEnabled && info && info.orphanedObjectCount > 0 && (
                  <details>
                    <summary className="cursor-pointer">
                      原书重备未匹配 · 已保留 {info.orphanedObjectCount}{' '}
                      条学习历史
                    </summary>
                    <ul>
                      {info.orphanedObjects.map((item) => (
                        <li key={item.id} className="mt-1">
                          {item.statement}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {notPrepared.length > 0 && (
        <details className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
          <summary className="cursor-pointer font-medium text-[var(--qiandu-ink)]">
            不备课（{notPrepared.length} 章）
          </summary>
          <ol className="mt-2 space-y-2" aria-label="不备文章节">
            {notPrepared.map((chapter) => (
              <li
                key={chapter.id}
                data-chapter-id={chapter.id}
                className="flex flex-wrap items-center gap-3 rounded-md bg-[var(--qiandu-paper)] px-2 py-1.5 text-[var(--qiandu-muted)]"
              >
                <ChapterMergeCheckbox chapter={chapter} state={mergeState} />
                <a
                  href={`${buildBookReadHashUrl(bookId)}?page=${chapter.startPhysicalPage}`}
                  onClick={() => onJump(chapter.startPhysicalPage)}
                  className="mr-auto font-serif text-[13px] font-medium text-[var(--qiandu-ink)] hover:underline"
                >
                  {chapter.title} · p.{chapter.startPrintedPage}–
                  {chapter.endPrintedPage}
                </a>
                <SectionKindSelect
                  chapterId={chapter.id}
                  chapterTitle={chapter.title}
                  value={chapter.sectionKind}
                  disabled={pending}
                  onChange={onChapterSectionKindChange}
                />
                <span className="text-[11px] text-[var(--qiandu-muted)]">
                  {SECTION_KIND_SOURCE_LABELS[chapter.kindSource]}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
