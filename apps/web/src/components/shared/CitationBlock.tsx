import type { QuoteAnchor } from '@qiandu/shared';
import { ArrowUpRight } from 'lucide-react';

export function CitationBlock({
  anchor,
  chapterLabel,
  onJumpToAnchor,
}: {
  anchor: QuoteAnchor;
  chapterLabel?: string;
  onJumpToAnchor: (anchor: QuoteAnchor) => void;
}) {
  return (
    <figure className="my-2 space-y-2 rounded-r-lg border-l-2 border-[var(--qiandu-sage)] bg-[var(--qiandu-wash)] p-3">
      <blockquote className="whitespace-pre-wrap font-serif text-sm leading-relaxed [overflow-wrap:anywhere]">
        {anchor.quote}
      </blockquote>
      <figcaption className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--qiandu-muted)]">
        <span>
          {chapterLabel && `${chapterLabel} · `}p.
          {anchor.printedPage.trim() || anchor.physicalPage}
        </span>
        <button
          type="button"
          className="inline-flex shrink-0 items-center text-[var(--qiandu-accent)] hover:underline"
          onClick={() => onJumpToAnchor(anchor)}
        >
          定位原文
          <ArrowUpRight size={14} aria-hidden />
        </button>
      </figcaption>
    </figure>
  );
}
