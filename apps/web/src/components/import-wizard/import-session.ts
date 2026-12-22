import {
  isTerminalJobStatus,
  READING_MODES,
  type BookDetailResponse,
  type BookSummary,
  type ParseJobSummary,
  type ReadingMode,
} from '@qiandu/shared';
import type {
  ImportWizardStep,
  LibraryClient,
} from '../../lib/library-client.ts';

export const ACTIVE_IMPORT_STORAGE_KEY = 'qiandu:active-import-session';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ResumableImportStep =
  'parse_progress' | 'sub_genre' | 'reading_goal';

interface ActiveImportSession {
  readonly bookId: string;
  readonly jobId: string | null;
  readonly step: ResumableImportStep;
  readonly readingMode: ReadingMode;
}

const RESUMABLE_STEPS: readonly ResumableImportStep[] = [
  'parse_progress',
  'sub_genre',
  'reading_goal',
];

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function saveActiveImportSession(
  session: ActiveImportSession,
  storage: StorageLike | null = resolveDefaultStorage(),
): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(ACTIVE_IMPORT_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore quota or privacy-mode storage errors.
  }
}

export function loadActiveImportSession(
  storage: StorageLike | null = resolveDefaultStorage(),
): ActiveImportSession | null {
  if (!storage) {
    return null;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(ACTIVE_IMPORT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>>;
    if (
      typeof parsed.bookId !== 'string' ||
      parsed.bookId.trim().length === 0
    ) {
      return null;
    }
    const jobId =
      parsed.jobId === null
        ? null
        : typeof parsed.jobId === 'string' && parsed.jobId.trim().length > 0
          ? parsed.jobId
          : null;
    const step = RESUMABLE_STEPS.find((s) => s === parsed.step);
    const readingMode = READING_MODES.find((m) => m === parsed.readingMode);
    if (!step || !readingMode) {
      return null;
    }
    return {
      bookId: parsed.bookId,
      jobId,
      step,
      readingMode,
    };
  } catch {
    return null;
  }
}

export function clearActiveImportSession(
  storage: StorageLike | null = resolveDefaultStorage(),
): void {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(ACTIVE_IMPORT_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function resolveReattachedImportState(
  detail: BookDetailResponse,
  persistedStep: ResumableImportStep,
): {
  readonly step: ImportWizardStep;
  readonly shouldSubscribeSse: boolean;
} {
  const latestJob = detail.latestJob;
  if (latestJob !== null && !isTerminalJobStatus(latestJob.status)) {
    return {
      step: 'parse_progress',
      shouldSubscribeSse: true,
    };
  }

  if (
    latestJob !== null &&
    (latestJob.status === 'failed' || latestJob.status === 'canceled') &&
    detail.book.importStatus !== 'readable'
  ) {
    return {
      step: 'parse_progress',
      shouldSubscribeSse: false,
    };
  }

  if (detail.book.readingMode === 'reflective') {
    if (persistedStep === 'reading_goal') {
      return { step: 'reading_goal', shouldSubscribeSse: false };
    }
    return { step: 'sub_genre', shouldSubscribeSse: false };
  }

  return { step: 'reading_goal', shouldSubscribeSse: false };
}

export function findActiveParsingBookId(
  books: readonly BookSummary[],
): string | null {
  const active = books.find(
    (book) =>
      book.deletedAt === null &&
      (book.importStatus === 'parsing' || book.importStatus === 'uploading'),
  );
  return active ? active.id : null;
}

interface ReattachedImportSnapshot {
  readonly detail: BookDetailResponse;
  readonly job: ParseJobSummary | null;
  readonly step: ImportWizardStep;
  readonly shouldSubscribeSse: boolean;
}

export async function fetchReattachableImport(
  client: Pick<LibraryClient, 'listBooks' | 'getBookDetail' | 'getJob'>,
  signal: AbortSignal,
  storage: StorageLike | null = resolveDefaultStorage(),
): Promise<ReattachedImportSnapshot | null> {
  const persisted = loadActiveImportSession(storage);
  let targetBookId = persisted?.bookId ?? null;
  let persistedStep: ResumableImportStep = persisted?.step ?? 'parse_progress';

  if (targetBookId === null) {
    const listed = await client.listBooks({ signal });
    if (signal.aborted) {
      return null;
    }
    targetBookId = findActiveParsingBookId(listed.books);
    persistedStep = 'parse_progress';
  }

  if (targetBookId === null) {
    return null;
  }

  const detail = await client.getBookDetail(targetBookId, signal);
  if (signal.aborted) {
    return null;
  }

  const job =
    detail.latestJob ??
    (persisted?.jobId
      ? ((await client.getJob(persisted.jobId, signal).catch(() => null))
          ?.job ?? null)
      : null);

  if (persisted === null && (job === null || isTerminalJobStatus(job.status))) {
    return null;
  }

  const mergedDetail: BookDetailResponse = { ...detail, latestJob: job };
  const resolved = resolveReattachedImportState(mergedDetail, persistedStep);

  return {
    detail: mergedDetail,
    job,
    step: resolved.step,
    shouldSubscribeSse: resolved.shouldSubscribeSse,
  };
}
