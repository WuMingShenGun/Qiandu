import {
  buildBookLearningRecordsRoute,
  buildBookPrepRerunRoute,
  buildBookPrepRoute,
  buildBookStructureRoute,
  buildBookQaLanguageRoute,
  buildChapterPrepRerunRoute,
  buildChapterPrepEnabledRoute,
  buildChapterSectionKindRoute,
  type BookLearningRecordsResponse,
  type BookPrepResponse,
  type BookQaLanguage,
  type BookQaLanguageResponse,
  type ChapterPrepEnabledResponse,
  type ChapterSectionKindResponse,
  type PrepRerunStrategy,
  type SectionKind,
  type TriggerBookPrepResponse,
} from '@qiandu/shared';
import {
  createLibraryClient,
  type LibraryClientOptions,
} from './library-client.ts';

export function createPrepClient(options?: LibraryClientOptions) {
  const { requestJson, streamJobEvents, cancelJob, retryJob } =
    createLibraryClient(options);
  function rerun(
    url: string,
    strategy: PrepRerunStrategy,
    signal?: AbortSignal,
  ) {
    return requestJson<TriggerBookPrepResponse>(url, {
      method: 'POST',
      body: { strategy },
      signal,
    });
  }
  return {
    startBookStructure: (bookId: string, signal?: AbortSignal) =>
      requestJson<TriggerBookPrepResponse>(buildBookStructureRoute(bookId), {
        method: 'POST',
        signal,
      }),
    getBookPrep: (bookId: string, signal?: AbortSignal) =>
      requestJson<BookPrepResponse>(buildBookPrepRoute(bookId), { signal }),
    startBookPrep: (bookId: string, signal?: AbortSignal) =>
      requestJson<TriggerBookPrepResponse>(buildBookPrepRoute(bookId), {
        method: 'POST',
        signal,
      }),
    rerunBookPrep: (
      bookId: string,
      strategy: PrepRerunStrategy,
      signal?: AbortSignal,
    ) => rerun(buildBookPrepRerunRoute(bookId), strategy, signal),
    rerunChapterPrep: (
      bookId: string,
      chapterId: string,
      strategy: PrepRerunStrategy,
      signal?: AbortSignal,
    ) => rerun(buildChapterPrepRerunRoute(bookId, chapterId), strategy, signal),
    updateBookQaLanguage: (
      bookId: string,
      qaLanguage: BookQaLanguage,
      signal?: AbortSignal,
    ) =>
      requestJson<BookQaLanguageResponse>(buildBookQaLanguageRoute(bookId), {
        method: 'PATCH',
        body: { qaLanguage },
        signal,
      }),
    updateChapterSectionKind: (
      bookId: string,
      chapterId: string,
      sectionKind: SectionKind,
      signal?: AbortSignal,
    ) =>
      requestJson<ChapterSectionKindResponse>(
        buildChapterSectionKindRoute(bookId, chapterId),
        {
          method: 'PATCH',
          body: { sectionKind },
          signal,
        },
      ),
    updateChapterPrepEnabled: (
      bookId: string,
      chapterId: string,
      prepEnabled: boolean,
      signal?: AbortSignal,
    ) =>
      requestJson<ChapterPrepEnabledResponse>(
        buildChapterPrepEnabledRoute(bookId, chapterId),
        {
          method: 'PATCH',
          body: { prepEnabled },
          signal,
        },
      ),
    getBookLearningRecords: (bookId: string, signal?: AbortSignal) =>
      requestJson<BookLearningRecordsResponse>(
        buildBookLearningRecordsRoute(bookId),
        { signal },
      ),
    streamJobEvents,
    cancelJob,
    retryJob,
  };
}

export const prepClient = createPrepClient();
