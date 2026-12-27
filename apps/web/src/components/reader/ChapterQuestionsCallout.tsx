import { createContext, useContext } from 'react';
import { ChevronDown, MessageSquareQuote } from 'lucide-react';
import type {
  BookChapterSummary,
  NoteRecord,
  ReadingMode,
} from '@qiandu/shared';
import {
  useOptionalDialogueDrawer,
  type Destination,
} from '../dialogue/DialogueDrawerProvider.tsx';

interface ChapterQuestionsContextValue {
  readonly readingMode: ReadingMode;
  readonly notes: readonly NoteRecord[];
  readonly isOffline: boolean;
}

export const ChapterQuestionsContext =
  createContext<ChapterQuestionsContextValue>({
    readingMode: 'cognitive',
    notes: [],
    isOffline: false,
  });

const CATEGORY_LABELS: Readonly<Record<'question' | 'disagree', string>> = {
  question: '疑问',
  disagree: '反对',
};

const SUMMARY_LIMIT = 60;

export function selectChapterQuestionNotes(
  notes: readonly NoteRecord[],
  chapter: Pick<
    BookChapterSummary,
    'id' | 'startPhysicalPage' | 'endPhysicalPage'
  >,
): NoteRecord[] {
  const quoteNotes: NoteRecord[] = [];
  const chapterNotes: NoteRecord[] = [];
  for (const note of notes) {
    if (note.category !== 'question' && note.category !== 'disagree') continue;
    if (note.anchor.kind === 'chapter') {
      if (note.anchor.chapterId === chapter.id) chapterNotes.push(note);
    } else if (note.anchor.kind === 'quote') {
      if (
        note.anchor.physicalPage >= chapter.startPhysicalPage &&
        note.anchor.physicalPage <= chapter.endPhysicalPage
      ) {
        quoteNotes.push(note);
      }
    }
  }
  quoteNotes.sort((a, b) => {
    if (a.anchor.kind !== 'quote' || b.anchor.kind !== 'quote') return 0;
    const byPage = a.anchor.physicalPage - b.anchor.physicalPage;
    if (byPage !== 0) return byPage;
    return a.anchor.startOffset - b.anchor.startOffset;
  });
  chapterNotes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return [...quoteNotes, ...chapterNotes];
}

export function buildChapterQuestionsDraft(
  chapterTitle: string,
  notes: readonly NoteRecord[],
): string {
  const header = `我在阅读本章（《${chapterTitle}》）时记下了以下疑问与不同看法，想结合原文一起探讨：`;
  const lines = notes.map((note, index) => {
    const label =
      CATEGORY_LABELS[note.category === 'disagree' ? 'disagree' : 'question'];
    const body = note.body.trim();
    if (note.anchor.kind === 'quote') {
      const quote = note.anchor.quote.trim();
      const bodyPart = body ? `—— 我的批注：${body}` : '';
      return `${index + 1}. [${label} · PDF 第 ${note.anchor.physicalPage} 页] 「${quote}」${bodyPart}`;
    }
    const bodyPart = body ? ` 我的批注：${body}` : '';
    return `${index + 1}. [${label}]${bodyPart}`;
  });
  return [header, ...lines].join('\n');
}

export function truncateNoteSummary(text: string): string {
  const normalized = text.trim();
  if (normalized.length <= SUMMARY_LIMIT) return normalized;
  return `${normalized.slice(0, SUMMARY_LIMIT)}…`;
}

export function triggerChapterQuestionsPrefill(
  chapter: Pick<BookChapterSummary, 'id' | 'title'>,
  notes: readonly NoteRecord[],
  isOffline: boolean,
  showDialogue: (destination: Destination) => void,
): boolean {
  if (isOffline || notes.length === 0) return false;
  showDialogue({
    kind: 'free_chat',
    prefillDraft: buildChapterQuestionsDraft(chapter.title, notes),
    chapterId: chapter.id,
  });
  return true;
}

