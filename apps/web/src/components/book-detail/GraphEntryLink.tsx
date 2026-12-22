import type { BookSummary, BookPrepResponse } from '@qiandu/shared';
import { buildBookGraphHashUrl } from '../../lib/hash-route.ts';
import { graphEntryAvailable } from '../../lib/p3-entry-gates.ts';
import { AiUnavailableInlineCard } from '../AiUnavailableInlineCard.tsx';

export function GraphEntryLink({
  book,
  capabilities,
  offline,
  prep,
}: {
  book: Pick<BookSummary, 'id' | 'allowOutboundContent' | 'readingMode'>;
  capabilities: { features: { prep: { available: boolean } } } | null;
  offline: boolean;
  prep?: BookPrepResponse | null;
}) {
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (offline || !online) return null;
  if (!book.allowOutboundContent)
    return <span role="note">本书已禁止原文外发，无法打开知识图谱。</span>;
  if (capabilities && !capabilities.features.prep.available)
    return <AiUnavailableInlineCard />;
  if (
    !graphEntryAvailable(
      book,
      capabilities,
      prep
        ? {
            bookId: prep.bookId,
            mode: book.readingMode,
            chapters: prep.chapters,
          }
        : null,
      offline,
    )
  )
    return null;

  return (
    <a
      href={buildBookGraphHashUrl(book.id)}
      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
    >
      知识图谱
    </a>
  );
}
