import { MessageSquarePlus } from 'lucide-react';
import type { BookChapterSummary, FeatureCapability } from '@qiandu/shared';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import type { ReflectiveDialogueContext } from '@qiandu/shared';
import { ChapterQuestionsCallout } from './ChapterQuestionsCallout.tsx';

export function ChapterEndActions({
  capability,
  endingChapter,
  bookId,
  onPostReading,
  onOpenChapterThought,
  onOpenReflectiveDialogue,
}: {
  capability?: FeatureCapability;
  endingChapter: BookChapterSummary;
  bookId: string;
  onPostReading?: (id: string) => void;
  onOpenChapterThought: (id: string) => void;
  onOpenReflectiveDialogue?: (context: ReflectiveDialogueContext) => void;
}) {
  return (
    <div className="mt-2.5 flex w-full flex-col items-center gap-2">
      <ChapterQuestionsCallout endingChapter={endingChapter} />
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          data-chapter-end-thought={endingChapter.id}
          onClick={() => onOpenChapterThought(endingChapter.id)}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3.5 py-1.5 font-sans text-xs text-[var(--qiandu-muted)] transition hover:border-[var(--qiandu-accent)]/60 hover:bg-[var(--qiandu-paper)] hover:text-[var(--qiandu-ink)]"
        >
          <MessageSquarePlus
            className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <span>记录本章想法</span>
          <span className="max-w-[180px] truncate text-[11px] opacity-75">
            · {endingChapter.title}
          </span>
        </button>
        {onPostReading && (
          <button
            type="button"
            onClick={() => onPostReading(endingChapter.id)}
            className="rounded-full bg-[var(--qiandu-wash)] px-3 py-1.5 text-xs text-[var(--qiandu-accent)]"
          >
            进入本章读后回顾
          </button>
        )}
        {onOpenReflectiveDialogue &&
          (needsModelSetup(capability?.reason) ? (
            <AiUnavailableInlineCard />
          ) : (
            <button
              type="button"
              data-open-reflective-dialogue={endingChapter.id}
              onClick={() =>
                onOpenReflectiveDialogue({
                  bookId,
                  chapterId: endingChapter.id,
                })
              }
              className="rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3.5 py-1.5 text-xs text-[var(--qiandu-accent)] transition hover:bg-[var(--qiandu-wash)]"
            >
              开启体悟对话
            </button>
          ))}
      </div>
    </div>
  );
}
