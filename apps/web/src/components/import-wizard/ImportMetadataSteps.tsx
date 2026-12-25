import { ArrowRight, BookOpen, CheckCircle2, Loader2 } from 'lucide-react';
import type {
  BookChapterSummary,
  BookSummary,
  ReadingMode,
  ReflectiveSubGenre,
  SectionKind,
} from '@qiandu/shared';
import type { ImportWizardStep } from '../../lib/library-client.ts';
import { buildBookReadHashUrl } from '../../lib/hash-route.ts';
import { REFLECTIVE_INTENT_LABELS } from '@qiandu/shared';
import {
  chapterHierarchyDepth,
  formatChapterPageHint,
  sortedChapters,
} from '../../lib/section-kind.ts';
import { SectionKindSelect } from '../shared/SectionKindSelect.tsx';

const SUB_GENRE_OPTIONS: ReadonlyArray<{
  readonly value: ReflectiveSubGenre;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: 'biography',
    label: '传记',
    description: '聚焦人物生平、时代脉络与关键抉择',
  },
  {
    value: 'memoir',
    label: '回忆录',
    description: '注重亲历者视角、细节记忆与情感回望',
  },
  {
    value: 'philosophy',
    label: '哲学',
    description: '注重概念辨析、论证张力与思想对话',
  },
  {
    value: 'literature',
    label: '文学',
    description: '关注意象、叙事节奏与文本细读',
  },
  {
    value: 'undecided',
    label: '未定',
    description: '暂不指定子体裁，读后再调整',
  },
];

interface ImportMetadataStepsProps {
  readonly step: ImportWizardStep;
  readonly readingMode: ReadingMode;
  readonly completed: boolean;
  readonly book: BookSummary | null;
  readonly chapters: readonly BookChapterSummary[];
  readonly inferredSubGenre: ReflectiveSubGenre | null;
  readonly inferenceStatus: 'pending' | 'resolved' | 'unavailable';
  readonly explicitGenre: boolean;
  readonly onSkipSubGenre: () => void;
  readonly subGenre: ReflectiveSubGenre;
  readonly readingGoal: string;
  readonly busy: boolean;
  readonly onSubGenreChange: (value: ReflectiveSubGenre) => void;
  readonly onConfirmSubGenre: () => void;
  readonly onReadingGoalChange: (value: string) => void;
  readonly onChapterSectionKindChange: (
    chapterId: string,
    sectionKind: SectionKind,
  ) => void;
  readonly onFinishImport: () => void;
  readonly onOpenBook?: (book: BookSummary) => void;
  readonly onReset: () => void;
}

