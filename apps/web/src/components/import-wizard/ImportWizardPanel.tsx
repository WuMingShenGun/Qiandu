import { AlertCircle, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BookChapterSummary,
  BookSummary,
  OcrEngineKind,
  ParseJobSummary,
  PrepStrategy,
  ReadingMode,
  SectionKind,
} from '@qiandu/shared';
import {
  getImportWizardSteps,
  libraryClient,
  type ImportWizardStep,
} from '../../lib/library-client.ts';
import {
  resolveSelectedBookFile,
  runWizardJobAction,
  uploadWizardBookFile,
} from './import-file-utils.ts';
import { useSubGenreSuggestion } from './useSubGenreSuggestion.ts';
import { updateWizardChapterSectionKind } from './chapter-section-kind-update.ts';
import { ImportMetadataSteps } from './ImportMetadataSteps.tsx';
import { ImportProgressStep } from './ImportProgressStep.tsx';
import { ImportSetupSteps } from './ImportSetupSteps.tsx';
import { ImportStepperHeader } from './ImportStepperHeader.tsx';
import {
  clearActiveImportSession,
  fetchReattachableImport,
  saveActiveImportSession,
  type ResumableImportStep,
} from './import-session.ts';

interface ImportWizardPanelProps {
  readonly onBookReady?: (book: BookSummary) => void;
  readonly onOpenExistingBook?: (book: BookSummary) => void;
}

