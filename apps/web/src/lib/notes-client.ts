import {
  NOTE_API_ROUTES,
  type RegionVisualQueryRequest,
  type GatewayStreamEvent,
  buildBookNotesRoute,
  buildNotesRoute,
  buildNoteReanchorRoute,
  buildNoteRoute,
  buildNoteUndoDeleteRoute,
  NOTE_UNDO_WINDOW_MS,
  type ApiErrorBody,
  type BookNotesListResponse,
  type CreateNoteRequest,
  type CreateNotesBatchRequest,
  type CreateNotesResponse,
  type DeleteNoteResponse,
  type NoteRecord,
  type NotesListResponse,
  type NotesQueryParams,
  type ReanchorNoteRequest,
  type UndoDeleteNoteRequest,
  type UndoDeleteNoteResponse,
  type UpdateNoteRequest,
} from '@qiandu/shared';
import { readSseStream } from './sse-stream.ts';
import { ApiClientError } from './auth-client.ts';
import {
  capabilitiesClient as defaultCapabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';
import {
  offlineCache as defaultOfflineCache,
  type CachedReadOnlyNote,
  type OfflineCache,
  type NoteSnapshotTicket,
} from './offline-cache.ts';

interface NotesClientOptions {
  readonly capabilities?: CapabilitiesClient;
  readonly offlineCache?: OfflineCache;
}

interface NotesClient {
  queryRegionVisual(
    bookId: string,
    req: RegionVisualQueryRequest,
    onText: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void>;
  listNotes(
    query: NotesQueryParams,
    signal?: AbortSignal,
  ): Promise<NotesListResponse>;
  readLatestNotes(
    bookId: string,
    signal?: AbortSignal,
  ): Promise<BookNotesListResponse>;
  readNoteSnapshot(
    bookId: string,
    signal?: AbortSignal,
    session?: string | null,
  ): Promise<{ data: BookNotesListResponse; ticket: NoteSnapshotTicket }>;
  listBookNotes(
    bookId: string,
    signal?: AbortSignal,
    session?: string | null,
  ): Promise<BookNotesListResponse>;
  createNote(
    bookId: string,
    req: Omit<CreateNoteRequest, 'bookId'>,
    signal?: AbortSignal,
  ): Promise<CreateNotesResponse>;
  createNotesBatch(
    bookId: string,
    items: Omit<CreateNoteRequest, 'bookId'>[],
    signal?: AbortSignal,
  ): Promise<CreateNotesResponse>;
  updateNote(
    noteId: string,
    req: UpdateNoteRequest,
    signal?: AbortSignal,
  ): Promise<NoteRecord>;
  reanchorNote(
    noteId: string,
    req: ReanchorNoteRequest,
    signal?: AbortSignal,
  ): Promise<NoteRecord>;
  deleteNote(
    noteId: string,
    signal?: AbortSignal,
  ): Promise<DeleteNoteResponse & { undoDeadline: number }>;
  undoDeleteNote(
    noteId: string,
    req: UndoDeleteNoteRequest,
    signal?: AbortSignal,
  ): Promise<UndoDeleteNoteResponse>;
}

/**
 * Convert a live NoteRecord into a flattened read-only offline cache entry.
 */
function toCachedReadOnlyNote(note: NoteRecord): CachedReadOnlyNote {
  return {
    id: note.id,
    type: note.type,
    bookId: note.bookId,
    physicalPage:
      'physicalPage' in note.anchor ? note.anchor.physicalPage : null,
    printedPage:
      note.anchor.kind === 'region'
        ? String(note.anchor.physicalPage)
        : note.anchor.kind === 'quote'
          ? note.anchor.printedPage
          : null,
    quote: note.anchor.kind === 'quote' ? note.anchor.quote : '',
    body: note.body,
    category: note.category,
    anchorStatus: note.anchorStatus,
    chapterId: note.anchor.kind === 'chapter' ? note.anchor.chapterId : null,
    updatedAt: note.updatedAt,
  };
}

export function toCachedReadOnlyNotes(
  notes: readonly NoteRecord[],
): CachedReadOnlyNote[] {
  return notes.map(toCachedReadOnlyNote);
}

export function createNotesClient(
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  options?: NotesClientOptions,
): NotesClient {
  const capabilities = options?.capabilities ?? defaultCapabilitiesClient;
  const cache = options?.offlineCache ?? defaultOfflineCache;

  async function parseErrorResponse(res: Response): Promise<never> {
    if (res.status === 401) {
      capabilities.invalidate();
    }

    let parsed: ApiErrorBody | null;
    try {
      parsed = (await res.json()) as ApiErrorBody;
    } catch {
      parsed = null;
    }

    if (parsed && parsed.error) {
      throw new ApiClientError({
        status: res.status,
        code: parsed.error.code,
        category: parsed.error.category,
        message: parsed.error.message,
        retryable: parsed.error.retryable,
        retryAfterSeconds: parsed.error.retryAfterSeconds,
        lockedUntil: parsed.error.lockedUntil,
        requestId: parsed.error.requestId,
      });
    }

    throw new ApiClientError({
      status: res.status,
      message: `Request failed with HTTP ${res.status}`,
    });
  }

  async function request(
    url: string,
    init?: {
      readonly method?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ) {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    let serializedBody: string | undefined;
    if (init?.body !== undefined) {
      headers['content-type'] = 'application/json';
      serializedBody = JSON.stringify(init.body);
    }

    const res = await fetchImpl(url, {
      method: init?.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      body: serializedBody,
      signal: init?.signal,
    });

    if (!res.ok) {
      await parseErrorResponse(res);
    }

    return res;
  }

  async function requestJson<T>(
    url: string,
    init?: Parameters<typeof request>[1],
  ): Promise<T> {
    const response = await request(url, init);
    return (await response.json()) as T;
  }

  function readLatestNotes(bookId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return requestJson<BookNotesListResponse>(buildBookNotesRoute(bookId), {
      signal,
    });
  }

  const client: NotesClient = {
    listNotes(query, signal) {
      return requestJson<NotesListResponse>(buildNotesRoute(query), { signal });
    },
    readLatestNotes,
    async readNoteSnapshot(bookId, signal, session) {
      const ticket = cache.beginNoteSnapshot(bookId, session);
      await ticket.globalSequence;
      const data = await client.readLatestNotes(bookId, signal);
      return { data, ticket };
    },
    async listBookNotes(bookId, signal, session) {
      const { data, ticket } = await client.readNoteSnapshot(
        bookId,
        signal,
        session,
      );
      // Sync mapped read-only snapshots to IndexedDB offline cache (non-fatal).
      try {
        if (!signal?.aborted && data.bookId === bookId)
          await cache.cacheNotes(
            bookId,
            toCachedReadOnlyNotes(data.notes),
            ticket,
          );
      } catch {
        // Offline cache failures must never block live reads.
      }
      return data;
    },

    async queryRegionVisual(bookId, req, onText, signal) {
      const response = await fetchImpl(
        NOTE_API_ROUTES.queryRegionVisual.replace(
          ':bookId',
          encodeURIComponent(bookId),
        ),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          credentials: 'same-origin',
          body: JSON.stringify(req),
          signal,
        },
      );
      if (response.status === 401) capabilities.invalidate();
      await readSseStream<
        | GatewayStreamEvent
        | { readonly type: 'canceled'; readonly reason?: string }
      >(
        response,
        (event) => {
          if (event.type === 'text_delta') onText(event.text);
          if (event.type === 'canceled')
            throw new DOMException('Canceled', 'AbortError');
          if (event.type === 'error')
            throw new ApiClientError({ ...event, status: response.status });
        },
        (event) =>
          event.type === 'done' ||
          event.type === 'canceled' ||
          event.type === 'error',
      );
    },
    createNote(bookId, req, signal) {
      return requestJson<CreateNotesResponse>(buildBookNotesRoute(bookId), {
        method: 'POST',
        body: { ...req, bookId } satisfies CreateNoteRequest,
        signal,
      });
    },

    createNotesBatch(bookId, items, signal) {
      return requestJson<CreateNotesResponse>(buildBookNotesRoute(bookId), {
        method: 'POST',
        body: {
          items: items.map((item) => ({ ...item, bookId })),
        } satisfies CreateNotesBatchRequest,
        signal,
      });
    },

    async updateNote(noteId, req, signal) {
      const data = await requestJson<{ readonly note: NoteRecord }>(
        buildNoteRoute(noteId),
        {
          method: 'PATCH',
          body: req,
          signal,
        },
      );
      return data.note;
    },

    async reanchorNote(noteId, req, signal) {
      const data = await requestJson<{ readonly note: NoteRecord }>(
        buildNoteReanchorRoute(noteId),
        {
          method: 'POST',
          body: req,
          signal,
        },
      );
      return data.note;
    },

    async deleteNote(noteId, signal) {
      const started = performance.now();
      const response = await request(buildNoteRoute(noteId), {
        method: 'DELETE',
        signal,
      });
      const result = (await response.json()) as DeleteNoteResponse;
      const serverTime = Date.parse(response.headers.get('date') ?? '');
      const duration =
        Date.parse(result.undoExpiresAt) -
        (Number.isFinite(serverTime) ? serverTime : Date.now());
      return {
        ...result,
        undoDeadline: started + Math.min(duration, NOTE_UNDO_WINDOW_MS),
      };
    },

    undoDeleteNote(noteId, req, signal) {
      return requestJson<UndoDeleteNoteResponse>(
        buildNoteUndoDeleteRoute(noteId),
        {
          method: 'POST',
          body: req,
          signal,
        },
      );
    },
  };
  return client;
}

export const notesClient: NotesClient = createNotesClient();
