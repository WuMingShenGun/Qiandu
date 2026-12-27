import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  BookSummary,
  CognitiveArchetype,
  ReadingMode,
} from '@qiandu/shared';
import { BookReadingSettings } from './BookReadingSettings.tsx';
import { CognitiveArchetypeRow } from './CognitiveArchetypeRow.tsx';
import type { BookDetailState } from './useBookDetailController.ts';

interface BookEntryCardsSectionProps {
  readonly state: Extract<BookDetailState, { status: 'ready' | 'offline' }>;
  readonly isOffline: boolean;
  readonly onReadingSettingsChanged: (book: BookSummary) => void;
}

export function BookEntryCardsSection({
  state,
  isOffline,
  onReadingSettingsChanged,
}: BookEntryCardsSectionProps) {
  const book = state.book;
  const chapterCount = state.status === 'ready' ? state.chapters.length : 0;

  return (
    <>
      <BookDetailFacts
        book={book}
        chapterCount={chapterCount}
        offline={state.offline || isOffline}
        onReadingSettingsChanged={onReadingSettingsChanged}
      />
      {state.status === 'ready' && !isOffline && (
        <BookReadingSettings
          key={book.id}
          book={state.book}
          onChanged={onReadingSettingsChanged}
        />
      )}

      {state.status === 'ready' && state.book.readingGoal && (
        <section className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs">
          <h2 className="font-medium text-[var(--qiandu-muted)]">阅读目标</h2>
          <p className="mt-1.5 leading-relaxed text-[var(--qiandu-ink)]">
            {state.book.readingGoal}
          </p>
        </section>
      )}
    </>
  );
}

function BookDetailFacts({
  book,
  chapterCount,
  offline,
  onReadingSettingsChanged,
}: {
  readonly book: Pick<
    BookSummary,
    'id' | 'readingMode' | 'allowOutboundContent' | 'pageCount'
  > & {
    readonly cognitiveArchetype?: CognitiveArchetype;
    readonly archetypeConfirmed?: boolean;
  };
  readonly chapterCount: number;
  readonly offline: boolean;
  readonly onReadingSettingsChanged: (book: BookSummary) => void;
}) {
  return (
    <dl className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs sm:grid-cols-3">
      <ReadingModeCard readingMode={book.readingMode} />
      {book.readingMode === 'cognitive' && (
        <CognitiveArchetypeRow
          key={book.id}
          bookId={book.id}
          cognitiveArchetype={book.cognitiveArchetype ?? 'general'}
          archetypeConfirmed={book.archetypeConfirmed ?? false}
          offline={offline}
          onChanged={onReadingSettingsChanged}
        />
      )}
      <OutboundAuthorizationCard
        allowOutboundContent={book.allowOutboundContent}
      />
      <BookLengthCard pageCount={book.pageCount} chapterCount={chapterCount} />
    </dl>
  );
}

function ReadingModeCard({
  readingMode,
}: {
  readonly readingMode: ReadingMode;
}) {
  return (
    <div>
      <dt className="text-[var(--qiandu-muted)]">阅读模式</dt>
      <dd className="mt-1 font-medium text-[var(--qiandu-ink)]">
        {readingMode === 'cognitive' ? '认知理解' : '阅读体悟'}
      </dd>
    </div>
  );
}

function OutboundAuthorizationCard({
  allowOutboundContent,
}: {
  readonly allowOutboundContent: boolean;
}) {
  return (
    <div>
      <dt className="text-[var(--qiandu-muted)]">原文外发授权</dt>
      <dd className="mt-1 flex items-center gap-1 font-medium">
        {allowOutboundContent ? (
          <>
            <ShieldCheck
              className="h-3.5 w-3.5 text-[var(--qiandu-sage)]"
              aria-hidden="true"
            />
            允许
          </>
        ) : (
          <>
            <ShieldAlert
              className="h-3.5 w-3.5 text-[var(--qiandu-warn-text)]"
              aria-hidden="true"
            />
            已禁止（纯本地）
          </>
        )}
      </dd>
    </div>
  );
}

function BookLengthCard({
  pageCount,
  chapterCount,
}: {
  readonly pageCount: number;
  readonly chapterCount: number;
}) {
  return (
    <div>
      <dt className="text-[var(--qiandu-muted)]">页数 / 章节</dt>
      <dd className="mt-1 font-mono font-medium">
        {pageCount} 页 · {chapterCount} 章
      </dd>
    </div>
  );
}
