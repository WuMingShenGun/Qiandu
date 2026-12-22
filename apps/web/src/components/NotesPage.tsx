import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  noteMatchRanges,
  type EnrichedNoteRecord,
  type NotesQueryParams,
} from '@qiandu/shared';
import { notesClient } from '../lib/notes-client.ts';
import { libraryClient } from '../lib/library-client.ts';
import { offlineCache } from '../lib/offline-cache.ts';
import {
  noteLoginSignal,
  setNoteWritesBlocked,
} from '../lib/note-write-lifecycle.ts';
import { buildBookReadHashUrl } from '../lib/hash-route.ts';
import { isGenuineNetworkError } from '../lib/network-error.ts';
import type { CachedReadOnlyNote } from '../lib/offline-cache.ts';
import { ReaderNoteCard } from './reader/ReaderNoteCard.tsx';
import { NoteDeleteDialog } from './reader/NoteDeleteDialog.tsx';
import { HighlightedText, NotesPageFilters } from './notes-page-filters.tsx';
import { noteWrites, useNotesPageActions } from './useNotesPageActions.ts';

type CachedEntry = {
  bookId: string;
  bookTitle: string;
  note: CachedReadOnlyNote;
};

type NotesPageProps = {
  bookId?: string;
  offline: boolean;
  onReload: () => void;
};

function subscribeToLogout(notify: () => void) {
  const login = noteLoginSignal();
  login.addEventListener('abort', notify);
  return () => login.removeEventListener('abort', notify);
}

export function NotesPage(props: NotesPageProps) {
  const [login] = useState(noteLoginSignal);
  const current = useSyncExternalStore(subscribeToLogout, noteLoginSignal);
  if (current !== login)
    return (
      <main className="mx-auto max-w-4xl space-y-3 px-4 py-8">
        <p role="status">
          登录状态已变化，未确认的笔记操作已停止。请重新加载笔记。
        </p>
        <button
          data-reload-notes
          className="underline"
          onClick={props.onReload}
        >
          重新加载笔记
        </button>
      </main>
    );
  return <NotesList {...props} login={login} />;
}

