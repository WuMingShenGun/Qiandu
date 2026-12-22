import type { ReactNode } from 'react';
import {
  NOTE_CATEGORIES,
  noteMatchRanges,
  type NoteKindFilter,
  type NotesQueryParams,
} from '@qiandu/shared';

const kindOptions: [NoteKindFilter | '', string][] = [
  ['', '全部类型'],
  ['highlight', '划线'],
  ['annotation', '批注'],
  ['insight', '体悟卡'],
];
const categoryLabels: Record<string, string> = {
  thought: '想法',
  question: '疑问',
  disagree: '反对',
  connection: '联想',
  uncategorized: '未分类',
};

export function HighlightedText({
  text,
  query,
}: {
  text: string;
  query: string;
}) {
  const ranges = noteMatchRanges(query, text);
  if (!ranges.length) return <>{text}</>;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const [index, range] of ranges.entries()) {
    if (range.start > cursor) nodes.push(text.slice(cursor, range.start));
    nodes.push(
      <mark
        key={index}
        className="rounded bg-[var(--qiandu-highlight-solid)] px-0.5"
      >
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

export function NotesPageFilters({
  query,
  update,
  books,
  bookId,
}: {
  query: NotesQueryParams;
  update: (next: NotesQueryParams) => void;
  books: readonly { id: string; title: string }[];
  bookId?: string;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <label className="sr-only" htmlFor="notes-search">
        搜索笔记正文与引文
      </label>
      <input
        id="notes-search"
        maxLength={2048}
        value={query.q ?? ''}
        onChange={(e) => update({ ...query, q: e.target.value })}
        placeholder="搜索正文与原文引文"
        className="min-w-48 flex-1 rounded-lg border bg-[var(--qiandu-surface)] px-3 py-2 text-sm"
      />
      <select
        aria-label="笔记类型"
        value={query.noteKind ?? ''}
        onChange={(e) =>
          update({
            ...query,
            noteKind: (e.target.value || undefined) as
              NoteKindFilter | undefined,
          })
        }
        className="rounded-lg border px-2 py-2 text-xs"
      >
        {kindOptions.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <select
        aria-label="笔记分类"
        value={query.category ?? ''}
        onChange={(e) =>
          update({
            ...query,
            category: (e.target.value ||
              undefined) as NotesQueryParams['category'],
          })
        }
        className="rounded-lg border px-2 py-2 text-xs"
      >
        <option value="">全部分类</option>
        {[...NOTE_CATEGORIES, 'uncategorized' as const].map((value) => (
          <option key={value} value={value}>
            {categoryLabels[value]}
          </option>
        ))}
      </select>
      <select
        aria-label="正文筛选"
        value={query.hasBody === undefined ? '' : String(query.hasBody)}
        onChange={(e) =>
          update({
            ...query,
            hasBody:
              e.target.value === '' ? undefined : e.target.value === 'true',
          })
        }
        className="rounded-lg border px-2 py-2 text-xs"
      >
        <option value="">有无正文</option>
        <option value="true">有正文</option>
        <option value="false">无正文</option>
      </select>
      <select
        aria-label="锚点状态"
        value={query.anchorStatus ?? ''}
        onChange={(e) =>
          update({
            ...query,
            anchorStatus: (e.target.value ||
              undefined) as NotesQueryParams['anchorStatus'],
          })
        }
        className="rounded-lg border px-2 py-2 text-xs"
      >
        <option value="">全部位置</option>
        <option value="anchored">已定位</option>
        <option value="needs_reanchor">待重新定位</option>
      </select>
      {bookId && (
        <a href="#/notes" className="rounded-lg border px-3 py-2 text-xs">
          全书库
        </a>
      )}
      <select
        aria-label="切换当前书"
        value={bookId ?? ''}
        onChange={(e) => {
          window.location.hash = e.target.value
            ? `#/books/${encodeURIComponent(e.target.value)}/notes`
            : '#/notes';
        }}
        className="max-w-full rounded-lg border px-2 py-2 text-xs"
      >
        <option value="">{bookId ? '全书库' : '切换当前书'}</option>
        {books.map((book) => (
          <option key={book.id} value={book.id}>
            {book.title}
          </option>
        ))}
      </select>
    </div>
  );
}