interface ChapterQuestionsCalloutProps {
  readonly endingChapter: BookChapterSummary;
  readonly readingMode?: ReadingMode;
  readonly notes?: readonly NoteRecord[];
  readonly isOffline?: boolean;
  readonly onPrefillDialogue?: (destination: Destination) => void;
}

export function ChapterQuestionsCallout({
  endingChapter,
  readingMode,
  notes,
  isOffline,
  onPrefillDialogue,
}: ChapterQuestionsCalloutProps) {
  const context = useContext(ChapterQuestionsContext);
  const dialogue = useOptionalDialogueDrawer();
  const effectiveMode = readingMode ?? context.readingMode;
  const effectiveNotes = notes ?? context.notes;
  const effectiveOffline = isOffline ?? context.isOffline;

  if (effectiveMode !== 'cognitive') return null;

  const matched = selectChapterQuestionNotes(effectiveNotes, endingChapter);
  if (matched.length === 0) return null;

  const handlePrefill = () => {
    const show = onPrefillDialogue ?? dialogue?.show;
    if (!show) return;
    triggerChapterQuestionsPrefill(
      endingChapter,
      matched,
      effectiveOffline,
      show,
    );
  };

  return (
    <section
      data-chapter-questions-callout={endingChapter.id}
      aria-label={`本章留有 ${matched.length} 条疑问 / 存疑批注`}
      className="mx-auto mt-3 w-full max-w-xl rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3.5 text-left font-sans text-xs text-[var(--qiandu-ink)] shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium">
          <MessageSquareQuote
            className="h-4 w-4 shrink-0 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <span>本章留有 {matched.length} 条疑问 / 存疑批注</span>
        </div>
        <button
          type="button"
          disabled={effectiveOffline}
          data-prefill-chapter-questions={endingChapter.id}
          onClick={handlePrefill}
          className="rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-[11px] font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
        >
          一键带入对话探讨
        </button>
      </div>

      {effectiveOffline && (
        <p className="mt-1.5 text-[11px] text-[var(--qiandu-muted)]">
          离线模式下暂不可开启对话
        </p>
      )}

      <ul className="mt-2.5 space-y-2">
        {matched.map((note) => {
          const isDisagree = note.category === 'disagree';
          const label = isDisagree ? '反对' : '疑问';
          const quoteText =
            note.anchor.kind === 'quote' ? note.anchor.quote.trim() : '';
          const bodyText = note.body.trim();
          const primaryText = bodyText || quoteText;
          const summary = truncateNoteSummary(primaryText);
          const hasMore =
            primaryText.length > SUMMARY_LIMIT || (quoteText && bodyText);

          return (
            <li
              key={note.id}
              className="rounded-lg border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-surface)] px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span
                  className={
                    isDisagree
                      ? 'rounded bg-[var(--qiandu-warn-bg)] px-1.5 py-0.5 font-medium text-[var(--qiandu-warn-text)]'
                      : 'rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-medium text-[var(--qiandu-accent)]'
                  }
                >
                  {label}
                </span>
                {note.anchor.kind === 'quote' && (
                  <span className="text-[var(--qiandu-muted)] tabular-nums">
                    PDF 第 {note.anchor.physicalPage} 页
                  </span>
                )}
              </div>
              {hasMore ? (
                <details className="group mt-1">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[var(--qiandu-ink)]">
                    <span className="truncate">{summary}</span>
                    <ChevronDown
                      className="h-3.5 w-3.5 shrink-0 text-[var(--qiandu-muted)] transition group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="mt-1.5 space-y-1 border-t border-[var(--qiandu-border)]/60 pt-1.5 leading-relaxed">
                    {quoteText && (
                      <blockquote className="text-[var(--qiandu-muted)]">
                        「{quoteText}」
                      </blockquote>
                    )}
                    {bodyText && (
                      <p className="whitespace-pre-wrap text-[var(--qiandu-ink)]">
                        {bodyText}
                      </p>
                    )}
                  </div>
                </details>
              ) : (
                <p className="mt-1 leading-relaxed text-[var(--qiandu-ink)]">
                  {summary}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