export function ImportMetadataSteps({
  step,
  readingMode,
  completed,
  book,
  chapters,
  inferredSubGenre,
  inferenceStatus,
  explicitGenre,
  onSkipSubGenre,
  subGenre,
  readingGoal,
  busy,
  onSubGenreChange,
  onConfirmSubGenre,
  onReadingGoalChange,
  onChapterSectionKindChange,
  onFinishImport,
  onOpenBook,
  onReset,
}: ImportMetadataStepsProps) {
  if (completed && book) {
    return (
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-4 text-xs text-[var(--qiandu-ok-text)]">
        <div className="flex items-center gap-2 font-medium">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>《{book.title}》已就绪，可以开始阅读</span>
        </div>
        <p>
          模式：{book.readingMode === 'cognitive' ? '认知理解' : '阅读体悟'} ·
          原文外发授权：
          {book.allowOutboundContent ? '允许' : '已禁止（纯本地模式）'} · 页数：
          {book.pageCount}
        </p>
        <div className="flex flex-wrap gap-2">
          <a
            href={buildBookReadHashUrl(book.id)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
          >
            <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
            进入阅读工作台
          </a>
          {onOpenBook && (
            <button
              type="button"
              onClick={() => onOpenBook(book)}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
            >
              查看书籍详情
            </button>
          )}
          <button
            type="button"
            onClick={onReset}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
          >
            继续导入另一本 PDF
          </button>
        </div>
      </section>
    );
  }

  if (step === 'sub_genre' && readingMode === 'reflective') {
    const inferredLabel =
      SUB_GENRE_OPTIONS.find((opt) => opt.value === inferredSubGenre)?.label ??
      '未定';

    return (
      <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">确认体悟类子体裁</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            已解析 {book?.pageCount ?? 0} 页、识别 {chapters.length} 个章节。
            {inferenceStatus === 'pending'
              ? '正在推断子体裁，可以手动选择或跳过。'
              : inferenceStatus === 'unavailable'
                ? '子体裁推断暂不可用，请手动选择或跳过。'
                : `系统初步推断为「${inferredLabel}」，请确认或调整。`}
          </p>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {SUB_GENRE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => onSubGenreChange(option.value)}
              aria-pressed={
                (explicitGenre || inferenceStatus === 'resolved') &&
                subGenre === option.value
              }
              disabled={busy}
              className={`rounded-xl border p-3 text-left text-xs transition ${
                (explicitGenre || inferenceStatus === 'resolved') &&
                subGenre === option.value
                  ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-surface)] ring-1 ring-[var(--qiandu-accent)]'
                  : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]'
              }`}
            >
              <p className="font-semibold">{option.label}</p>
              <p className="mt-0.5 text-[var(--qiandu-muted)]">
                {option.description}
              </p>
            </button>
          ))}
        </div>

        <div className="flex justify-end">
          <button type="button" disabled={busy} onClick={onSkipSubGenre}>
            跳过子体裁
          </button>
          <button
            type="button"
            disabled={
              busy || (!explicitGenre && inferenceStatus !== 'resolved')
            }
            onClick={onConfirmSubGenre}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            下一步：设定阅读目标
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  if (step === 'reading_goal' && !completed) {
    return (
      <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">
            写下你这一阶段的阅读目标（可选）
          </h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            《{book?.title}》已完成解析（{book?.pageCount ?? 0} 页 ·{' '}
            {chapters.length}{' '}
            章）。你可以记录此刻最想从这本书带走什么，也可以留空直接开始阅读。
          </p>
        </div>

        {readingMode === 'reflective' && (
          <div className="flex flex-wrap gap-2">
            {Object.values(REFLECTIVE_INTENT_LABELS).map((label) => (
              <button
                key={label}
                disabled={busy}
                type="button"
                aria-pressed={readingGoal === label}
                className="rounded-full border border-[var(--qiandu-border)] px-3 py-1 text-xs aria-pressed:bg-[var(--qiandu-wash)]"
                onClick={() =>
                  onReadingGoalChange(readingGoal === label ? '' : label)
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {chapters.length > 0 && (
          <div className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="font-medium text-[var(--qiandu-ink)]">
                确认章节归类
              </h4>
              <p className="text-[11px] text-[var(--qiandu-muted)]">
                规则识别后经 AI 复核，可直接修改；不需要逐项确认。
              </p>
            </div>
            <ol className="space-y-1.5" aria-label="章节归类确认">
              {sortedChapters(chapters).map((chapter) => {
                const depth = chapterHierarchyDepth(chapters, chapter);
                const pageHint = formatChapterPageHint(chapter, chapters);
                return (
                  <li
                    key={chapter.id}
                    data-chapter-id={chapter.id}
                    data-disagreement={
                      chapter.kindDisagreement ? 'true' : 'false'
                    }
                    data-depth={depth}
                    className={`flex flex-wrap items-center gap-2 rounded-md border px-2 py-1.5 ${
                      chapter.kindDisagreement
                        ? 'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
                        : 'border-transparent bg-[var(--qiandu-paper)] text-[var(--qiandu-ink)]'
                    }`}
                  >
                    <span
                      className="min-w-0 flex-1 break-words font-medium"
                      style={{ paddingLeft: `${depth * 14}px` }}
                    >
                      {chapter.title}
                    </span>
                    <span
                      data-chapter-pages
                      className="shrink-0 text-[11px] tabular-nums text-[var(--qiandu-muted)]"
                    >
                      {pageHint}
                    </span>
                    {chapter.kindDisagreement && (
                      <span className="rounded-full border border-[var(--qiandu-warn-border)] px-2 py-0.5 text-[11px]">
                        AI 与规则判断不同
                      </span>
                    )}
                    <SectionKindSelect
                      chapterId={chapter.id}
                      chapterTitle={chapter.title}
                      value={chapter.sectionKind}
                      disabled={busy}
                      onChange={onChapterSectionKindChange}
                    />
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        <textarea
          rows={3}
          value={readingGoal}
          onChange={(event) => onReadingGoalChange(event.target.value)}
          placeholder={
            readingMode === 'reflective'
              ? '可以选择意图、写下自己的期待，或留空跳过。'
              : '例如：理清作者的核心论证脉络，并与自己当前项目做对照…'
          }
          className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs outline-none focus:border-[var(--qiandu-accent)]"
        />

        <div className="flex justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={onFinishImport}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            完成导入
          </button>
        </div>
      </section>
    );
  }

  return null;
}
