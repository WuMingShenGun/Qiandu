import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  NOTE_UNDO_WINDOW_MS,
  type BookChapterSummary,
  type BookPageLayer,
  type NoteCategory,
  type NoteRecord,
  type RegionAnchor,
} from '@qiandu/shared';
import { notesClient, toCachedReadOnlyNotes } from '../../lib/notes-client.ts';
import { offlineCache } from '../../lib/offline-cache.ts';
import { enqueueOfflineCreateNote } from '../../lib/offline-action-queue.ts';
import { sortNotesByBookPosition } from './reader-note-relocation.ts';
import {
  computeToolbarPosition,
  extractReaderSelection,
  readCurrentSelection,
  scheduleSelectionRetry,
  shouldClearSelectionOnScroll,
  type ExtractedReaderSelection,
} from './reader-selection.ts';
import type { ReaderToastState } from './ReaderToastBar.tsx';

interface UseReaderNotesControllerOptions {
  readonly bookId: string;
  readonly refreshNoteAi: boolean;
  readonly offlineMode: boolean;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly nativeLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly ocrLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly chapters: readonly BookChapterSummary[];
  readonly getPrintedPageLabel: (physicalPage: number) => string;
  readonly setNotes: (
    updater:
      | readonly NoteRecord[]
      | ((prev: readonly NoteRecord[]) => readonly NoteRecord[]),
  ) => void;
  readonly onOpenSidebar: () => void;
  readonly onCloseSidebar: () => void;
  readonly onCloseChapters: () => void;
}

