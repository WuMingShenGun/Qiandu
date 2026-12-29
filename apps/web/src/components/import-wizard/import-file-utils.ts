import type {
  BookSummary,
  OcrEngineKind,
  ParseJobSummary,
  PrepStrategy,
  ReadingMode,
} from '@qiandu/shared';
import {
  libraryClient,
  validateClientBookFile,
} from '../../lib/library-client.ts';
import type { ResumableImportStep } from './import-session.ts';

export function resolveSelectedBookFile(
  file: File | null,
):
  | { readonly ok: true; readonly file: File; readonly title: string }
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly file: null; readonly title: '' } {
  if (!file) {
    return { ok: true, file: null, title: '' };
  }
  const error = validateClientBookFile(file);
  if (error !== null) {
    return { ok: false, error };
  }
  const title = file.name.replace(/\.(?:pdf|epub)$/i, '').trim() || file.name;
  return { ok: true, file, title };
}

export function uploadWizardBookFile(params: {
  readonly file: File;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly prepStrategy: PrepStrategy;
  readonly allowOutboundContent: boolean;
  readonly signal: AbortSignal;
}) {
  return libraryClient.uploadPdf({
    signal: params.signal,
    file: params.file,
    filename: params.file.name,
    title: params.title.trim() || undefined,
    readingMode: params.readingMode,
    ...(params.readingMode === 'cognitive'
      ? { prepStrategy: params.prepStrategy }
      : {}),
    allowOutboundContent: params.allowOutboundContent,
  });
}

export async function runWizardJobAction(params: {
  readonly action: 'cancel' | 'retry';
  readonly overrideOcrEngine?: OcrEngineKind;
  readonly job: ParseJobSummary | null;
  readonly book: BookSummary | null;
  readonly readingMode: ReadingMode;
  readonly beginMutation: () => AbortSignal;
  readonly setBusy: (busy: boolean) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setJob: (job: ParseJobSummary) => void;
  readonly stopSse: () => void;
  readonly persistProgress: (
    book: BookSummary,
    jobId: string | null,
    step: ResumableImportStep,
  ) => void;
  readonly subscribeToParseJob: (
    jobId: string,
    book: BookSummary,
    mode: ReadingMode,
  ) => void;
}): Promise<void> {
  if (!params.job || (params.action === 'retry' && !params.book)) return;
  params.setBusy(true);
  params.setErrorMessage(null);
  const signal = params.beginMutation();
  try {
    const res =
      params.action === 'cancel'
        ? await libraryClient.cancelJob(params.job.id, signal)
        : await libraryClient.retryJob(
            params.job.id,
            signal,
            params.overrideOcrEngine
              ? { overrideOcrEngine: params.overrideOcrEngine }
              : undefined,
          );
    if (signal.aborted) return;
    params.setJob(res.job);
    if (params.action === 'cancel') {
      params.stopSse();
    } else if (params.book) {
      params.persistProgress(params.book, res.job.id, 'parse_progress');
      params.subscribeToParseJob(res.job.id, params.book, params.readingMode);
    }
  } catch (error) {
    if (!signal.aborted) {
      const fallback =
        params.action === 'cancel'
          ? '取消解析任务失败。'
          : '断点续传重试失败。';
      params.setErrorMessage(error instanceof Error ? error.message : fallback);
    }
  } finally {
    if (!signal.aborted) params.setBusy(false);
  }
}
