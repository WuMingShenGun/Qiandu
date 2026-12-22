import { useEffect, useRef, useState } from 'react';
import { type NoteRecord, type UpdateNoteRequest } from '@qiandu/shared';
import { notesClient } from '../lib/notes-client.ts';
import { authClient } from '../lib/auth-client.ts';
import { offlineCache } from '../lib/offline-cache.ts';
import { isGenuineNetworkError } from '../lib/network-error.ts';
import {
  noteWriteSignal,
  receivesLogoutBroadcasts,
  setNoteWritesBlocked,
  watchNoteLogin,
} from '../lib/note-write-lifecycle.ts';

type WriteQueues = Map<string, Promise<void>>;
const loginQueues = new WeakMap<AbortSignal, WriteQueues>();

export function noteWrites(login: AbortSignal) {
  let queues = loginQueues.get(login);
  if (!queues) {
    queues = new Map();
    loginQueues.set(login, queues);
  }
  return queues;
}

function enqueueNoteWrite(
  noteWriteQueues: WriteQueues,
  id: string,
  signal: AbortSignal,
  canStart: () => boolean,
  write: () => Promise<void>,
  onSettled?: () => void,
) {
  if (!canStart()) {
    onSettled?.();
    return Promise.resolve();
  }
  const settle = () => {
    onSettled?.();
    onSettled = undefined;
  };
  if (onSettled) signal.addEventListener('abort', settle, { once: true });
  const previous = noteWriteQueues.get(id) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      signal.removeEventListener('abort', settle);
      if (!canStart()) return;
      await write();
    })
    .finally(() => {
      settle();
      if (noteWriteQueues.get(id) === next) noteWriteQueues.delete(id);
    });
  noteWriteQueues.set(id, next);
  return next;
}

export function useNotesPageActions(
  login: AbortSignal,
  offline: boolean,
  onChange: (cacheSession: string | null, removedId?: string) => void,
) {
  const [candidate, setCandidate] = useState<NoteRecord | null>(null);
  const [undo, setUndo] = useState<{
    note: NoteRecord;
    token: string;
    deadline: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const canStartRef = useRef(!offline && navigator.onLine);
  const deleting = useRef(new Map<string, symbol>());
  const busyOwner = useRef<symbol | null>(null);
  const mounted = useRef(false);
  const candidateDirty = useRef(false);
  const [wasOffline, setWasOffline] = useState(offline);
  if (wasOffline !== offline) {
    setWasOffline(offline);
    setCandidate(null);
    setBusy(false);
    setUndo(null);
    setFailure('');
  }
  useEffect(() => {
    if (!offline) void watchNoteLogin();
    setNoteWritesBlocked(offline || !navigator.onLine);
    canStartRef.current = !offline && navigator.onLine;
    mounted.current = !offline;
    return () => {
      mounted.current = false;
    };
  }, [offline]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(
      () => setUndo(null),
      undo.deadline - performance.now(),
    );
    return () => window.clearTimeout(timer);
  }, [undo]);

  function enqueue(
    note: NoteRecord,
    write: (cacheSession: string | null) => Promise<() => void>,
    onSettled?: () => void,
    operation: 'save' | 'delete' | 'restore' = 'save',
  ) {
    if (offline || !navigator.onLine || login.aborted) {
      onSettled?.();
      return Promise.resolve();
    }
    const { id, bookId } = note;
    const ownsPage = () => mounted.current && !login.aborted;
    const session = offlineCache.captureSession();
    const queues = noteWrites(login);
    const verify =
      operation !== 'restore' && (queues.has(id) || !receivesLogoutBroadcasts);
    const signal = noteWriteSignal();
    const canStart = () =>
      !login.aborted &&
      !signal.aborted &&
      canStartRef.current &&
      navigator.onLine;
    const next = enqueueNoteWrite(
      queues,
      id,
      signal,
      canStart,
      async () => {
        if (verify) {
          const unconfirmed =
            '无法确认登录状态，笔记操作未确认，请重新加载后检查。';
          if (!receivesLogoutBroadcasts && !(await watchNoteLogin()))
            throw new Error(unconfirmed);
          if (!canStart()) return;
          try {
            await authClient.listSessions(AbortSignal.any([signal, login]));
          } catch (cause) {
            if (!canStart()) return;
            throw new Error(unconfirmed, { cause });
          }
          if (!canStart()) return;
        }
        const apply = await write(session);
        if (ownsPage()) {
          setFailure('');
          apply();
        }
        if (!login.aborted && offlineCache.isSessionCurrent(session))
          void notesClient
            .listBookNotes(bookId, login, session)
            .catch(() => undefined);
      },
      onSettled,
    ).catch((cause: unknown) => {
      if (ownsPage()) {
        setFailure(
          isGenuineNetworkError(cause)
            ? '网络中断，笔记操作未确认'
            : cause instanceof Error
              ? cause.message
              : '笔记操作失败',
        );
        onChange(session);
      }
    });
    return next;
  }

  function save(note: NoteRecord, patch: UpdateNoteRequest) {
    if (deleting.current.has(note.id)) return;
    enqueue(note, async (cacheSession) => {
      await notesClient.updateNote(note.id, patch, login);
      return () => {
        if (!deleting.current.has(note.id)) onChange(cacheSession);
      };
    });
  }

  function remove(note: NoteRecord) {
    if (busy || offline || !navigator.onLine) return;
    const owner = Symbol();
    deleting.current.set(note.id, owner);
    busyOwner.current = owner;
    setBusy(true);
    void enqueue(
      note,
      async (cacheSession) => {
        const result = await notesClient.deleteNote(note.id, login);
        const deadline = result.undoDeadline;
        return () => {
          if (busyOwner.current !== owner) return;
          if (deadline > performance.now()) {
            setUndo({ note, token: result.undoToken, deadline });
          } else {
            setUndo(null);
            setFailure('笔记已删除，撤销时间已过。');
          }
          onChange(cacheSession, note.id);
        };
      },
      () => {
        if (deleting.current.get(note.id) === owner)
          deleting.current.delete(note.id);
        if (busyOwner.current === owner) {
          busyOwner.current = null;
          if (mounted.current && !login.aborted) {
            setBusy(false);
            setCandidate(null);
          }
        }
      },
      'delete',
    );
  }

  return {
    candidate,
    busy,
    failure,
    undo,
    save,
    requestDelete(note: NoteRecord, savedBody: string) {
      candidateDirty.current = note.body.trim() !== savedBody.trim();
      if (note.body.trim()) setCandidate(note);
      else remove(note);
    },
    cancelDelete() {
      if (candidate && candidateDirty.current)
        save(candidate, { body: candidate.body });
      setCandidate(null);
    },
    confirmDelete() {
      if (candidate) remove(candidate);
    },
    restore() {
      if (!undo || busy) return;
      const owner = Symbol();
      busyOwner.current = owner;
      setBusy(true);
      void enqueue(
        undo.note,
        async (cacheSession) => {
          await notesClient.undoDeleteNote(
            undo.note.id,
            {
              undoToken: undo.token,
            },
            login,
          );
          return () => {
            if (busyOwner.current === owner) onChange(cacheSession);
          };
        },
        () => {
          if (busyOwner.current === owner) {
            busyOwner.current = null;
            if (mounted.current && !login.aborted) {
              setUndo(null);
              setBusy(false);
            }
          }
        },
        'restore',
      );
    },
  };
}
