import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  createGenerationGuard,
  type BookChapterSummary,
  type LearningSessionRecord,
  type ReadingProgressRecord,
  type ReflectiveDialogueContext,
  type VisiblePageRange,
  type UpdateReadingProgressRequest,
} from '@qiandu/shared';
import { cognitiveSessionClient as client } from '../../lib/cognitive-session-client.ts';
import {
  isAuthUnauthorizedError,
  isGenuineNetworkError,
} from '../../lib/network-error.ts';
import { findChapterForPage } from '../../lib/reader-math.ts';
import {
  MAX_READER_ZOOM,
  MIN_READER_ZOOM,
  readingPositionStore,
} from '../../lib/reading-position.ts';
export interface ZenPdfReaderViewProps {
  readonly requestedPage?: number | null;
  readonly requestedNoteId?: string | null;
  readonly requestedRange?:
    import('../../lib/hash-route.ts').BookReadRange | null;
  readonly bookId: string;
  readonly isOffline: boolean;
  readonly onOfflineDetected?: () => void;
  readonly onRetryOnline?: () => void;
  readonly onAuthRequired?: () => void;
  readonly onOpenReflectiveDialogue?: (
    context: ReflectiveDialogueContext,
  ) => void;
}

export function useInitialProgress({
  bookId,
  isOffline,
  onAuthRequired,
  onOfflineDetected,
}: ZenPdfReaderViewProps) {
  const [result, setResult] = useState<
    | {
        progress: ReadingProgressRecord;
        requestedPage: number | null;
      }
    | 'offline'
    | 'error'
    | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const callbacks = useRef({ onAuthRequired, onOfflineDetected });
  useEffect(() => {
    callbacks.current = { onAuthRequired, onOfflineDetected };
  }, [onAuthRequired, onOfflineDetected]);
  if (isOffline && result !== null) setResult(null);
  useEffect(() => {
    if (isOffline) return;
    const controller = new AbortController();
    void client
      .getProgress(bookId, controller.signal)
      .then(({ progress }) => {
        if (controller.signal.aborted) return;
        setResult({
          progress,
          requestedPage: readingPositionStore.takeRequestedPage(bookId),
        });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (isGenuineNetworkError(error)) {
          setResult('offline');
          callbacks.current.onOfflineDetected?.();
        } else {
          setResult('error');
          if (isAuthUnauthorizedError(error))
            callbacks.current.onAuthRequired?.();
        }
      });
    return () => controller.abort();
  }, [attempt, bookId, isOffline]);
  const offline = isOffline || result === 'offline';
  const restored =
    !offline &&
    result &&
    result !== 'error' &&
    result.progress.bookId === bookId
      ? result
      : null;
  return {
    offline,
    progress: restored?.progress ?? null,
    failed: !offline && result === 'error',
    retry: () => {
      setResult(null);
      setAttempt((value) => value + 1);
    },
    position: offline
      ? readingPositionStore.get(bookId)
      : restored
        ? {
            physicalPage:
              restored.requestedPage ?? restored.progress.currentPhysicalPage,
            scrollRatio:
              restored.requestedPage === null
                ? restored.progress.scrollRatio
                : 0,
            zoom: Math.min(
              MAX_READER_ZOOM,
              Math.max(
                MIN_READER_ZOOM,
                Math.round(restored.progress.zoom * 100),
              ),
            ),
          }
        : null,
  };
}

interface SessionOptions {
  bookId: string;
  progress: ReadingProgressRecord | null;
  chapters: readonly BookChapterSummary[];
  currentPage: number;
  online: boolean;
  inspecting: boolean;
}

export function shouldWriteProgress({
  inspecting,
  field,
}: {
  inspecting: boolean;
  field: keyof UpdateReadingProgressRequest;
}) {
  return !inspecting || field === 'zoom';
}

