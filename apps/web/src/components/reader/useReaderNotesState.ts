import { useCallback, useEffect, useRef, useState } from 'react';
import type { NoteRecord } from '@qiandu/shared';
import { notesClient, toCachedReadOnlyNotes } from '../../lib/notes-client.ts';
import { offlineCache } from '../../lib/offline-cache.ts';

type NotesUpdate =
  | readonly NoteRecord[]
  | ((previous: readonly NoteRecord[]) => readonly NoteRecord[]);

export function useReaderNotesState(
  bookId: string,
  offline: boolean,
  cycle: object | number,
) {
  const [state, setState] = useState<{
    bookId: string;
    cycle: object | number;
    loaded: boolean;
    notes: readonly NoteRecord[];
  }>({ bookId, cycle, loaded: false, notes: [] });
  const revision = useRef(0);
  const cacheSession = useRef<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const scopeRef = useRef({ bookId, cycle });
  const ready = state.bookId === bookId && state.cycle === cycle;
  if (!ready) setState({ bookId, cycle, loaded: false, notes: [] });
  const liveNotesLoaded = ready && state.loaded;
  const setNotes = useCallback(
    (update: NotesUpdate) => {
      revision.current += 1;
      setState((previous) => {
        if (previous.bookId !== bookId || previous.cycle !== cycle)
          return previous;
        const notes =
          typeof update === 'function' ? update(previous.notes) : update;
        return notes === previous.notes ? previous : { ...previous, notes };
      });
    },
    [bookId, cycle],
  );
  const refreshNotes = useCallback(async () => {
    if (offline) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const version = revision.current;
    const { data, ticket } = await notesClient.readNoteSnapshot(
      bookId,
      controller.signal,
      cacheSession.current,
    );
    if (
      controller.signal.aborted ||
      scopeRef.current.bookId !== bookId ||
      scopeRef.current.cycle !== cycle ||
      revision.current !== version
    )
      return;
    setState({ bookId, cycle, notes: data.notes, loaded: true });
    void offlineCache
      .cacheNotes(bookId, toCachedReadOnlyNotes(data.notes), ticket)
      .catch(() => undefined);
  }, [bookId, cycle, offline]);
  useEffect(() => {
    cacheSession.current = offlineCache.captureSession();
    scopeRef.current = { bookId, cycle };
    revision.current += 1;
    return () => requestRef.current?.abort();
  }, [bookId, cycle]);
  useEffect(() => {
    if (offline || liveNotesLoaded) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function recover() {
      await refreshNotes().catch(() => undefined);
      if (active) timer = setTimeout(recover, 12_000);
    }
    void recover();
    return () => {
      active = false;
      clearTimeout(timer);
      requestRef.current?.abort();
    };
  }, [offline, liveNotesLoaded, refreshNotes]);
  return {
    notes: ready ? state.notes : [],
    liveNotesLoaded,
    setNotes,
    refreshNotes,
  };
}