export function ImportWizardPanel({
  onBookReady,
  onOpenExistingBook,
}: ImportWizardPanelProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [readingMode, setReadingMode] = useState<ReadingMode>('cognitive');
  const [prepStrategy, setPrepStrategy] = useState<PrepStrategy>('progressive');
  const [allowOutboundContent, setAllowOutboundContent] = useState(true);
  const [step, setStep] = useState<ImportWizardStep>('select_file');

  const [book, setBook] = useState<BookSummary | null>(null);
  const [job, setJob] = useState<ParseJobSummary | null>(null);
  const [chapters, setChapters] = useState<readonly BookChapterSummary[]>([]);
  const [dedupNotice, setDedupNotice] = useState<string | null>(null);

  const suggestion = useSubGenreSuggestion(book, step === 'sub_genre');
  const [readingGoal, setReadingGoal] = useState('');

  const [reattaching, setReattaching] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);

  const sseAbortRef = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const beginMutation = () => {
    mutation.current?.abort();
    mutation.current = new AbortController();
    return mutation.current.signal;
  };

  const steps = useMemo(() => getImportWizardSteps(readingMode), [readingMode]);

  const stopSse = useCallback(() => {
    if (sseAbortRef.current !== null) {
      sseAbortRef.current.abort();
      sseAbortRef.current = null;
    }
  }, []);

  const persistProgress = useCallback(
    (
      targetBook: BookSummary,
      targetJobId: string | null,
      targetStep: ResumableImportStep,
    ) => {
      saveActiveImportSession({
        bookId: targetBook.id,
        jobId: targetJobId,
        step: targetStep,
        readingMode: targetBook.readingMode,
      });
    },
    [],
  );

  const subscribeToParseJob = useCallback(
    (jobId: string, targetBook: BookSummary, activeMode: ReadingMode) => {
      stopSse();
      const controller = new AbortController();
      sseAbortRef.current = controller;

      void libraryClient
        .streamJobEvents(jobId, {
          signal: controller.signal,
          onEvent: (payload) => {
            setJob(payload.job);
          },
        })
        .then(
          async (finalJob) => {
            if (controller.signal.aborted) {
              return;
            }
            if (finalJob?.status === 'succeeded') {
              const detail = await libraryClient.getBookDetail(
                targetBook.id,
                controller.signal,
              );
              if (controller.signal.aborted) return;
              setBook(detail.book);
              setChapters(detail.chapters);
              const next: ResumableImportStep =
                activeMode === 'reflective' ? 'sub_genre' : 'reading_goal';
              setStep(next);
              persistProgress(detail.book, finalJob.id, next);
            }
          },
          (error: unknown) => {
            if (controller.signal.aborted) {
              return;
            }
            setErrorMessage(
              error instanceof Error ? error.message : '解析进度订阅中断。',
            );
          },
        );
    },
    [persistProgress, stopSse],
  );

  // Re-attach to any persisted in-progress import session (or active server parse job) on mount.
  useEffect(() => {
    const controller = new AbortController();

    void fetchReattachableImport(libraryClient, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted || snapshot === null) {
          return;
        }
        const { detail, job: latestJob, step: restoredStep } = snapshot;

        setBook(detail.book);
        setTitle(detail.book.title);
        setReadingMode(detail.book.readingMode);
        setAllowOutboundContent(detail.book.allowOutboundContent);
        setChapters(detail.chapters);
        setJob(latestJob);
        setReadingGoal(detail.book.readingGoal ?? '');

        setStep(restoredStep);
        if (
          restoredStep === 'parse_progress' ||
          restoredStep === 'sub_genre' ||
          restoredStep === 'reading_goal'
        ) {
          persistProgress(detail.book, latestJob?.id ?? null, restoredStep);
        }

        if (snapshot.shouldSubscribeSse && latestJob !== null) {
          subscribeToParseJob(
            latestJob.id,
            detail.book,
            detail.book.readingMode,
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          clearActiveImportSession();
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setReattaching(false);
        }
      });

    return () => {
      controller.abort();
      mutation.current?.abort();
      stopSse();
    };
  }, [persistProgress, stopSse, subscribeToParseJob]);

  const handleFileChange = (file: File | null) => {
    setErrorMessage(null);
    setDedupNotice(null);
    const result = resolveSelectedBookFile(file);
    if (!result.ok) {
      setSelectedFile(null);
      setErrorMessage(result.error);
      return;
    }
    setSelectedFile(result.file);
    if (result.file !== null) setTitle(result.title);
  };

  const handleConfirmOutboundAndUpload = async () => {
    if (!selectedFile) {
      setErrorMessage('请先选择有效的 PDF 或 EPUB 文件。');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setDedupNotice(null);

    const signal = beginMutation();
    try {
      const response = await uploadWizardBookFile({
        file: selectedFile,
        title,
        readingMode,
        prepStrategy,
        allowOutboundContent,
        signal,
      });

      if (signal.aborted) return;
      setBook(response.book);
      setJob(response.job);

      if (response.deduplicated) {
        clearActiveImportSession();
        setDedupNotice(response.message);
        return;
      }

      const nextStep: ResumableImportStep =
        response.job !== null
          ? 'parse_progress'
          : readingMode === 'reflective'
            ? 'sub_genre'
            : 'reading_goal';
      setStep(nextStep);
      persistProgress(response.book, response.job?.id ?? null, nextStep);
      if (response.job !== null) {
        subscribeToParseJob(response.job.id, response.book, readingMode);
      }
    } catch (error) {
      if (!signal.aborted)
        setErrorMessage(
          error instanceof Error ? error.message : '上传书籍失败。',
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const jobActionDeps = {
    job,
    book,
    readingMode,
    beginMutation,
    setBusy,
    setErrorMessage,
    setJob,
    stopSse,
    persistProgress,
    subscribeToParseJob,
  };
  const handleCancelParse = () =>
    runWizardJobAction({ action: 'cancel', ...jobActionDeps });
  const handleRetryParse = (overrideOcrEngine?: OcrEngineKind) =>
    runWizardJobAction({
      action: 'retry',
      overrideOcrEngine,
      ...jobActionDeps,
    });

  const handleConfirmSubGenre = async (skip = false) => {
    if (
      !book ||
      (!skip && suggestion.status !== 'resolved' && !suggestion.explicit)
    ) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    const signal = beginMutation();
    suggestion.select(skip ? 'undecided' : suggestion.selected);
    try {
      const updated = await libraryClient.updateBookMetadata(
        book.id,
        { subGenre: skip ? 'undecided' : suggestion.selected },
        signal,
      );
      if (signal.aborted) return;
      setBook(updated);
      setStep('reading_goal');
      persistProgress(updated, job?.id ?? null, 'reading_goal');
    } catch (error) {
      if (!signal.aborted)
        setErrorMessage(
          error instanceof Error ? error.message : '保存子体裁失败。',
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const handleChapterSectionKindChange = (
    chapterId: string,
    sectionKind: SectionKind,
  ) =>
    updateWizardChapterSectionKind({
      bookId: book?.id ?? null,
      chapterId,
      sectionKind,
      beginMutation,
      setChapters,
      setBusy,
      setErrorMessage,
    });

  const handleFinishImport = async () => {
    if (!book) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    const signal = beginMutation();
    try {
      const updated = await libraryClient.updateBookMetadata(
        book.id,
        {
          readingGoal: readingGoal.trim() || null,
        },
        signal,
      );
      if (signal.aborted) return;
      setBook(updated);
      clearActiveImportSession();
      setCompleted(true);
      onBookReady?.(updated);
    } catch (error) {
      if (!signal.aborted)
        setErrorMessage(
          error instanceof Error ? error.message : '保存阅读目标失败。',
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const handleReset = () => {
    suggestion.reset();
    mutation.current?.abort();
    setBusy(false);
    stopSse();
    clearActiveImportSession();
    setSelectedFile(null);
    setTitle('');
    setReadingMode('cognitive');
    setPrepStrategy('progressive');
    setAllowOutboundContent(true);
    setStep('select_file');
    setBook(null);
    setJob(null);
    setChapters([]);
    setDedupNotice(null);
    setReadingGoal('');
    setErrorMessage(null);
    setCompleted(false);
  };

  return (
    <div className="space-y-5 font-sans text-sm">
      <ImportStepperHeader
        steps={steps}
        currentStep={step}
        completed={completed}
      />

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {reattaching ? (
        <div className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs text-[var(--qiandu-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在检查进行中的解析任务…</span>
        </div>
      ) : (
        <>
          <ImportSetupSteps
            step={step}
            selectedFile={selectedFile}
            title={title}
            readingMode={readingMode}
            prepStrategy={prepStrategy}
            allowOutboundContent={allowOutboundContent}
            busy={busy}
            dedupNotice={dedupNotice}
            book={book}
            onFileChange={handleFileChange}
            onTitleChange={setTitle}
            onReadingModeChange={setReadingMode}
            onPrepStrategyChange={setPrepStrategy}
            onAllowOutboundChange={setAllowOutboundContent}
            onStepChange={setStep}
            onConfirmUpload={() => void handleConfirmOutboundAndUpload()}
            onOpenExistingBook={onOpenExistingBook}
            onReset={handleReset}
          />

          {step === 'parse_progress' && (
            <ImportProgressStep
              bookTitle={book?.title ?? title}
              job={job}
              busy={busy}
              onCancel={() => void handleCancelParse()}
              onRetry={(overrideOcrEngine) =>
                void handleRetryParse(overrideOcrEngine)
              }
              onReset={handleReset}
            />
          )}

          <ImportMetadataSteps
            step={step}
            readingMode={readingMode}
            completed={completed}
            book={book}
            chapters={chapters}
            inferredSubGenre={suggestion.inferred}
            inferenceStatus={suggestion.status}
            explicitGenre={suggestion.explicit}
            subGenre={suggestion.selected}
            readingGoal={readingGoal}
            busy={busy}
            onSubGenreChange={suggestion.select}
            onConfirmSubGenre={() => void handleConfirmSubGenre()}
            onSkipSubGenre={() => void handleConfirmSubGenre(true)}
            onReadingGoalChange={setReadingGoal}
            onChapterSectionKindChange={(chapterId, sectionKind) =>
              void handleChapterSectionKindChange(chapterId, sectionKind)
            }
            onFinishImport={() => void handleFinishImport()}
            onOpenBook={onOpenExistingBook}
            onReset={handleReset}
          />
        </>
      )}
    </div>
  );
}
