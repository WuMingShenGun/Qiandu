import { matchRoute } from './cognitive-session-router.ts';
import { createRequestAbortScope } from './models-router.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ANCHOR_STATUSES,
  NOTE_API_ROUTES,
  NOTE_CATEGORIES,
  type Clock,
  type GatewayStreamEvent,
  type NotesQueryParams,
} from '@qiandu/shared';
import { invalid } from '../retrieval/service-config.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';
import {
  NoteServiceError,
  validateCreateNotePayload,
  validateQuoteAnchorPayload,
  validateUpdateNotePayload,
  type NoteService,
} from '../notes/note-service.ts';

interface NotesRouterDeps {
  readonly clock: Clock;
  readonly getNoteService: () => NoteService | null;
  readonly respond: ApiResponseHelpers;
}

function validateId(value: string, label: string) {
  if (!/^[\w.-]{1,128}$/.test(value) || value === '.' || value === '..')
    invalid(`Invalid ${label}.`);
  return value;
}

function decodePathSegment(raw: string, label: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    invalid(`Invalid ${label} encoding in URL.`);
  }
  return validateId(decoded, label);
}

function parseNotesQuery(params: URLSearchParams): NotesQueryParams {
  const known = [
    'bookId',
    'noteKind',
    'category',
    'hasBody',
    'anchorStatus',
    'q',
  ];
  for (const [key, value] of params) {
    if (
      !known.includes(key) ||
      params.getAll(key).length !== 1 ||
      /[\uFFFD\p{Cc}]/u.test(value)
    )
      invalid('笔记查询参数无效或重复。');
  }
  function choice<const Value extends string>(
    key: string,
    options: readonly Value[],
  ) {
    if (!params.has(key)) return undefined;
    return (
      options.find((value) => value === params.get(key)) ??
      invalid(`Invalid ${key}.`)
    );
  }
  const hasBody = choice('hasBody', ['true', 'false']);
  const query = params.get('q') ?? '';
  if (query.length > 2048) invalid('笔记搜索词过长。');
  return {
    bookId: params.has('bookId')
      ? validateId(params.get('bookId')!, 'book ID')
      : undefined,
    noteKind: choice('noteKind', ['annotation', 'highlight', 'insight']),
    category: choice('category', [...NOTE_CATEGORIES, 'uncategorized']),
    hasBody: hasBody === undefined ? undefined : hasBody === 'true',
    anchorStatus: choice('anchorStatus', ANCHOR_STATUSES),
    q: query.trim(),
  };
}

function sendMethodNotAllowed(
  respond: ApiResponseHelpers,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
): void {
  respond.sendError(
    res,
    405,
    {
      error: {
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: `Method ${method} is not allowed on ${pathname}.`,
        retryable: false,
      },
    },
    { headOnly },
  );
}

// /v1/books/:bookId/notes
const BOOK_NOTES_PREFIX = '/v1/books/';
const NOTES_SUFFIX = '/notes';
// /v1/notes/:noteId
const NOTES_PREFIX = '/v1/notes/';
const REANCHOR_SUFFIX = '/reanchor';
const UNDO_DELETE_SUFFIX = '/undo-delete';

function isBookNotesRoute(pathname: string): string | null {
  if (!pathname.startsWith(BOOK_NOTES_PREFIX)) return null;
  const after = pathname.slice(BOOK_NOTES_PREFIX.length);
  if (!after.endsWith(NOTES_SUFFIX)) return null;
  const bookIdEncoded = after.slice(0, after.length - NOTES_SUFFIX.length);
  if (bookIdEncoded.includes('/')) return null;
  return bookIdEncoded;
}