function copyTextFallback(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function mergeUpsertNotes(
  prev: readonly NoteRecord[],
  incoming: readonly NoteRecord[],
  chapters: readonly BookChapterSummary[] = [],
): readonly NoteRecord[] {
  const byId = new Map<string, NoteRecord>();
  for (const note of prev) {
    byId.set(note.id, note);
  }
  for (const note of incoming) {
    byId.set(note.id, note);
  }
  return sortNotesByBookPosition(Array.from(byId.values()), chapters);
}

function selectionIntersectsContainer(
  sel: Selection | null,
  container: HTMLElement,
): boolean {
  if (!sel || sel.rangeCount === 0) return false;
  try {
    return sel.getRangeAt(0).intersectsNode(container);
  } catch {
    return false;
  }
}

export function useReaderNotesController({
  bookId,
  refreshNoteAi,
  offlineMode,
  scrollContainerRef,
  nativeLayerByPhysical,
  ocrLayerByPhysical,
  chapters,
  getPrintedPageLabel,
  setNotes,
  onOpenSidebar,
  onCloseSidebar,
  onCloseChapters,
}: UseReaderNotesControllerOptions) {
  const [trackedBookId, setTrackedBookId] = useState(bookId);
  const [activeSelection, setActiveSelection] =
    useState<ExtractedReaderSelection | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [focusEditorNoteId, setFocusEditorNoteId] = useState<string | null>(
    null,
  );
  const [rebindingNoteId, setRebindingNoteId] = useState<string | null>(null);
  const [pendingDeleteNote, setPendingDeleteNote] = useState<NoteRecord | null>(
    null,
  );
  const [toast, setToast] = useState<ReaderToastState | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const cacheSession = useRef<string | null>(null);
  const saveReaderNote = useCallback(
    async <Result>(write: () => Promise<Result>) => {
      const session = cacheSession.current;
      const result = await write();
      if (offlineCache.isSessionCurrent(session)) {
        void notesClient
          .listBookNotes(bookId, undefined, session)
          .catch(() => undefined);
      }
      return result;
    },
    [bookId],
  );

  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setActiveSelection(null);
    setActiveNoteId(null);
    setFocusEditorNoteId(null);
    setRebindingNoteId(null);
    setPendingDeleteNote(null);
  }

  const mountedRef = useRef(true);
  const bookIdRef = useRef(bookId);
  const chaptersRef = useRef(chapters);
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const retryCleanupRef = useRef<(() => void) | null>(null);
  const selectionScrollOriginRef = useRef<{
    readonly top: number;
    readonly left: number;
  } | null>(null);
  const saveSeqByNoteRef = useRef<Map<string, number>>(new Map());
  const deletedNoteIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    selectionScrollOriginRef.current = null;
  }, [bookId]);

  useEffect(() => {
    if (offlineMode || !refreshNoteAi) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const versions = new Map(saveSeqByNoteRef.current);
      const response = await notesClient
        .readNoteSnapshot(bookId, controller.signal, cacheSession.current)
        .catch(() => null);
      if (controller.signal.aborted) return;
      if (response) {
        void offlineCache
          .cacheNotes(
            bookId,
            toCachedReadOnlyNotes(response.data.notes),
            response.ticket,
          )
          .catch(() => undefined);
        const latest = new Map(
          response.data.notes
            .filter(
              (note) =>
                note.type === 'margin' &&
                note.body &&
                !deletedNoteIdsRef.current.has(note.id) &&
                versions.get(note.id) === saveSeqByNoteRef.current.get(note.id),
            )
            .map((note) => [note.id, note]),
        );
        setNotes((previous) => {
          const next = previous.map((note) => {
            const fresh = latest.get(note.id);
            if (
              !fresh ||
              fresh.body !== note.body ||
              fresh.updatedAt !== note.updatedAt ||
              (note.categorySource === 'manual' &&
                fresh.categorySource !== 'manual') ||
              (fresh.categorySource === note.categorySource &&
                fresh.category === note.category &&
                fresh.aiDraft?.updatedAt === note.aiDraft?.updatedAt)
            )
              return note;
            return {
              ...note,
              category: fresh.category,
              categorySource: fresh.categorySource,
              aiDraft: fresh.aiDraft,
            };
          });
          return next.some((note, index) => previous[index] !== note)
            ? next
            : previous;
        });
      }
      timer = window.setTimeout(refresh, 12_000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [bookId, offlineMode, refreshNoteAi, setNotes]);

  useEffect(() => {
    chaptersRef.current = chapters;
  }, [chapters]);

  useEffect(() => {
    bookIdRef.current = bookId;
    cacheSession.current = offlineCache.captureSession();
    saveSeqByNoteRef.current.clear();
    deletedNoteIdsRef.current.clear();
  }, [bookId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      retryCleanupRef.current?.();
      retryCleanupRef.current = null;
    };
  }, []);

  const showToast = useCallback(
    (
      message: string,
      options?: {
        readonly tone?: 'neutral' | 'warn';
        readonly durationMs?: number;
        readonly undo?: { readonly noteId: string; readonly undoToken: string };
      },
    ) => {
      if (!mountedRef.current) return;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      toastSeqRef.current += 1;
      const id = toastSeqRef.current;
      setToast({
        id,
        message,
        tone: options?.tone ?? 'neutral',
        undo: options?.undo,
      });
      const durationMs =
        options?.durationMs ?? (options?.undo ? NOTE_UNDO_WINDOW_MS : 3200);
      toastTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        setToast((prev) => (prev?.id === id ? null : prev));
        toastTimerRef.current = null;
      }, durationMs);
    },
    [],
  );

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const clearBrowserSelection = useCallback(() => {
    selectionScrollOriginRef.current = null;
    setActiveSelection(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore selection clear failures
    }
  }, []);

  const captureCurrentSelection = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      selectionScrollOriginRef.current = null;
      setActiveSelection(null);
      return false;
    }
    const sel = window.getSelection();
    const cachedPage =
      offlineMode && container.querySelector('[data-offline-page-hit]');
    if (
      cachedPage &&
      sel?.rangeCount &&
      !sel.isCollapsed &&
      cachedPage.contains(sel.getRangeAt(0).commonAncestorContainer)
    ) {
      const text = sel.toString();
      const toolbarPosition = computeToolbarPosition(
        sel.getRangeAt(0).getBoundingClientRect(),
        { width: window.innerWidth, height: window.innerHeight },
      );
      selectionScrollOriginRef.current = {
        top: container.scrollTop,
        left: container.scrollLeft,
      };
      setActiveSelection({
        copyText: text,
        rawText: text,
        canonicalText: text,
        anchors: [],
        wasSplit: false,
        toolbarPosition,
      });
      return true;
    }
    const extracted = extractReaderSelection(sel, container, {
      getNativeLayer: (page) => nativeLayerByPhysical.get(page),
      getOcrLayer: (page) => ocrLayerByPhysical.get(page),
      getPrintedPage: getPrintedPageLabel,
    });
    if (extracted) {
      selectionScrollOriginRef.current = {
        top: container.scrollTop,
        left: container.scrollLeft,
      };
      setActiveSelection(extracted);
      return true;
    }
    selectionScrollOriginRef.current = null;
    setActiveSelection(null);
    return false;
  }, [
    getPrintedPageLabel,
    offlineMode,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    scrollContainerRef,
  ]);

  // Listen for pointerup on window (without duplicate mouseup) + keyup on container,
  // with next-frame anti-empty-read retry.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    const triggerCapture = () => {
      retryCleanupRef.current?.();
      retryCleanupRef.current = null;

      const immediate = readCurrentSelection();
      if (immediate && captureCurrentSelection()) {
        return;
      }

      // Next-frame anti-empty-read retry so browser selection commits never drop selections.
      retryCleanupRef.current = scheduleSelectionRetry(
        () => window.getSelection(),
        (text) => {
          retryCleanupRef.current = null;
          if (!mountedRef.current) return;
          if (text) {
            captureCurrentSelection();
          } else {
            selectionScrollOriginRef.current = null;
            setActiveSelection(null);
          }
        },
      );
    };

    const handlePointerUp = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-reader-toolbar], input, textarea')) {
        return;
      }
      const sel = window.getSelection();
      const insideContainer = Boolean(target && container.contains(target));
      if (!insideContainer && !selectionIntersectsContainer(sel, container)) {
        return;
      }
      triggerCapture();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-reader-toolbar], input, textarea')) {
        return;
      }
      triggerCapture();
    };

    const handleSelectionChange = () => {
      const current = readCurrentSelection();
      if (!current) {
        selectionScrollOriginRef.current = null;
        setActiveSelection(null);
      }
    };

    const handleScroll = () => {
      if (
        !shouldClearSelectionOnScroll(selectionScrollOriginRef.current, {
          top: container.scrollTop,
          left: container.scrollLeft,
        })
      ) {
        return;
      }
      selectionScrollOriginRef.current = null;
      setActiveSelection((prev) => (prev ? null : prev));
    };

    window.addEventListener('pointerup', handlePointerUp);
    container.addEventListener('keyup', handleKeyUp);
    container.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('selectionchange', handleSelectionChange);

    return () => {
      retryCleanupRef.current?.();
      retryCleanupRef.current = null;
      window.removeEventListener('pointerup', handlePointerUp);
      container.removeEventListener('keyup', handleKeyUp);
      container.removeEventListener('scroll', handleScroll);
      document.removeEventListener('selectionchange', handleSelectionChange);
    };
  }, [captureCurrentSelection, scrollContainerRef]);

  // Escape cancels manual rebind mode cleanly.
  useEffect(() => {
    if (rebindingNoteId === null) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setRebindingNoteId(null);
      clearBrowserSelection();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [clearBrowserSelection, rebindingNoteId]);

  const createSelectionNotes = useCallback(
    async (openForAnnotation: boolean, offlineBody = '') => {
      if (!activeSelection || busyAction) {
        return;
      }
      const reqBookId = bookId;
      if (offlineMode) {
        const createdAt = new Date().toISOString();
        const noteBody = openForAnnotation ? offlineBody.trim() : '';
        const localNotes = await Promise.all(
          activeSelection.anchors.map(async (anchor) => {
            const localAnchor = {
              kind: 'quote' as const,
              physicalPage: anchor.physicalPage,
              printedPage: anchor.printedPage ?? String(anchor.physicalPage),
              layerType: anchor.layerType,
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              quote: anchor.quote,
              contextBefore: anchor.contextBefore,
              contextAfter: anchor.contextAfter,
            };
            const action = await enqueueOfflineCreateNote({
              actionType: 'create_note',
              bookId: reqBookId,
              chapterId: null,
              type: openForAnnotation ? 'margin' : 'highlight',
              body: noteBody,
              createdAt,
              anchor: localAnchor,
            });
            return {
              id: action.noteId,
              bookId: reqBookId,
              type: 'margin' as const,
              body: noteBody,
              category: null,
              anchor: localAnchor,
              regionBox: null,
              cropImageUrl: null,
              anchorStatus: 'anchored' as const,
              createdAt,
              updatedAt: createdAt,
            };
          }),
        );
        setNotes((previous) =>
          mergeUpsertNotes(previous, localNotes, chaptersRef.current),
        );
        const priorNotes = await offlineCache.getNotes(reqBookId);
        await offlineCache.cacheNotes(reqBookId, [
          ...priorNotes,
          ...localNotes,
        ]);
        clearBrowserSelection();
        showToast('离线笔记已保存，联网后自动同步');
        return;
      }
      setBusyAction(true);
      try {
        const items = activeSelection.anchors.map((anchor) => ({
          type: 'margin' as const,
          body: '',
          anchor: {
            kind: 'quote' as const,
            physicalPage: anchor.physicalPage,
            printedPage: anchor.printedPage,
            layerType: anchor.layerType,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            quote: anchor.quote,
            contextBefore: anchor.contextBefore,
            contextAfter: anchor.contextAfter,
          },
        }));

        const res = await saveReaderNote(() =>
          items.length > 1
            ? notesClient.createNotesBatch(reqBookId, items)
            : notesClient.createNote(reqBookId, items[0]!),
        );

        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;

        setNotes((prev) =>
          mergeUpsertNotes(prev, res.notes, chaptersRef.current),
        );
        clearBrowserSelection();

        if (res.wasSplit || items.length > 1) {
          showToast(`跨页选中已自动拆分为 ${res.notes.length} 条记录`);
        }

        if (openForAnnotation) {
          setActiveNoteId(res.note.id);
          setFocusEditorNoteId(res.note.id);
          onCloseChapters();
          onOpenSidebar();
        } else {
          setActiveNoteId(res.note.id);
        }
      } catch (err) {
        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
        showToast(
          err instanceof Error ? err.message : '保存划线失败，请稍后重试。',
          { tone: 'warn' },
        );
      } finally {
        if (mountedRef.current) {
          setBusyAction(false);
        }
      }
    },
    [
      activeSelection,
      bookId,
      saveReaderNote,
      busyAction,
      clearBrowserSelection,
      offlineMode,
      onCloseChapters,
      onOpenSidebar,
      setNotes,
      showToast,
    ],
  );

  const handleHighlight = useCallback(() => {
    void createSelectionNotes(false);
  }, [createSelectionNotes]);

  const handleAnnotate = useCallback(
    (offlineBody?: string) => {
      void createSelectionNotes(true, offlineBody ?? '');
    },
    [createSelectionNotes],
  );

  const handleCopy = useCallback(() => {
    if (!activeSelection) return;
    const text = activeSelection.copyText;
    const finish = () => {
      if (!mountedRef.current) return;
      clearBrowserSelection();
      showToast('已复制选中原文');
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(text)
        .then(finish)
        .catch(() => {
          copyTextFallback(text);
          finish();
        });
    } else {
      copyTextFallback(text);
      finish();
    }
  }, [activeSelection, clearBrowserSelection, showToast]);

  const handleConfirmRebind = useCallback(async () => {
    if (
      !rebindingNoteId ||
      !activeSelection ||
      activeSelection.anchors.length !== 1 ||
      busyAction
    ) {
      return;
    }
    const reqBookId = bookId;
    const targetNoteId = rebindingNoteId;
    const anchor = activeSelection.anchors[0]!;
    setBusyAction(true);
    try {
      const updated = await saveReaderNote(() =>
        notesClient.reanchorNote(targetNoteId, {
          anchor: {
            kind: 'quote',
            physicalPage: anchor.physicalPage,
            printedPage: anchor.printedPage,
            layerType: anchor.layerType,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            quote: anchor.quote,
            contextBefore: anchor.contextBefore,
            contextAfter: anchor.contextAfter,
          },
        }),
      );
      if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
      setNotes((prev) =>
        mergeUpsertNotes(prev, [updated], chaptersRef.current),
      );
      setRebindingNoteId(null);
      setActiveNoteId(updated.id);
      clearBrowserSelection();
      showToast('已重新绑定锚点');
    } catch (err) {
      if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
      showToast(
        err instanceof Error
          ? err.message
          : '重新绑定锚点失败，请重新选择正文。',
        { tone: 'warn' },
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  }, [
    activeSelection,
    bookId,
    saveReaderNote,
    busyAction,
    clearBrowserSelection,
    rebindingNoteId,
    setNotes,
    showToast,
  ]);

  const handleUpdateNote = useCallback(
    async (
      noteId: string,
      patch: {
        readonly body?: string;
        readonly category?: NoteCategory | null;
      },
    ) => {
      if (offlineMode || deletedNoteIdsRef.current.has(noteId)) return;
      const reqBookId = bookId;
      const nextSeq = (saveSeqByNoteRef.current.get(noteId) ?? 0) + 1;
      saveSeqByNoteRef.current.set(noteId, nextSeq);

      try {
        const updated = await saveReaderNote(() =>
          notesClient.updateNote(noteId, patch),
        );
        if (
          !mountedRef.current ||
          bookIdRef.current !== reqBookId ||
          deletedNoteIdsRef.current.has(noteId) ||
          saveSeqByNoteRef.current.get(noteId) !== nextSeq
        ) {
          return;
        }
        setNotes((prev) =>
          prev.map((n) => (n.id === updated.id ? updated : n)),
        );
      } catch (err) {
        if (
          !mountedRef.current ||
          bookIdRef.current !== reqBookId ||
          deletedNoteIdsRef.current.has(noteId) ||
          saveSeqByNoteRef.current.get(noteId) !== nextSeq
        ) {
          return;
        }
        showToast(
          err instanceof Error ? err.message : '自动保存失败，请检查网络连接。',
          { tone: 'warn' },
        );
      }
    },
    [bookId, saveReaderNote, offlineMode, setNotes, showToast],
  );

  const handleCreateChapterThought = useCallback(
    async (chapterId: string) => {
      if (offlineMode || busyAction) return;
      const reqBookId = bookId;
      setBusyAction(true);
      try {
        const res = await saveReaderNote(() =>
          notesClient.createNote(reqBookId, {
            type: 'margin',
            body: '',
            anchor: { kind: 'chapter', chapterId },
          }),
        );
        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
        setNotes((prev) =>
          mergeUpsertNotes(prev, res.notes, chaptersRef.current),
        );
        setActiveNoteId(res.note.id);
        setFocusEditorNoteId(res.note.id);
        onCloseChapters();
        onOpenSidebar();
      } catch (err) {
        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
        showToast(
          err instanceof Error ? err.message : '创建本章想法失败，请稍后重试。',
          { tone: 'warn' },
        );
      } finally {
        if (mountedRef.current) {
          setBusyAction(false);
        }
      }
    },
    [
      bookId,
      saveReaderNote,
      busyAction,
      offlineMode,
      onCloseChapters,
      onOpenSidebar,
      setNotes,
      showToast,
    ],
  );

  const executeDeleteNote = useCallback(
    async (note: NoteRecord) => {
      if (offlineMode || busyAction) return;
      const reqBookId = bookId;
      // Suppress any in-flight or unmount auto-save PATCH for this note immediately.
      deletedNoteIdsRef.current.add(note.id);
      setBusyAction(true);
      try {
        const res = await saveReaderNote(() => notesClient.deleteNote(note.id));
        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
        setNotes((prev) => prev.filter((item) => item.id !== note.id));
        if (activeNoteId === note.id) {
          setActiveNoteId(null);
        }
        if (rebindingNoteId === note.id) {
          setRebindingNoteId(null);
        }
        const label =
          note.body.trim().length > 0
            ? '批注'
            : note.anchor.kind === 'chapter'
              ? '本章想法'
              : '划线';
        const remaining = res.undoDeadline - performance.now();
        if (!(remaining > 0)) {
          showToast(`已删除${label}，撤销时间已过。`);
          return;
        }
        showToast(`已删除${label}`, {
          durationMs: remaining,
          undo: {
            noteId: res.deletedNoteId,
            undoToken: res.undoToken,
          },
        });
      } catch (err) {
        deletedNoteIdsRef.current.delete(note.id);
        if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
        showToast(
          err instanceof Error ? err.message : '删除笔记失败，请稍后重试。',
          { tone: 'warn' },
        );
      } finally {
        if (mountedRef.current) {
          setBusyAction(false);
        }
      }
    },
    [
      activeNoteId,
      bookId,
      saveReaderNote,
      busyAction,
      offlineMode,
      rebindingNoteId,
      setNotes,
      showToast,
    ],
  );

  const requestDeleteNote = useCallback(
    (note: NoteRecord) => {
      if (offlineMode) return;
      // Pure highlights / empty chapter thoughts delete immediately with 5s undo toast;
      // annotations (body non-empty) confirm first.
      if (note.body.trim().length === 0) {
        void executeDeleteNote(note);
      } else {
        setPendingDeleteNote(note);
      }
    },
    [executeDeleteNote, offlineMode],
  );

  const confirmDeleteNote = useCallback(() => {
    if (!pendingDeleteNote) return;
    const target = pendingDeleteNote;
    setPendingDeleteNote(null);
    void executeDeleteNote(target);
  }, [executeDeleteNote, pendingDeleteNote]);

  const cancelDeleteNote = useCallback(() => {
    setPendingDeleteNote(null);
  }, []);

  const handleUndoDelete = useCallback(async () => {
    if (!toast?.undo || busyAction) return;
    const reqBookId = bookId;
    const { noteId, undoToken } = toast.undo;
    setBusyAction(true);
    try {
      const res = await saveReaderNote(() =>
        notesClient.undoDeleteNote(noteId, { undoToken }),
      );
      if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
      deletedNoteIdsRef.current.delete(noteId);
      setNotes((prev) =>
        mergeUpsertNotes(prev, [res.note], chaptersRef.current),
      );
      setActiveNoteId(res.note.id);
      dismissToast();
      showToast('已撤销删除');
    } catch (err) {
      if (!mountedRef.current || bookIdRef.current !== reqBookId) return;
      dismissToast();
      showToast(
        err instanceof Error ? err.message : '撤销窗口已过期，无法恢复该记录。',
        { tone: 'warn' },
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(false);
      }
    }
  }, [
    bookId,
    saveReaderNote,
    busyAction,
    dismissToast,
    setNotes,
    showToast,
    toast,
  ]);

  const handleSelectNoteFromPage = useCallback(
    (noteId: string) => {
      setActiveNoteId(noteId);
      setFocusEditorNoteId(noteId);
      onCloseChapters();
      onOpenSidebar();
    },
    [onCloseChapters, onOpenSidebar],
  );

  const createRegionNote = useCallback(
    async (anchor: RegionAnchor, body: string, clientRequestId: string) => {
      const result = await saveReaderNote(() =>
        notesClient.createNote(bookId, {
          type: 'margin',
          body,
          anchor,
          clientRequestId,
        }),
      );
      if (!mountedRef.current || bookIdRef.current !== bookId) return;
      setNotes((prev) =>
        mergeUpsertNotes(prev, result.notes, chaptersRef.current),
      );
      handleSelectNoteFromPage(result.note.id);
    },
    [bookId, saveReaderNote, setNotes, handleSelectNoteFromPage],
  );

  const startRebind = useCallback(
    (noteId: string) => {
      if (offlineMode) return;
      setRebindingNoteId(noteId);
      setActiveNoteId(noteId);
      onCloseSidebar();
      clearBrowserSelection();
    },
    [clearBrowserSelection, offlineMode, onCloseSidebar],
  );

  const cancelRebind = useCallback(() => {
    setRebindingNoteId(null);
    clearBrowserSelection();
  }, [clearBrowserSelection]);

  const clearFocusEditorRequest = useCallback(() => {
    setFocusEditorNoteId(null);
  }, []);

  return {
    captureCurrentSelection,
    activeSelection,
    activeNoteId,
    setActiveNoteId,
    focusEditorNoteId,
    clearFocusEditorRequest,
    rebindingNoteId,
    startRebind,
    cancelRebind,
    pendingDeleteNote,
    requestDeleteNote,
    confirmDeleteNote,
    cancelDeleteNote,
    toast,
    dismissToast,
    busyAction,
    handleHighlight,
    handleAnnotate,
    handleCopy,
    handleConfirmRebind,
    handleUpdateNote,
    handleCreateChapterThought,
    handleUndoDelete,
    handleSelectNoteFromPage,
    createRegionNote,
    showToast,
  };
}