function NotesList({
  bookId,
  offline,
  login,
}: NotesPageProps & { login: AbortSignal }) {
  const [request, setRequest] = useState<{
    query: NotesQueryParams;
    cacheSession?: string | null;
  }>({ query: { bookId } });
  const { query } = request;
  const [notes, setNotes] = useState<EnrichedNoteRecord[]>([]);
  const [cached, setCached] = useState<CachedEntry[]>([]);
  const [books, setBooks] = useState<{ id: string; title: string }[]>([]);
  const [localOffline, setLocalOffline] = useState(
    offline || !navigator.onLine,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const initialized = useRef(false);
  const readOnly = offline || localOffline || !navigator.onLine;
  const actions = useNotesPageActions(
    login,
    readOnly,
    (cacheSession, removedId) => {
      if (removedId)
        setNotes((current) => current.filter((note) => note.id !== removedId));
      setRequest((current) => ({ query: current.query, cacheSession }));
    },
  );
  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, login]);
    const session = offlineCache.captureSession();
    void libraryClient
      .listBooks({ signal })
      .then((result) => {
        if (signal.aborted) return;
        setBooks(result.books.map(({ id, title }) => ({ id, title })));
        if (offlineCache.isSessionCurrent(session))
          return offlineCache.cacheBooks(result.books);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [readOnly, login]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, login]);
    const session =
      request.cacheSession === undefined
        ? offlineCache.captureSession()
        : request.cacheSession;
    const timer = window.setTimeout(() => {
      if (signal.aborted) return;
      if (!initialized.current) setLoading(true);
      setError('');
      if (offline || !navigator.onLine) {
        void loadCached().catch(cacheFailure);
        return;
      }
      const pendingWrites = noteWrites(login).size > 0;
      void notesClient
        .listNotes(request.query, signal)
        .then((response) => {
          if (signal.aborted) return;
          return pendingWrites
            ? Promise.all(noteWrites(login).values()).then(() =>
                signal.aborted
                  ? null
                  : notesClient.listNotes(request.query, signal),
              )
            : response;
        })
        .then((response) => {
          if (!response || signal.aborted) return;
          initialized.current = true;
          setNotes(response.notes);
          setLocalOffline(false);
          if (!offlineCache.isSessionCurrent(session)) return;
          void (async () => {
            const snapshotBooks = bookId
              ? [{ id: bookId }]
              : (await libraryClient.listBooks({ signal })).books;
            for (const book of snapshotBooks) {
              if (signal.aborted || !offlineCache.isSessionCurrent(session))
                return;
              void notesClient
                .listBookNotes(book.id, signal, session)
                .catch(() => undefined);
            }
          })().catch(() => undefined);
        })
        .catch(async (cause: unknown) => {
          if (signal.aborted) return;
          if (isGenuineNetworkError(cause)) {
            setNoteWritesBlocked(true);
            await loadCached().catch(cacheFailure);
          } else {
            setLocalOffline(false);
            setNotes([]);
            setError(cause instanceof Error ? cause.message : '笔记加载失败');
          }
        })
        .finally(() => {
          if (!signal.aborted) setLoading(false);
        });
    }, 150);
    function cacheFailure() {
      if (signal.aborted) return;
      setError('无法读取离线缓存');
      setLoading(false);
    }
    async function loadCached() {
      setLocalOffline(true);
      setNotes([]);
      const allBooks = await offlineCache.listBooks();
      const cachedBooks = bookId
        ? allBooks.filter((book) => book.id === bookId)
        : allBooks;
      if (signal.aborted) return;
      setBooks(allBooks.map(({ id, title }) => ({ id, title })));
      const entries = await Promise.all(
        cachedBooks.map(async (book) => ({
          book,
          notes: await offlineCache.getNotes(book.id),
        })),
      );
      if (signal.aborted) return;
      setCached(
        entries.flatMap(({ book, notes }) =>
          notes.map((note) => ({
            bookId: book.id,
            bookTitle: book.title,
            note,
          })),
        ),
      );
      setLoading(false);
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [bookId, offline, request, login]);
  const groups = useMemo(() => {
    const map = new Map<
      string,
      { title: string; entries: EnrichedNoteRecord[] }
    >();
    for (const note of notes) {
      const group =
        note.anchor.kind === 'book'
          ? '全书体悟'
          : (note.chapterTitle ?? '未分章');
      const key = `${note.bookId}:${note.chapterIndex ?? (note.anchor.kind === 'book' ? 'book' : 'none')}`;
      const section = map.get(key) ?? { title: group, entries: [] };
      section.entries.push(note);
      map.set(key, section);
    }
    let previousBook: string | undefined;
    return [...map].map(([key, value]) => {
      const first = value.entries[0]!;
      const bookHeading =
        !bookId && first.bookId !== previousBook ? first.bookTitle : null;
      previousBook = first.bookId;
      return { key, ...value, bookHeading };
    });
  }, [bookId, notes]);
  const cachedGroups = useMemo(() => {
    const filtered = cached.filter(({ note }) => {
      const kind =
        note.type === 'insight'
          ? 'insight'
          : note.body.trim()
            ? 'annotation'
            : 'highlight';
      return (
        (!query.noteKind || kind === query.noteKind) &&
        (query.category === undefined ||
          (query.category === 'uncategorized'
            ? !note.category
            : note.category === query.category)) &&
        (query.hasBody === undefined ||
          Boolean(note.body.trim()) === query.hasBody) &&
        (!query.anchorStatus || note.anchorStatus === query.anchorStatus) &&
        (!query.q?.trim() ||
          noteMatchRanges(
            query.q,
            `${note.body} ${note.quote}`.normalize('NFKC'),
          ).length > 0)
      );
    });
    const map = new Map<string, CachedEntry[]>();
    for (const entry of filtered.sort(
      (a, b) =>
        a.bookTitle.localeCompare(b.bookTitle) ||
        (a.note.physicalPage ?? Infinity) - (b.note.physicalPage ?? Infinity),
    )) {
      const group = map.get(entry.bookId) ?? [];
      group.push(entry);
      map.set(entry.bookId, group);
    }
    return [...map];
  }, [cached, query]);
  const jump = (id: string, page: number, noteId?: string) => {
    document.location.assign(buildBookReadHashUrl(id, page, noteId));
  };
  const copyLink = async (note: EnrichedNoteRecord) => {
    await navigator.clipboard.writeText(
      `${location.origin}${location.pathname}${buildBookReadHashUrl(note.bookId, sourcePage(note), note.id)}`,
    );
  };
  const sourcePage = (note: EnrichedNoteRecord) =>
    note.anchor.kind === 'quote'
      ? note.anchor.physicalPage
      : (note.chapterStartPage ?? 1);
  return (
    <main
      className="mx-auto w-full max-w-4xl space-y-5 px-4 py-8 sm:px-6"
      data-notes-page
    >
      <header className="space-y-3">
        <div>
          <p className="font-sans text-xs text-[var(--qiandu-muted)]">
            找到并回到位置
          </p>
          <h1 className="font-serif text-2xl font-semibold">我的笔记</h1>
        </div>
        <NotesPageFilters
          query={query}
          update={(next) => setRequest({ query: next })}
          books={books}
          bookId={bookId}
        />
      </header>
      {readOnly && (
        <p
          role="status"
          className="rounded-lg bg-[var(--qiandu-warn-bg)] p-3 text-xs"
        >
          离线只读，当前显示已缓存笔记。未确认的编辑不会自动补传。
        </p>
      )}
      {(error || actions.failure) && (
        <p
          role="alert"
          className="rounded-lg bg-[var(--qiandu-warn-bg)] p-3 text-xs"
        >
          {error || actions.failure}
        </p>
      )}
      {loading ? (
        <p role="status">正在读取笔记…</p>
      ) : readOnly ? (
        cachedGroups.length === 0 ? (
          <p className="rounded-xl border border-dashed p-8 text-center text-sm">
            缓存中没有符合条件的笔记
          </p>
        ) : (
          cachedGroups.map(([id, entries]) => (
            <section key={id} className="space-y-3">
              <h2 className="border-b pb-2 font-serif text-lg">
                {entries[0]?.bookTitle}
              </h2>
              {entries.map(({ bookId: id, bookTitle, note }) => (
                <article
                  key={note.id}
                  className="space-y-2 rounded-xl border bg-[var(--qiandu-paper)] p-3"
                >
                  <p className="text-xs text-[var(--qiandu-muted)]">
                    {bookTitle} ·{' '}
                    {note.printedPage
                      ? `第 ${note.printedPage} 页`
                      : note.chapterId
                        ? '本章想法'
                        : '全书体悟'}{' '}
                    {note.anchorStatus === 'needs_reanchor'
                      ? '· 待重新定位'
                      : ''}
                  </p>
                  {note.quote && (
                    <blockquote className="border-l-2 pl-3 text-sm">
                      <HighlightedText
                        text={note.quote}
                        query={query.q ?? ''}
                      />
                    </blockquote>
                  )}
                  {note.body && (
                    <p className="whitespace-pre-wrap text-sm">
                      <HighlightedText text={note.body} query={query.q ?? ''} />
                    </p>
                  )}
                  {note.physicalPage && (
                    <button
                      onClick={() => jump(id, note.physicalPage!, note.id)}
                      className="text-xs text-[var(--qiandu-accent)]"
                    >
                      打开缓存原文页
                    </button>
                  )}
                </article>
              ))}
            </section>
          ))
        )
      ) : groups.length === 0 ? (
        <p className="rounded-xl border border-dashed p-8 text-center text-sm">
          没有符合条件的笔记
        </p>
      ) : (
        groups.map(({ key, title, entries, bookHeading }) => (
          <section key={key} className="space-y-3">
            {bookHeading && (
              <h2 className="font-serif text-xl font-semibold">
                {bookHeading}
              </h2>
            )}
            {bookId ? (
              <h2 className="border-b pb-2 font-serif text-lg">{title}</h2>
            ) : (
              <h3 className="border-b pb-2 font-serif text-lg">{title}</h3>
            )}
            {entries.map((note) => (
              <div key={note.id} className="space-y-1">
                <div className="flex flex-wrap gap-3 text-xs">
                  <a
                    href={buildBookReadHashUrl(
                      note.bookId,
                      sourcePage(note),
                      note.id,
                    )}
                    className="text-[var(--qiandu-accent)]"
                  >
                    {note.bookTitle} ·{' '}
                    {note.anchor.kind === 'quote'
                      ? `第 ${note.anchor.physicalPage} 页`
                      : (note.chapterTitle ?? '全书体悟')}{' '}
                    · 回到原文
                  </a>
                  <button
                    onClick={() =>
                      void copyLink(note).catch(() =>
                        setError('无法复制链接，请使用原文链接的复制地址功能'),
                      )
                    }
                    className="underline"
                  >
                    复制定位链接
                  </button>
                </div>
                <ul>
                  <ReaderNoteCard
                    note={note}
                    chapterTitle={note.chapterTitle}
                    isActive={false}
                    shouldFocusEditor={false}
                    isRebindingThis={false}
                    isOffline={readOnly}
                    onEditorFocused={() => {}}
                    onSavePatch={(_id, patch) => actions.save(note, patch)}
                    onJumpToPage={(page) => jump(note.bookId, page)}
                    onJumpToSource={() =>
                      jump(note.bookId, sourcePage(note), note.id)
                    }
                    onStartRebind={() => {
                      document.location.assign(
                        buildBookReadHashUrl(
                          note.bookId,
                          sourcePage(note),
                          note.id,
                        ),
                      );
                    }}
                    onRequestDelete={(draft) =>
                      actions.requestDelete(draft, note.body)
                    }
                  />
                </ul>
                {note.matchedSnippets?.map((snippet, index) => (
                  <p
                    key={index}
                    className="rounded bg-[var(--qiandu-wash)] px-3 py-2 text-xs"
                  >
                    <HighlightedText text={snippet} query={query.q ?? ''} />
                  </p>
                ))}
              </div>
            ))}
          </section>
        ))
      )}
      {actions.undo && !readOnly && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-xl bg-[var(--qiandu-ink)] px-4 py-3 text-sm text-[var(--qiandu-paper)]"
        >
          已删除笔记
          <button
            className="underline"
            data-undo-delete
            disabled={actions.busy}
            onClick={actions.restore}
          >
            撤销
          </button>
        </div>
      )}
      <NoteDeleteDialog
        note={readOnly ? null : actions.candidate}
        busy={actions.busy}
        onCancel={actions.cancelDelete}
        onConfirm={actions.confirmDelete}
      />
    </main>
  );
}
