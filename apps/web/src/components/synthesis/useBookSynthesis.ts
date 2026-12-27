import { useCallback, useEffect, useState } from 'react';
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
      try {
        const data = await listBookSyntheses(bookId, signal);
        if (signal?.aborted) return;
        setScopes(data.scopes);
        setSyntheses(data.syntheses);
        setError(null);
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorText(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [bookId, isOffline, readingMode],
  );

  useEffect(() => {
    if (readingMode !== 'cognitive' || isOffline) {
      return;
    }
    const controller = new AbortController();
    listBookSyntheses(bookId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setScopes(data.scopes);
        setSyntheses(data.syntheses);
        setError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorText(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [bookId, isOffline, readingMode]);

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
    setBusy(true);
    setError(null);
    try {
      const res = await createBookSynthesis(bookId, {
        scopeKind: scope.scopeKind,
        partChapterId: scope.partChapterId,
        requestId: `synth-init-${crypto.randomUUID()}`,
      });
      setSyntheses((prev) => [res.synthesis, ...prev]);
      hydrateFromRecord(res.synthesis);
      void refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const submitGrade = async () => {
    if (!activeSynthesis) return;
    setBusy(true);
    setError(null);
    setStreamingFeedback('');
    setStreamingThought('');
    setStatusMessage('正在生成跨章深度点评…');
    try {
      await gradeBookSynthesisStream(
        bookId,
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
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      setStatusMessage(null);
    }
  };

  const complete = async () => {
    if (!activeSynthesis) return;
    setBusy(true);
    setError(null);
    try {
      const res = await completeBookSynthesis(bookId, activeSynthesis.id, {
        title: noteTitle,
        body: noteBody,
      });
      setSyntheses((prev) =>
        prev.map((item) =>
          item.id === res.synthesis.id ? res.synthesis : item,
        ),
      );
      hydrateFromRecord(res.synthesis);
      void refresh();
      onCompleted?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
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
