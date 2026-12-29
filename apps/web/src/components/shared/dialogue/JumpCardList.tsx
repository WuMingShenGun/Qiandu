import type { JumpCard, WebSourceCitation } from '@qiandu/shared';
import { BookOpen, ExternalLink, Search } from 'lucide-react';

export function jumpToCardTarget(card: Pick<JumpCard, 'targetHashUrl'>) {
  if (location.hash === card.targetHashUrl)
    window.dispatchEvent(new Event('qiandu:repeat-source-jump'));
  else location.hash = card.targetHashUrl;
}

interface JumpCardListProps {
  readonly jumpCards: readonly JumpCard[];
  readonly webSearchQueries?: readonly string[];
  readonly webSources?: readonly WebSourceCitation[];
  readonly onJumpCard?: (card: JumpCard) => void;
}

export function JumpCardList({
  jumpCards,
  webSearchQueries = [],
  webSources = [],
  onJumpCard,
}: JumpCardListProps) {
  const queries = webSearchQueries.filter(Boolean);
  const sources = webSources.filter(
    (source) =>
      URL.canParse(source.url) &&
      ['http:', 'https:'].includes(new URL(source.url).protocol),
  );
  if (jumpCards.length === 0 && sources.length === 0 && queries.length === 0)
    return null;
  return (
    <div className="grid gap-1.5 text-xs">
      {jumpCards.map((card) => (
        <a
          key={card.marker}
          href={card.targetHashUrl}
          className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 hover:border-[var(--qiandu-accent)]"
          onClick={(event) => {
            if (
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            if (onJumpCard) onJumpCard(card);
            else jumpToCardTarget(card);
          }}
        >
          <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[var(--qiandu-accent)]">
            <BookOpen size={14} />
            {card.marker} {card.bookTitle} · 第{' '}
            {card.printedPage ?? card.physicalPage} 页
            {card.chapterTitle ? ` · ${card.chapterTitle}` : ''}
          </span>
          <span className="mt-1 line-clamp-2 leading-relaxed text-[var(--qiandu-muted)]">
            {card.excerpt}
          </span>
        </a>
      ))}
      {queries.length > 0 && (
        <div
          data-web-search-queries=""
          aria-label="本次联网搜索词"
          className="flex flex-wrap items-center gap-1.5 text-2xs text-[var(--qiandu-muted)]"
        >
          <span className="inline-flex items-center gap-1">
            <Search size={12} aria-hidden="true" />
            检索词
          </span>
          {queries.map((query) => (
            <span
              key={query}
              className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] px-1.5 py-0.5 text-[var(--qiandu-ink)]"
            >
              {query}
            </span>
          ))}
        </div>
      )}
      {sources.map((source) => (
        <a
          key={source.marker}
          href={source.url}
          rel="noopener noreferrer"
          target="_blank"
          className="flex items-center gap-1.5 text-[var(--qiandu-accent)] hover:underline"
        >
          <ExternalLink size={14} />
          {source.marker} {source.title}
        </a>
      ))}
    </div>
  );
}
