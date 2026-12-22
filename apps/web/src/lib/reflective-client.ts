import {
  buildInferSubGenreRoute,
  buildEntryCardRoute,
  buildDismissEntryCardRoute,
  type InferSubGenreResponse,
  type EntryCardResponse,
  type ReflectiveSubGenre,
} from '@qiandu/shared';
import {
  createLibraryClient,
  type LibraryClientOptions,
} from './library-client.ts';

export function createReflectiveClient(options?: LibraryClientOptions) {
  const { requestJson } = createLibraryClient(options);
  return {
    inferSubGenre: (bookId: string, signal?: AbortSignal) =>
      requestJson<InferSubGenreResponse>(buildInferSubGenreRoute(bookId), {
        method: 'POST',
        signal,
      }),
    getEntryCard: (bookId: string, signal?: AbortSignal) =>
      requestJson<EntryCardResponse>(buildEntryCardRoute(bookId), { signal }),
    dismissEntryCard: (
      bookId: string,
      subGenre: ReflectiveSubGenre,
      signal?: AbortSignal,
    ) =>
      requestJson<EntryCardResponse>(buildDismissEntryCardRoute(bookId), {
        method: 'POST',
        body: { subGenre },
        signal,
      }),
  };
}
export const reflectiveClient = createReflectiveClient();
