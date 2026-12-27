import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BookSynthesisRecord,
  ReadingMode,
  SynthesisScopeSummary,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import {
  completeBookSynthesis,
  createBookSynthesis,
  gradeBookSynthesisStream,
  listBookSyntheses,
} from '../../lib/synthesis-client.ts';
import type { SynthesisStep } from './SynthesisStepContent.tsx';

function errorText(err: unknown): string {
  if (err instanceof ApiClientError) {
    return formatApiErrorMessage({
      code: err.code,
      reason: err.reason,
      status: err.status,
      rawMessage: err.message,
    }).userMessage;
  }
  return formatApiErrorMessage({
    rawMessage: err instanceof Error ? err.message : null,
    fallback: '操作失败，请稍后重试',
  }).userMessage;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function useBookSynthesis(options: {
  readonly bookId: string;
  readonly readingMode: ReadingMode;
  readonly isOffline: boolean;
  readonly onCompleted?: () => void;
}) {
  const { bookId, readingMode, isOffline, onCompleted } = options;
  const [scopes, setScopes] = useState<readonly SynthesisScopeSummary[]>([]);
  const [syntheses, setSyntheses] = useState<readonly BookSynthesisRecord[]>(
    [],
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [step, setStep] = useState<SynthesisStep>('bridge');
  const [loading, setLoading] = useState(
    () => readingMode === 'cognitive' && !isOffline,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bridgeAttempt, setBridgeAttempt] = useState('');
  const [tensionAnswers, setTensionAnswers] = useState<Record<string, string>>(
    {},
  );
  const [revealBlindBoxes, setRevealBlindBoxes] = useState(false);
  const [streamingFeedback, setStreamingFeedback] = useState('');
  const [streamingThought, setStreamingThought] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');

  const mountedRef = useRef(true);
  const bookIdRef = useRef(bookId);
  const controllersRef = useRef<Set<AbortController>>(new Set());

  const isStale = useCallback(
    (requestedBookId: string, signal?: AbortSignal) =>
      !mountedRef.current ||
      bookIdRef.current !== requestedBookId ||
      Boolean(signal?.aborted),
    [],
  );

  const trackController = useCallback((controller: AbortController) => {
    controllersRef.current.add(controller);
    return () => {
      controllersRef.current.delete(controller);
    };
  }, []);

  const hydrateFromRecord = useCallback((record: BookSynthesisRecord) => {
    setActiveId(record.id);
    setBridgeAttempt(record.bridgeAttemptText ?? '');
    setTensionAnswers(
      Object.fromEntries(
        record.tensionQuestions.map((q) => [q.questionKey, q.answerText ?? '']),
      ),
    );
    setNoteTitle(record.distilledTakeawayTitle ?? record.title);
    setNoteBody(record.distilledTakeawayBody ?? record.bridgeFeedbackMd ?? '');
    setStreamingFeedback('');
    setStreamingThought('');
    setStatusMessage(null);
    setRevealBlindBoxes(Boolean(record.bridgeFeedbackMd));
    setStep(
      record.status === 'completed'
        ? 'complete'
        : record.bridgeFeedbackMd
          ? 'tension'
          : 'bridge',
    );
  }, []);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (readingMode !== 'cognitive' || isOffline) return;
      const requestedBookId = bookId;
      const ownController = signal ? null : new AbortController();
      const effectiveSignal = signal ?? ownController!.signal;
      const untrack = ownController ? trackController(ownController) : null;
      try {
        const data = await listBookSyntheses(requestedBookId, effectiveSignal);
        if (isStale(requestedBookId, effectiveSignal)) return;
        setScopes(data.scopes);
        setSyntheses(data.syntheses);
        setError(null);
      } catch (err) {
        if (isStale(requestedBookId, effectiveSignal) || isAbortError(err)) {
          return;
        }
        setError(errorText(err));
      } finally {
        untrack?.();
        if (!isStale(requestedBookId, effectiveSignal)) setLoading(false);
      }
    },
    [bookId, isOffline, isStale, readingMode, trackController],
  );

  useEffect(() => {
    mountedRef.current = true;
    bookIdRef.current = bookId;
    const controllers = controllersRef.current;
    if (readingMode !== 'cognitive' || isOffline) {
      return () => {
        mountedRef.current = false;
        for (const active of controllers) active.abort();
        controllers.clear();
      };
    }
    const requestedBookId = bookId;
    const controller = new AbortController();
    listBookSyntheses(requestedBookId, controller.signal)
      .then((data) => {
        if (isStale(requestedBookId, controller.signal)) return;
        setScopes(data.scopes);
        setSyntheses(data.syntheses);
        setError(null);
      })
      .catch((err: unknown) => {
        if (isStale(requestedBookId, controller.signal) || isAbortError(err)) {
          return;
        }
        setError(errorText(err));
      })
      .finally(() => {
        if (!isStale(requestedBookId, controller.signal)) setLoading(false);
      });
    return () => {
      mountedRef.current = false;
      controller.abort();
      for (const active of controllers) active.abort();
      controllers.clear();
    };
  }, [bookId, isOffline, isStale, readingMode]);

  const activeSynthesis =
    syntheses.find((item) => item.id === activeId) ?? null;

  const openScope = async (scope: SynthesisScopeSummary) => {
    const existingId = scope.activeSynthesisId ?? scope.completedSynthesisId;
    if (existingId) {
      const existing = syntheses.find((item) => item.id === existingId);
      if (existing) {
        hydrateFromRecord(existing);
        return;
      }
    }
    const requestedBookId = bookId;
    const controller = new AbortController();
    const untrack = trackController(controller);
    setBusy(true);
    setError(null);
    try {
      const res = await createBookSynthesis(
        requestedBookId,
        {
          scopeKind: scope.scopeKind,
          partChapterId: scope.partChapterId,
          requestId: `synth-init-${crypto.randomUUID()}`,
        },
        controller.signal,
      );
      if (isStale(requestedBookId, controller.signal)) return;
      setSyntheses((prev) => [res.synthesis, ...prev]);
      hydrateFromRecord(res.synthesis);
      void refresh();
    } catch (err) {
      if (isStale(requestedBookId, controller.signal) || isAbortError(err)) {
        return;
      }
      setError(errorText(err));
    } finally {
      untrack();
      if (!isStale(requestedBookId)) setBusy(false);
    }
  };

  const submitGrade = async () => {
    if (!activeSynthesis) return;
    const requestedBookId = bookId;
    const controller = new AbortController();
    const untrack = trackController(controller);
    setBusy(true);
    setError(null);
    setStreamingFeedback('');
    setStreamingThought('');
    setStatusMessage('正在生成跨章深度点评…');
    try {
      await gradeBookSynthesisStream(
        requestedBookId,
        activeSynthesis.id,
        {
          requestId: `synth-grade-${crypto.randomUUID()}`,
          bridgeAttemptText: bridgeAttempt,
          tensionAnswers: activeSynthesis.tensionQuestions.map((q) => ({
            questionKey: q.questionKey,
            answerText: tensionAnswers[q.questionKey] ?? '',
          })),
        },
        (event) => {
          if (isStale(requestedBookId, controller.signal)) return;
          if (event.type === 'text_delta') {
            setStreamingFeedback((prev) => prev + event.text);
          } else if (event.type === 'thought_delta') {
            setStreamingThought((prev) => prev + event.text);
          } else if (event.type === 'status') {
            setStatusMessage(event.message);
          } else if (event.type === 'done') {
            setSyntheses((prev) =>
              prev.map((item) =>
                item.id === event.synthesis.id ? event.synthesis : item,
              ),
            );
            hydrateFromRecord(event.synthesis);
          } else if (event.type === 'canceled') {
            setStatusMessage(null);
          } else if (event.type === 'error') {
            setError(
              formatApiErrorMessage({
                code: event.error.error.code,
                reason: event.error.error.reason,
                rawMessage: event.error.error.message,
              }).userMessage,
            );
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (isStale(requestedBookId, controller.signal) || isAbortError(err)) {
        return;
      }
      setError(errorText(err));
    } finally {
      untrack();
      if (!isStale(requestedBookId)) {
        setBusy(false);
        setStatusMessage(null);
      }
    }
  };

  const complete = async () => {
    if (!activeSynthesis) return;
    const requestedBookId = bookId;
    const controller = new AbortController();
    const untrack = trackController(controller);
    setBusy(true);
    setError(null);
    try {
      const res = await completeBookSynthesis(
        requestedBookId,
        activeSynthesis.id,
        {
          title: noteTitle,
          body: noteBody,
        },
        controller.signal,
      );
      if (isStale(requestedBookId, controller.signal)) return;
      setSyntheses((prev) =>
        prev.map((item) =>
          item.id === res.synthesis.id ? res.synthesis : item,
        ),
      );
      hydrateFromRecord(res.synthesis);
      void refresh();
      onCompleted?.();
    } catch (err) {
      if (isStale(requestedBookId, controller.signal) || isAbortError(err)) {
        return;
      }
      setError(errorText(err));
    } finally {
      untrack();
      if (!isStale(requestedBookId)) setBusy(false);
    }
  };

  return {
    scopes,
    activeSynthesis,
    step,
    loading: readingMode === 'cognitive' && !isOffline ? loading : false,
    busy,
    error,
    isOffline,
    bridgeAttempt,
    tensionAnswers,
    revealBlindBoxes,
    streamingFeedback,
    streamingThought,
    statusMessage,
    noteTitle,
    noteBody,
    openScope: (scope: SynthesisScopeSummary) => void openScope(scope),
    closeActive: () => setActiveId(null),
    goStep: setStep,
    changeBridgeAttempt: setBridgeAttempt,
    changeTensionAnswer: (key: string, value: string) =>
      setTensionAnswers((prev) => ({ ...prev, [key]: value })),
    toggleReveal: () => setRevealBlindBoxes((prev) => !prev),
    submitGrade: () => void submitGrade(),
    changeNoteTitle: setNoteTitle,
    changeNoteBody: setNoteBody,
    complete: () => void complete(),
  };
}
