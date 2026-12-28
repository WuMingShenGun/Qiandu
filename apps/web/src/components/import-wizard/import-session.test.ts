import { describe, expect, it } from 'vitest';
import type {
  BookDetailResponse,
  BookSummary,
  ParseJobSummary,
} from '@qiandu/shared';
import {
  ACTIVE_IMPORT_STORAGE_KEY,
  clearActiveImportSession,
  fetchReattachableImport,
  findActiveParsingBookId,
  loadActiveImportSession,
  resolveReattachedImportState,
  saveActiveImportSession,
  type StorageLike,
} from './import-session.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeBook(overrides: Partial<BookSummary> = {}): BookSummary {
  return {
    id: 'book_1',
    fileHash: 'abc123',
    title: '沉思录',
    originalFilename: 'meditations.pdf',
    fileSizeBytes: 2048,
    originalPdfPath: 'books/book_1/original.pdf',
    fileFormat: 'pdf',
    preferredRenderMode: 'auto',
    readingMode: 'reflective',
    prepStrategy: 'progressive',
    cognitiveArchetype: 'general',
    archetypeConfirmed: false,
    subGenre: 'undecided',
    allowOutboundContent: true,
    readingGoal: null,
    pageCount: 10,
    pageOffset: null,
    cropMargins: null,
    importStatus: 'parsing',
    deletedAt: null,
    purgeAfter: null,
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<ParseJobSummary> = {}): ParseJobSummary {
  return {
    id: 'job_1',
    jobType: 'pdf_parse',
    bookId: 'book_1',
    status: 'running',
    stage: 'parse',
    progressPercent: 45,
    processedPages: 4,
    totalPages: 10,
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:01.000Z',
    startedAt: '2026-12-14T10:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

describe('import wizard session persistence and SSE re-attach resolution', () => {
  it('saves, loads, and clears active import session safely and ignores corrupt storage data', () => {
    const storage = createMemoryStorage();
    expect(loadActiveImportSession(storage)).toBeNull();

    saveActiveImportSession(
      {
        bookId: 'book_1',
        jobId: 'job_1',
        step: 'parse_progress',
        readingMode: 'reflective',
      },
      storage,
    );

    expect(loadActiveImportSession(storage)).toEqual({
      bookId: 'book_1',
      jobId: 'job_1',
      step: 'parse_progress',
      readingMode: 'reflective',
    });

    clearActiveImportSession(storage);
    expect(loadActiveImportSession(storage)).toBeNull();

    storage.setItem(ACTIVE_IMPORT_STORAGE_KEY, '{invalid-json');
    expect(loadActiveImportSession(storage)).toBeNull();
  });

  it('re-attaches to parse_progress + SSE when the job is still active or failed/canceled, and advances cleanly if completed while away', () => {
    const runningDetail: BookDetailResponse = {
      book: makeBook({ importStatus: 'parsing', readingMode: 'reflective' }),
      chapters: [],
      latestJob: makeJob({ status: 'running' }),
      chapterMaintenance: {
        hasActiveJob: true,
        hasExistingPrep: false,
        hasRealLearningHistory: false,
        chapters: [],
      },
    };
    expect(
      resolveReattachedImportState(runningDetail, 'parse_progress'),
    ).toEqual({
      step: 'parse_progress',
      shouldSubscribeSse: true,
    });

    const failedDetail: BookDetailResponse = {
      book: makeBook({
        importStatus: 'parse_failed',
        readingMode: 'cognitive',
      }),
      chapters: [],
      latestJob: makeJob({ status: 'failed', errorMessage: 'boom' }),
      chapterMaintenance: {
        hasActiveJob: false,
        hasExistingPrep: false,
        hasRealLearningHistory: false,
        chapters: [],
      },
    };
    expect(
      resolveReattachedImportState(failedDetail, 'parse_progress'),
    ).toEqual({
      step: 'parse_progress',
      shouldSubscribeSse: false,
    });

    const succeededReflective: BookDetailResponse = {
      book: makeBook({ importStatus: 'readable', readingMode: 'reflective' }),
      chapters: [],
      latestJob: makeJob({ status: 'succeeded', progressPercent: 100 }),
      chapterMaintenance: {
        hasActiveJob: false,
        hasExistingPrep: false,
        hasRealLearningHistory: false,
        chapters: [],
      },
    };
    expect(
      resolveReattachedImportState(succeededReflective, 'parse_progress'),
    ).toEqual({
      step: 'sub_genre',
      shouldSubscribeSse: false,
    });
    expect(
      resolveReattachedImportState(succeededReflective, 'reading_goal'),
    ).toEqual({
      step: 'reading_goal',
      shouldSubscribeSse: false,
    });

    const succeededCognitive: BookDetailResponse = {
      book: makeBook({ importStatus: 'readable', readingMode: 'cognitive' }),
      chapters: [],
      latestJob: makeJob({ status: 'succeeded', progressPercent: 100 }),
      chapterMaintenance: {
        hasActiveJob: false,
        hasExistingPrep: false,
        hasRealLearningHistory: false,
        chapters: [],
      },
    };
    expect(
      resolveReattachedImportState(succeededCognitive, 'parse_progress'),
    ).toEqual({
      step: 'reading_goal',
      shouldSubscribeSse: false,
    });
  });

  it('discovers an in-progress parsing book from listBooks when sessionStorage is empty', () => {
    expect(
      findActiveParsingBookId([
        makeBook({ id: 'book_done', importStatus: 'readable' }),
        makeBook({ id: 'book_active', importStatus: 'parsing' }),
      ]),
    ).toBe('book_active');

    expect(
      findActiveParsingBookId([
        makeBook({ id: 'book_done', importStatus: 'readable' }),
      ]),
    ).toBeNull();
  });

  it('re-attaches via persisted sessionStorage bookId/jobId OR discovers an active job on mount', async () => {
    const storage = createMemoryStorage();
    saveActiveImportSession(
      {
        bookId: 'book_1',
        jobId: 'job_1',
        step: 'parse_progress',
        readingMode: 'reflective',
      },
      storage,
    );

    const runningBook = makeBook({ id: 'book_1', importStatus: 'parsing' });
    const runningJob = makeJob({ id: 'job_1', status: 'running' });

    const client = {
      listBooks: async () => ({ books: [runningBook] }),
      getBookDetail: async () => ({
        book: runningBook,
        chapters: [],
        latestJob: runningJob,
        chapterMaintenance: {
          hasActiveJob: true,
          hasExistingPrep: false,
          hasRealLearningHistory: false,
          chapters: [],
        },
      }),
      getJob: async () => ({ job: runningJob, completedCheckpoints: 2 }),
    };

    const reattached = await fetchReattachableImport(
      client,
      new AbortController().signal,
      storage,
    );
    expect(reattached?.step).toBe('parse_progress');
    expect(reattached?.shouldSubscribeSse).toBe(true);
    expect(reattached?.job?.id).toBe('job_1');

    // Also works when sessionStorage is empty by discovering the active parsing book from listBooks.
    const emptyStorage = createMemoryStorage();
    const discovered = await fetchReattachableImport(
      client,
      new AbortController().signal,
      emptyStorage,
    );
    expect(discovered?.detail.book.id).toBe('book_1');
    expect(discovered?.shouldSubscribeSse).toBe(true);
  });
});
