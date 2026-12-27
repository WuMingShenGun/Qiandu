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
  type PreReadingStateResponse,
  type ReadingProgressRecord,
  type ReflectiveDialogueContext,
  type SubmitPreReadingRequest,
  type VisiblePageRange,
  type UpdateReadingProgressRequest,
} from '@qiandu/shared';
import { readCompanionFocus } from './reader-sidebar-storage.ts';
import { isUnsentCheckpointDraft } from './checkpoint-ui-state.ts';
import { resolveStartupCompanionChapter } from './useCompanionViewportSync.ts';
import { checkpointClient } from '../../lib/checkpoint-client.ts';
import { authClient } from '../../lib/auth-client.ts';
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

// Only a conflicting, newer position can displace an autosaved answer.
// A checkpoint marked answering may already hold a verdict, so check the text.
async function hasStartupDraft(
  progress: ReadingProgressRecord,
  signal: AbortSignal,
) {
  const local = readCompanionFocus(progress.bookId);
  if (!local) return false;
  const target = resolveStartupCompanionChapter({
    local,
    serverChapterId: progress.currentChapterId,
    serverUpdatedAt: progress.updatedAt,
    viewportChapterId: null,
    hasUnsentDraft: false,
  });
  if (target === local.chapterId) return false;
  const states =
    progress.chapterStates[local.chapterId]?.checkpointStates ?? {};
  if (!Object.values(states).includes('answering')) return false;
  try {
    const { checkpoints } = await checkpointClient.listChapterCheckpoints(
      progress.bookId,
      local.chapterId,
      signal,
    );
    return checkpoints.some(isUnsentCheckpointDraft);
  } catch {
    // Preserve the local focus if the draft cannot be verified.
    return true;
  }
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
        hasUnsentDraft: boolean;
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
      .then(async ({ progress }) => {
        const hasUnsentDraft = await hasStartupDraft(
          progress,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setResult({
          progress,
          hasUnsentDraft,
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
    hasUnsentDraft: restored?.hasUnsentDraft ?? false,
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

type PreReadingAction = Pick<
  SubmitPreReadingRequest,
  'action' | 'answers' | 'stance' | 'chapterGoal' | 'useBookGoal'
>;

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

export function useCompanionLearning({
  bookId,
  progress,
  chapters,
  chapter,
  sync,
  enabled,
  inspecting,
}: Pick<SessionOptions, 'bookId' | 'progress' | 'chapters' | 'inspecting'> & {
  chapter: BookChapterSummary | null;
  sync: ReturnType<typeof useProgressSync>;
  enabled: boolean;
}) {
  const chapterId = chapter?.id ?? null;
  const [guard] = useState(createGenerationGuard);
  const [allowPaste, setAllowPaste] = useState(false);
  const [loaded, setLoaded] = useState<PreReadingStateResponse | null>(null);
  const [drafts, setDrafts] = useState<
    Record<string, { goal?: string; guesses?: Record<string, string> }>
  >({});
  const [session, setSession] = useState<LearningSessionRecord | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const state =
    enabled && loaded?.bookId === bookId && loaded.chapterId === chapterId
      ? loaded
      : null;
  const current = useRef<{
    valid: () => boolean;
    signal: AbortSignal;
    locked: boolean;
  } | null>(null);
  const previousRequest = useRef<{
    fingerprint: string;
    body: SubmitPreReadingRequest;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void authClient
      .getCognitiveSettings(controller.signal)
      .then((settings) => {
        if (!controller.signal.aborted)
          setAllowPaste(settings.allowAnswerPaste);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAllowPaste(false);
      });
    return () => controller.abort();
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const token = guard.begin(bookId, chapterId);
    const valid = () => guard.isCurrent(token);
    const { signal } = controller;
    current.current = { valid, signal, locked: false };
    async function load() {
      try {
        const [{ session: active }, data] = await Promise.all([
          client.getActive(bookId, signal),
          chapterId ? client.getPreReading(bookId, chapterId, signal) : null,
        ]);
        if (!valid()) return;
        setSession(active);
        setLoaded(data);
        setError('');
      } catch {
        if (valid()) {
          setLoaded(null);
          setError('未能载入本章学习记录');
        }
      } finally {
        if (valid()) setBusy(false);
      }
    }
    void load();
    return () => {
      guard.invalidate();
      controller.abort();
      current.current = null;
    };
  }, [bookId, chapterId, enabled, guard, retry]);

  async function run(
    action: (signal: AbortSignal, valid: () => boolean) => Promise<void>,
  ) {
    const scope = current.current;
    if (!scope || scope.locked || !state) return;
    scope.locked = true;
    setBusy(true);
    setError('');
    try {
      await action(scope.signal, scope.valid);
    } catch {
      if (scope.valid()) setError('未能保存，请重试');
    } finally {
      scope.locked = false;
      if (scope.valid()) setBusy(false);
    }
  }
  async function ensureSession(signal: AbortSignal) {
    const input = { stage: 'pre_reading', chapterId };
    if (session?.chapterId === chapterId && session?.stage === input.stage)
      return session;
    const result = session
      ? await client.update(session.id, input, signal)
      : await client.start(bookId, input, signal);
    if (!signal.aborted) setSession(result.session);
    return result.session;
  }
  function start() {
    setDismissed(true);
    return run(async (signal) => {
      await ensureSession(signal);
      if (inspecting) return;
      await client.updateProgress(
        bookId,
        { lastStage: 'pre_reading', currentChapterId: chapterId },
        signal,
      );
    });
  }
  function close() {
    return run(async (signal, valid) => {
      if (!session) return;
      await client.update(session.id, { close: true }, signal);
      if (valid()) {
        setSession(null);
        setDismissed(true);
      }
    });
  }
  function submit(input: PreReadingAction) {
    return run(async (signal, valid) => {
      if (!chapterId) return;
      const goalOnly = input.action === 'submit' && !input.answers?.length;
      const active = goalOnly
        ? session?.chapterId === chapterId
          ? session
          : null
        : session?.chapterId === chapterId && session.stage === 'reading'
          ? session
          : await ensureSession(signal);
      if (!valid()) return;
      const fingerprint = JSON.stringify([
        bookId,
        chapterId,
        active?.id,
        input,
      ]);
      if (previousRequest.current?.fingerprint !== fingerprint) {
        const requestId = Array.from(
          crypto.getRandomValues(new Uint32Array(4)),
        ).join('-');
        previousRequest.current = {
          fingerprint,
          body: {
            ...input,
            requestId,
            sessionId: active?.id,
            tzOffset: -new Date().getTimezoneOffset(),
          },
        };
      }
      const data = await client.submit(
        bookId,
        chapterId,
        previousRequest.current.body,
        signal,
      );
      if (valid()) {
        previousRequest.current = null;
        setLoaded(data);
        if (goalOnly || !active) return;
        const submittedIds = new Set(
          (input.answers ?? []).map((answer) => answer.questionId),
        );
        const goalSubmitted =
          input.chapterGoal !== undefined || input.useBookGoal === true;
        setDrafts((previous) => {
          const existing = previous[chapterId];
          if (!existing) return previous;
          if (input.action === 'skip') return { ...previous, [chapterId]: {} };
          if (input.action === 'stance')
            return {
              ...previous,
              [chapterId]: {
                ...(!goalSubmitted && existing.goal !== undefined
                  ? { goal: existing.goal }
                  : {}),
              },
            };
          const nextGuesses = Object.fromEntries(
            Object.entries(existing.guesses ?? {}).filter(
              ([id]) => !submittedIds.has(id),
            ),
          );
          return {
            ...previous,
            [chapterId]: {
              guesses: nextGuesses,
              ...(!goalSubmitted && existing.goal !== undefined
                ? { goal: existing.goal }
                : {}),
            },
          };
        });
        setSession({ ...active, stage: 'reading' });
        setDismissed(true);
      }
    });
  }
  const resume =
    enabled && progress && !dismissed
      ? resumeBanner(progress, chapters, session)
      : '';
  return {
    chapter,
    state,
    draft: chapterId ? drafts[chapterId] : undefined,
    editDraft: (patch: { goal?: string; guesses?: Record<string, string> }) => {
      if (chapterId)
        setDrafts((previous) => {
          const existing = previous[chapterId];
          return {
            ...previous,
            [chapterId]: {
              ...existing,
              ...patch,
              ...(patch.guesses !== undefined
                ? { guesses: { ...existing?.guesses, ...patch.guesses } }
                : {}),
            },
          };
        });
    },
    allowPaste,
    busy,
    start,
    submit,
    saveGoal: (chapterGoal: string | null) =>
      submit({
        action: 'submit',
        chapterGoal,
        useBookGoal: chapterGoal === null,
      }),
    close,
    session,
    resume,
    dismiss: () => setDismissed(true),
    error: enabled ? error : '',
    retry: () => setRetry((value) => value + 1),
    sync,
  };
}