function useProgressSync(
  bookId: string,
  chapterId: string | null,
  ready: boolean,
  inspecting: boolean,
  initialZoom: number | undefined,
) {
  const [guard] = useState(createGenerationGuard);
  const flushLatest = useRef<(() => void) | null>(null);
  const lastSubmission = useRef<string | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const writing = useRef(Promise.resolve());
  const savedZoom = useRef(initialZoom);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!inspecting) return;
    guard.invalidate();
    window.clearTimeout(timer.current);
    flushLatest.current = null;
  }, [guard, inspecting]);
  useLayoutEffect(() => {
    const flush = () => {
      window.clearTimeout(timer.current);
      flushLatest.current?.();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      guard.invalidate();
    };
  }, [guard]);
  const schedule = useCallback(
    (
      physicalPage: number,
      scrollRatio: number,
      zoom: number,
      measureRanges?: () => readonly VisiblePageRange[] | undefined,
    ) => {
      window.clearTimeout(timer.current);
      flushLatest.current = null;
      const token = guard.begin(bookId, chapterId);
      if (!ready) return;
      const save = () => {
        if (!guard.isCurrent(token)) return;
        window.clearTimeout(timer.current);
        if (!measureRanges) flushLatest.current = null;
        const scale = zoom / 100;
        const writePosition = shouldWriteProgress({
          inspecting,
          field: 'currentPhysicalPage',
        });
        if (!writePosition && savedZoom.current === scale) return;
        const input = writePosition
          ? {
              currentPhysicalPage: physicalPage,
              currentChapterId: chapterId,
              scrollRatio,
              visiblePageRanges: measureRanges?.(),
              zoom: scale,
            }
          : { zoom: scale };
        const submission = measureRanges
          ? JSON.stringify([bookId, input])
          : undefined;
        if (submission && lastSubmission.current === submission) return;
        lastSubmission.current = submission;
        savedZoom.current = scale;
        writing.current = writing.current
          .then(() => client.updateProgress(bookId, input))
          .then(() => {
            if (guard.isCurrent(token)) setFailed(false);
          })
          .catch(() => {
            if (lastSubmission.current === submission)
              lastSubmission.current = undefined;
            if (savedZoom.current === scale) savedZoom.current = undefined;
            if (guard.isCurrent(token)) setFailed(true);
          });
      };
      if (!inspecting) flushLatest.current = save;
      timer.current = window.setTimeout(save, 450);
    },
    [bookId, chapterId, guard, ready, inspecting],
  );
  return { schedule, failed };
}

const stageLabels = new Map([
  ['pre_reading', '读前'],
  ['checkpoint', '回顾'],
  ['post_reading', '读后'],
  ['reading', '阅读中'],
]);

export function resumeBanner(
  progress: Pick<
    ReadingProgressRecord,
    'currentPhysicalPage' | 'currentChapterId' | 'lastStage' | 'scrollRatio'
  >,
  chapters: readonly BookChapterSummary[],
  session: Pick<LearningSessionRecord, 'chapterId' | 'stage'> | null,
) {
  if (
    !session &&
    progress.currentPhysicalPage === 1 &&
    progress.scrollRatio === 0 &&
    progress.lastStage === 'reading'
  )
    return '';
  const chapter =
    chapters.find((item) => item.id === progress.currentChapterId) ??
    findChapterForPage(progress.currentPhysicalPage, chapters);
  const stage =
    session?.chapterId === progress.currentChapterId
      ? session.stage
      : progress.lastStage;
  const location = chapter?.title || `第 ${progress.currentPhysicalPage} 页`;
  return `上次停在：${location} · ${stageLabels.get(stage) ?? stage}`;
}

export function useCognitiveSession({
  bookId,
  progress,
  chapters,
  currentPage,
  online,
  inspecting,
}: SessionOptions) {
  const savedChapter =
    progress?.currentPhysicalPage === currentPage &&
    chapters.find(
      (item) =>
        item.id === progress.currentChapterId &&
        item.startPhysicalPage <= currentPage &&
        item.endPhysicalPage >= currentPage,
    );
  const chapter = savedChapter || findChapterForPage(currentPage, chapters);
  const chapterId = chapter?.id ?? null;
  const ready = online && progress?.bookId === bookId && chapters.length > 0;
  const sync = useProgressSync(
    bookId,
    chapterId,
    ready,
    inspecting,
    progress?.zoom,
  );
  return { chapter, sync, ready };
}
