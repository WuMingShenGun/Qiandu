import type { ChatMessageRecord } from '@qiandu/shared';
import { BookOpen, ExternalLink, Search } from 'lucide-react';
import { useDialogueDrawer } from './DialogueDrawerProvider.tsx';

export function DialogueJumpCards({ message }: { message: ChatMessageRecord }) {
  const { close } = useDialogueDrawer();
  const webSources = message.webSources.filter(
    (source) =>
      URL.canParse(source.url) &&
      ['http:', 'https:'].includes(new URL(source.url).protocol),
  );
  const webSearchQueries = message.webSearchQueries?.filter(Boolean) ?? [];
  if (
    message.jumpCards.length === 0 &&
    webSources.length === 0 &&
    webSearchQueries.length === 0
  )
    return null;
  return (
    <div className="grid gap-1.5 text-xs">
      {message.jumpCards.map((card) => (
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
            close();
            if (location.hash === card.targetHashUrl)
              window.dispatchEvent(new Event('qiandu:repeat-source-jump'));
            else location.hash = card.targetHashUrl;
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
      {webSearchQueries.length > 0 && (
        <div
          data-web-search-queries=""
          aria-label="本次联网搜索词"
          className="flex flex-wrap items-center gap-1.5 text-2xs text-[var(--qiandu-muted)]"
        >
          <span className="inline-flex items-center gap-1">
            <Search size={12} aria-hidden="true" />
            检索词
          </span>
          {webSearchQueries.map((query) => (
            <span
              key={query}
              className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] px-1.5 py-0.5 text-[var(--qiandu-ink)]"
            >
              {query}
            </span>
          ))}
        </div>
      )}
      {webSources.map((source) => (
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