function parseNoteSubpath(
  pathname: string,
):
  | { kind: 'note'; noteId: string }
  | { kind: 'reanchor'; noteId: string }
  | { kind: 'undo-delete'; noteId: string }
  | null {
  if (!pathname.startsWith(NOTES_PREFIX)) return null;
  const rest = pathname.slice(NOTES_PREFIX.length);
  if (rest.endsWith(REANCHOR_SUFFIX)) {
    const noteIdEncoded = rest.slice(0, rest.length - REANCHOR_SUFFIX.length);
    if (noteIdEncoded.includes('/')) return null;
    return { kind: 'reanchor', noteId: noteIdEncoded };
  }
  if (rest.endsWith(UNDO_DELETE_SUFFIX)) {
    const noteIdEncoded = rest.slice(
      0,
      rest.length - UNDO_DELETE_SUFFIX.length,
    );
    if (noteIdEncoded.includes('/')) return null;
    return { kind: 'undo-delete', noteId: noteIdEncoded };
  }
  if (!rest.includes('/')) {
    return { kind: 'note', noteId: rest };
  }
  return null;
}

export function createNotesRouter(deps: NotesRouterDeps) {
  const { respond } = deps;

  function notesRouteOwned(pathname: string): boolean {
    return (
      pathname === NOTE_API_ROUTES.notes ||
      isBookNotesRoute(pathname) !== null ||
      parseNoteSubpath(pathname) !== null
    );
  }

  return async function handleNotesRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean,
  ): Promise<boolean> {
    const crop = matchRoute(pathname, NOTE_API_ROUTES.cropRegionImage);
    const image = matchRoute(pathname, NOTE_API_ROUTES.getCropImage);
    const query = matchRoute(pathname, NOTE_API_ROUTES.queryRegionVisual);
    const region = crop ?? image ?? query;
    if (!region && !notesRouteOwned(pathname)) return false;

    const noteService = deps.getNoteService();
    if (noteService === null) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Note service not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    try {
      if (pathname === NOTE_API_ROUTES.notes) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        } else {
          respond.sendJson(
            res,
            200,
            noteService.listNotes(parseNotesQuery(searchParams)),
            { headOnly },
          );
        }
        return true;
      }
      if (searchParams.size) invalid('此笔记接口不支持查询参数。');
      if (region) {
        const regions = noteService.regions;
        if (!regions) invalid('Region crops unavailable.');
        const bookId = validateId(region[0]!, 'book ID');
        if (image ? method !== 'GET' && method !== 'HEAD' : method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        if (image) {
          const png = regions.read(bookId, image[1]!);
          res.writeHead(200, {
            'content-type': 'image/png',
            'content-length': png.length,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(headOnly ? undefined : png);
          return true;
        }
        const body = await readJsonBody(req);
        const scope = createRequestAbortScope(res);
        const emit = (event: GatewayStreamEvent) => {
          if (res.destroyed || res.writableEnded) return;
          if (!res.headersSent)
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
          const json = JSON.stringify(event);
          res.write(
            'event: ' +
              event.type +
              '\ndata: ' +
              (respond.redactSse?.(json) ?? json) +
              '\n\n',
          );
        };
        try {
          if (crop) {
            if (!/^[1-9]\d*$/.test(crop[1]!)) invalid('Invalid physicalPage.');
            const result = await regions.create(
              bookId,
              { physicalPage: Number(crop[1]), regionBox: body.regionBox },
              scope.signal,
            );
            respond.sendJson(res, 200, result);
          } else {
            const result = await regions.query(
              bookId,
              body,
              scope.signal,
              (event) => {
                if (event.type === 'text_delta') emit(event);
              },
            );
            if (!res.headersSent && result.text)
              emit({ type: 'text_delta', text: result.text });
            emit({
              type: 'done',
              usage: result.usage,
              execution: result.execution,
            });
            res.end();
          }
        } catch (err) {
          if (res.destroyed || res.writableEnded) return true;
          const canceled =
            scope.signal.aborted ||
            (err instanceof ModelServiceError && err.statusCode === 499) ||
            (err instanceof Error && err.name === 'AbortError');
          const writeCanceled = () => {
            if (!res.headersSent) {
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
              });
            }
            const json = JSON.stringify({
              type: 'canceled',
              reason: 'canceled',
            });
            res.write(
              'event: canceled\ndata: ' +
                (respond.redactSse?.(json) ?? json) +
                '\n\n',
            );
          };
          if (!res.headersSent) {
            if (canceled) {
              writeCanceled();
              res.end();
              return true;
            }
            throw err;
          }
          if (canceled) {
            writeCanceled();
          } else {
            emit({
              type: 'error',
              code:
                err instanceof ModelServiceError ? err.code : 'UPSTREAM_ERROR',
              category:
                err instanceof ModelServiceError ? err.category : 'upstream',
              message:
                err instanceof ModelServiceError
                  ? err.message
                  : 'Visual query interrupted.',
              retryable:
                err instanceof ModelServiceError ? err.retryable : false,
              ...(err instanceof ModelServiceError &&
              err.canSwitchModel !== undefined
                ? { canSwitchModel: err.canSwitchModel }
                : {}),
            });
          }
          res.end();
        } finally {
          scope.cleanup();
        }
        return true;
      }
      // ── /v1/books/:bookId/notes ──────────────────────────────────────────
      const bookIdEncoded = isBookNotesRoute(pathname);
      if (bookIdEncoded !== null) {
        const bookId = decodePathSegment(bookIdEncoded, 'book ID');

        if (method === 'GET' || method === 'HEAD') {
          const result = noteService.listBookNotes(bookId);
          respond.sendJson(res, 200, result, { headOnly });
          return true;
        }

        if (method === 'POST') {
          const body = await readJsonBody(req);

          // Determine if batch or single
          if ('items' in body) {
            if (!Array.isArray(body.items) || body.items.length === 0) {
              throw new NoteServiceError({
                statusCode: 400,
                code: 'VALIDATION_ERROR',
                message: 'Field "items" must be a non-empty array.',
              });
            }
            const validatedItems = body.items.map((item) =>
              validateCreateNotePayload(bookId, item),
            );
            const notes = await noteService.createNotesBatch(
              bookId,
              validatedItems,
            );
            respond.sendJson(res, 201, {
              notes,
              note: notes[0]!,
              wasSplit: notes.length > 1,
            });
            return true;
          }

          // Single
          const validated = validateCreateNotePayload(bookId, body);
          const note = await noteService.createNote(bookId, validated);
          respond.sendJson(res, 201, {
            notes: [note],
            note,
            wasSplit: false,
          });
          return true;
        }

        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }

      // ── /v1/notes/:noteId[/reanchor|/undo-delete] ────────────────────────
      const notePath = parseNoteSubpath(pathname);
      if (notePath === null) return false;

      if (notePath.kind === 'note') {
        const noteId = decodePathSegment(notePath.noteId, 'note ID');

        if (method === 'GET' || method === 'HEAD') {
          const note = noteService.getNote(noteId);
          respond.sendJson(res, 200, { note }, { headOnly });
          return true;
        }

        if (method === 'PATCH') {
          const rawBody = await readJsonBody(req);
          const validated = validateUpdateNotePayload(rawBody);
          const note = noteService.updateNote(noteId, validated);
          respond.sendJson(res, 200, { note });
          return true;
        }

        if (method === 'DELETE') {
          const result = noteService.deleteNote(noteId);
          respond.sendJson(res, 200, result, {
            extraHeaders: { Date: deps.clock.now().toUTCString() },
          });
          return true;
        }

        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }

      if (notePath.kind === 'reanchor') {
        const noteId = decodePathSegment(notePath.noteId, 'note ID');

        if (method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }

        const rawBody = await readJsonBody(req);
        const anchor = validateQuoteAnchorPayload(rawBody.anchor);

        const note = noteService.reanchorNote(noteId, { anchor });
        respond.sendJson(res, 200, { note });
        return true;
      }

      if (notePath.kind === 'undo-delete') {
        const noteId = decodePathSegment(notePath.noteId, 'note ID');

        if (method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }

        const rawBody = await readJsonBody(req);
        if (
          typeof rawBody.undoToken !== 'string' ||
          rawBody.undoToken.length === 0
        ) {
          throw new NoteServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "undoToken" is required.',
          });
        }

        const result = await noteService.restoreNote(noteId, rawBody.undoToken);
        respond.sendJson(res, 200, result);
        return true;
      }

      return false;
    } catch (err) {
      if (err instanceof NoteServiceError) {
        respond.sendError(
          res,
          err.statusCode,
          {
            error: {
              code: err.code,
              category: err.category,
              message: err.message,
              retryable: err.retryable,
            },
          },
          { headOnly },
        );
        return true;
      }
      throw err;
    }
  };
}
