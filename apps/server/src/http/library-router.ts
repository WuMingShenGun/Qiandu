import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  COGNITIVE_ARCHETYPES,
  type ChapterGranularity,
  LIBRARY_API_ROUTES,
  MAX_PAGE_BLOCKS_WINDOW_SPAN,
  MAX_PAGE_OFFSET,
  MIN_PAGE_OFFSET,
  OCR_ENGINES,
  PAGE_BLOCKS_LAYER_MODES,
  PREFERRED_RENDER_MODES,
  PREP_STRATEGIES,
  READING_MODES,
  REFLECTIVE_SUB_GENRES,
  TEXT_LAYER_TYPES,
  type BookChaptersResponse,
  type BookPagesResponse,
  type BooksListResponse,
  type ClearTrashRequest,
  type CognitiveArchetype,
  type PageBlocksLayerMode,
  type PreferredRenderMode,
  type PrepStrategy,
  type ReadingMode,
  type RecomputeBookCropMarginsResponse,
  type MergeChaptersRequest,
  type OcrEngineKind,
  type ReflectiveSubGenre,
  type RetryJobRequest,
  type TextLayerType,
  type UpdateBookMetadataRequest,
} from '@qiandu/shared';
import type { ParseJobQueue } from '../jobs/parse-job-queue.ts';
import type { PrepOrchestrator } from '../cognitive/prep-orchestrator.ts';
import type { SseHub } from '../jobs/sse-hub.ts';
import {
  LibraryServiceError,
  type BookService,
  type UploadBookInput,
} from '../library/book-service.ts';
import { streamPdfWithRange } from '../library/range-stream.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

class UploadPayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Uploaded file exceeds maximum allowed size (${maxBytes} bytes).`);
    this.name = 'UploadPayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

interface LibraryRouterDeps {
  readonly getBookService: () => BookService | null;
  readonly getParseJobQueue: () => ParseJobQueue | null;
  readonly getPrepOrchestrator?: () => PrepOrchestrator | null;
  readonly getSseHub: () => SseHub | null;
  readonly respond: ApiResponseHelpers;
  readonly maxUploadBytes?: number;
}

function getHeaderString(req: IncomingMessage, name: string): string | null {
  const val = req.headers[name];
  if (typeof val === 'string') {
    return val;
  }
  if (Array.isArray(val) && typeof val[0] === 'string') {
    return val[0];
  }
  return null;
}

function assertDeclaredContentLengthWithinLimit(
  req: IncomingMessage,
  maxBytes: number,
): void {
  const rawContentLength = getHeaderString(req, 'content-length')?.trim();
  if (rawContentLength === undefined || rawContentLength.length === 0) {
    return;
  }
  if (/^\d+$/.test(rawContentLength)) {
    const declaredBytes = Number(rawContentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new UploadPayloadTooLargeError(maxBytes);
    }
  }
}

function parseOptionalReadingMode(
  raw: unknown,
  allowEmptyString: boolean,
): ReadingMode | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Field "readingMode" must be "cognitive" or "reflective".',
    });
  }
  const trimmed = raw.trim();
  if (allowEmptyString && trimmed === '') {
    return undefined;
  }
  const matched = READING_MODES.find((mode) => mode === trimmed);
  if (matched === undefined) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid readingMode: ${trimmed}`,
    });
  }
  return matched;
}

function parseOptionalSubGenre(
  raw: unknown,
  allowEmptyString: boolean,
): ReflectiveSubGenre | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid subGenre: ${String(raw)}`,
    });
  }
  const trimmed = raw.trim();
  if (allowEmptyString && trimmed === '') {
    return undefined;
  }
  const matched = REFLECTIVE_SUB_GENRES.find((genre) => genre === trimmed);
  if (matched === undefined) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid subGenre: ${trimmed}`,
    });
  }
  return matched;
}

function parseTextLayerType(raw: string | null): TextLayerType {
  if (raw === null) {
    return 'native';
  }
  const trimmed = raw.trim();
  const matched = TEXT_LAYER_TYPES.find((layer) => layer === trimmed);
  if (matched === undefined) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid text layer type: ${trimmed}`,
    });
  }
  return matched;
}

function parsePageBlocksLayerMode(raw: string | null): PageBlocksLayerMode {
  if (raw === null) {
    return 'auto';
  }
  const trimmed = raw.trim();
  const matched = PAGE_BLOCKS_LAYER_MODES.find((layer) => layer === trimmed);
  if (matched === undefined) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid page-blocks layer: ${trimmed}`,
    });
  }
  return matched;
}

function parsePositivePageParam(raw: string | null, name: string): number {
  if (raw === null || !/^\d+$/.test(raw.trim())) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Query param "${name}" must be a positive integer.`,
    });
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Query param "${name}" must be a positive integer.`,
    });
  }
  return parsed;
}

function parseClearTrashBody(body: Record<string, unknown>): ClearTrashRequest {
  const invalid = new LibraryServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message:
      'Expected a non-empty list of unique trash entries with id and deletedAt.',
  });
  if (!Array.isArray(body.books) || !body.books.length) throw invalid;
  const seen = new Set<string>();
  const books = body.books.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('id' in entry) ||
      !('deletedAt' in entry)
    )
      throw invalid;
    const { id, deletedAt } = entry;
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      seen.has(id) ||
      typeof deletedAt !== 'string' ||
      !Number.isFinite(Date.parse(deletedAt))
    )
      throw invalid;
    seen.add(id);
    return { id, deletedAt };
  });
  return { books };
}

function parseUpdateBookMetadataBody(
  body: Record<string, unknown>,
): UpdateBookMetadataRequest {
  const title =
    body.title === undefined
      ? undefined
      : typeof body.title === 'string'
        ? body.title
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Field "title" must be a non-empty string.',
            });
          })();

  const readingMode = parseOptionalReadingMode(body.readingMode, false);
  const prepStrategy =
    body.prepStrategy === undefined
      ? undefined
      : typeof body.prepStrategy === 'string' &&
          (PREP_STRATEGIES as readonly string[]).includes(body.prepStrategy)
        ? (body.prepStrategy as PrepStrategy)
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message:
                'Field "prepStrategy" must be "progressive" or "full_book".',
            });
          })();
  const cognitiveArchetype =
    body.cognitiveArchetype === undefined
      ? undefined
      : typeof body.cognitiveArchetype === 'string' &&
          (COGNITIVE_ARCHETYPES as readonly string[]).includes(
            body.cognitiveArchetype,
          )
        ? (body.cognitiveArchetype as CognitiveArchetype)
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: `Field "cognitiveArchetype" must be one of ${COGNITIVE_ARCHETYPES.join(', ')}.`,
            });
          })();
  const subGenre = parseOptionalSubGenre(body.subGenre, false);

  const allowOutboundContent =
    body.allowOutboundContent === undefined
      ? undefined
      : typeof body.allowOutboundContent === 'boolean'
        ? body.allowOutboundContent
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Field "allowOutboundContent" must be a boolean.',
            });
          })();

  const readingGoal =
    body.readingGoal === undefined
      ? undefined
      : body.readingGoal === null || typeof body.readingGoal === 'string'
        ? body.readingGoal
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Field "readingGoal" must be a string or null.',
            });
          })();

  const pageOffset =
    body.pageOffset === undefined
      ? undefined
      : body.pageOffset === null
        ? null
        : typeof body.pageOffset === 'number' &&
            Number.isInteger(body.pageOffset) &&
            body.pageOffset >= MIN_PAGE_OFFSET &&
            body.pageOffset <= MAX_PAGE_OFFSET
          ? body.pageOffset
          : (() => {
              throw new LibraryServiceError({
                statusCode: 400,
                code: 'VALIDATION_ERROR',
                message: `Field "pageOffset" must be an integer between ${MIN_PAGE_OFFSET} and ${MAX_PAGE_OFFSET}, or null.`,
              });
            })();

  const preferredRenderMode =
    body.preferredRenderMode === undefined
      ? undefined
      : typeof body.preferredRenderMode === 'string' &&
          (PREFERRED_RENDER_MODES as readonly string[]).includes(
            body.preferredRenderMode,
          )
        ? (body.preferredRenderMode as PreferredRenderMode)
        : (() => {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: `Field "preferredRenderMode" must be one of ${PREFERRED_RENDER_MODES.join(', ')}.`,
            });
          })();

  return {
    ...(title !== undefined ? { title } : {}),
    ...(readingMode !== undefined ? { readingMode } : {}),
    ...(prepStrategy !== undefined ? { prepStrategy } : {}),
    ...(cognitiveArchetype !== undefined ? { cognitiveArchetype } : {}),
    ...(subGenre !== undefined ? { subGenre } : {}),
    ...(allowOutboundContent !== undefined ? { allowOutboundContent } : {}),
    ...(readingGoal !== undefined ? { readingGoal } : {}),
    ...(pageOffset !== undefined ? { pageOffset } : {}),
    ...(preferredRenderMode !== undefined ? { preferredRenderMode } : {}),
  };
}

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  assertDeclaredContentLengthWithinLimit(req, maxBytes);

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new UploadPayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

function parseOptionalBooleanField(
  raw: string | null,
  fieldName: string,
): boolean | undefined {
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new LibraryServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message: `Field "${fieldName}" must be "true" or "false".`,
  });
}

async function parsePdfUploadRequest(
  req: IncomingMessage,
  searchParams: URLSearchParams,
  maxUploadBytes: number,
): Promise<UploadBookInput> {
  assertDeclaredContentLengthWithinLimit(req, maxUploadBytes);

  const rawContentType = getHeaderString(req, 'content-type') ?? '';
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';

  if (mediaType === 'multipart/form-data') {
    const rawBuffer = await readBoundedBody(req, maxUploadBytes);
    let formData: FormData;
    try {
      const response = new Response(Uint8Array.from(rawBuffer), {
        headers: { 'content-type': rawContentType },
      });
      formData = await response.formData();
    } catch {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Malformed multipart/form-data upload body.',
      });
    }

    const fileEntry = formData.get('file');
    if (!(fileEntry instanceof Blob)) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Multipart upload must include a "file" field.',
      });
    }

    const arrayBuffer = await fileEntry.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const filename =
      'name' in fileEntry &&
      typeof (fileEntry as { name?: unknown }).name === 'string' &&
      (fileEntry as { name: string }).name.trim().length > 0
        ? (fileEntry as { name: string }).name
        : 'document.pdf';

    const readTextField = (name: string): string | null => {
      const val = formData.get(name);
      return typeof val === 'string' ? val : null;
    };

    const title = readTextField('title') ?? undefined;
    const readingMode = parseOptionalReadingMode(
      readTextField('readingMode'),
      true,
    );
    const rawPrepStrategy = readTextField('prepStrategy');
    const prepStrategy =
      rawPrepStrategy === null || rawPrepStrategy.trim() === ''
        ? undefined
        : (PREP_STRATEGIES as readonly string[]).includes(
              rawPrepStrategy.trim(),
            )
          ? (rawPrepStrategy.trim() as PrepStrategy)
          : (() => {
              throw new LibraryServiceError({
                statusCode: 400,
                code: 'VALIDATION_ERROR',
                message:
                  'Field "prepStrategy" must be "progressive" or "full_book".',
              });
            })();
    const subGenre = parseOptionalSubGenre(readTextField('subGenre'), true);
    const allowOutboundContent = parseOptionalBooleanField(
      readTextField('allowOutboundContent'),
      'allowOutboundContent',
    );
    const readingGoal = readTextField('readingGoal');

    return {
      bytes,
      filename,
      mimeType: fileEntry.type || null,
      title,
      readingMode,
      prepStrategy,
      subGenre,
      allowOutboundContent,
      readingGoal,
    };
  }

  if (mediaType === 'application/pdf' || mediaType === 'application/epub+zip') {
    const rawBuffer = await readBoundedBody(req, maxUploadBytes);
    const rawHeaderFilename = getHeaderString(req, 'x-filename');
    let filename =
      mediaType === 'application/epub+zip' ? 'document.epub' : 'document.pdf';
    if (rawHeaderFilename) {
      try {
        filename = decodeURIComponent(rawHeaderFilename);
      } catch {
        filename = rawHeaderFilename;
      }
    }
    return {
      bytes: new Uint8Array(
        rawBuffer.buffer,
        rawBuffer.byteOffset,
        rawBuffer.byteLength,
      ),
      filename,
      mimeType: mediaType,
      title: searchParams.get('title') ?? undefined,
      readingMode: parseOptionalReadingMode(
        searchParams.get('readingMode'),
        true,
      ),
      prepStrategy: (() => {
        const raw = searchParams.get('prepStrategy');
        if (raw === null || raw.trim() === '') return undefined;
        const trimmed = raw.trim();
        if ((PREP_STRATEGIES as readonly string[]).includes(trimmed))
          return trimmed as PrepStrategy;
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "prepStrategy" must be "progressive" or "full_book".',
        });
      })(),
      subGenre: parseOptionalSubGenre(searchParams.get('subGenre'), true),
      allowOutboundContent: parseOptionalBooleanField(
        searchParams.get('allowOutboundContent'),
        'allowOutboundContent',
      ),
      readingGoal: searchParams.get('readingGoal'),
    };
  }

  throw new LibraryServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message: `Unsupported Content-Type "${mediaType || 'missing'}". Upload a PDF or EPUB using multipart/form-data, application/pdf, or application/epub+zip.`,
  });
}

export function decodePathSegment(raw: string, label: string): string {
  if (raw.length === 0) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid ${label}.`,
    });
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid ${label} encoding.`,
    });
  }
}

export function createLibraryRouter(deps: LibraryRouterDeps) {
  const { respond } = deps;
  const maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

  function rejectOversizedUpload(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes: number,
  ): void {
    const cleanup = () => {
      req.resume();
      if (!req.destroyed) {
        req.destroy();
      }
    };
    res.once('finish', cleanup);
    respond.sendError(
      res,
      413,
      {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: `Uploaded file exceeds maximum allowed size (${maxBytes} bytes).`,
          retryable: false,
        },
      },
      { extraHeaders: { connection: 'close' } },
    );
    if (res.writableFinished) {
      cleanup();
    }
  }

  async function handlePdfUpload(
    req: IncomingMessage,
    res: ServerResponse,
    searchParams: URLSearchParams,
    books: BookService,
  ): Promise<void> {
    let input: UploadBookInput;
    try {
      input = await parsePdfUploadRequest(req, searchParams, maxUploadBytes);
    } catch (error) {
      if (error instanceof UploadPayloadTooLargeError) {
        rejectOversizedUpload(req, res, error.maxBytes);
        return;
      }
      throw error;
    }
    const { created, result } = books.uploadBook(input);
    respond.sendJson(res, created ? 201 : 200, result);
  }

  function sendMethodNotAllowed(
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

  /**
   * Handles `/v1/books*` and `/v1/jobs*` API routes.
   * Returns `true` if handled, `false` if the pathname does not belong to library/jobs.
   */
  return async function handleLibraryRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean,
  ): Promise<boolean> {
    const isBooksRoute =
      pathname === LIBRARY_API_ROUTES.books ||
      pathname.startsWith(`${LIBRARY_API_ROUTES.books}/`);
    const isJobsRoute =
      pathname === LIBRARY_API_ROUTES.jobs ||
      pathname.startsWith(`${LIBRARY_API_ROUTES.jobs}/`);

    if (!isBooksRoute && !isJobsRoute) {
      return false;
    }

    const books = deps.getBookService();
    if (books === null) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Library service is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    if (pathname === LIBRARY_API_ROUTES.books) {
      if (method === 'GET' || method === 'HEAD') {
        const includeDeleted =
          searchParams.get('includeDeleted') === 'true' ||
          searchParams.get('includeDeleted') === '1';
        const payload: BooksListResponse = {
          books: books.listBooks({ includeDeleted }),
        };
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }
      if (method === 'POST') {
        await handlePdfUpload(req, res, searchParams, books);
        return true;
      }
      sendMethodNotAllowed(res, method, pathname, headOnly);
      return true;
    }

    if (pathname === LIBRARY_API_ROUTES.booksTrash) {
      if (method === 'DELETE') {
        const body = await readJsonBody(req, undefined, {
          rejectDuplicateKeys: true,
        });
        respond.sendJson(
          res,
          200,
          books.purgeTrashBooks(parseClearTrashBody(body)),
        );
        return true;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }
      respond.sendJson(
        res,
        200,
        { books: books.listTrashBooks() },
        { headOnly },
      );
      return true;
    }

    const trashPrefix = '/v1/books/trash/';
    if (pathname.startsWith(trashPrefix)) {
      const rest = pathname.slice(trashPrefix.length);
      const segments = rest.split('/');
      if (segments.length === 1) {
        const bookId = decodePathSegment(segments[0]!, 'book ID');
        if (method !== 'DELETE') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        respond.sendJson(res, 200, books.purgeTrashBook(bookId));
        return true;
      }
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Trash book route not found.',
      });
    }

    if (pathname === LIBRARY_API_ROUTES.booksUpload) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }
      await handlePdfUpload(req, res, searchParams, books);
      return true;
    }

    if (pathname === LIBRARY_API_ROUTES.booksPurgeExpired) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }
      const result = books.purgeExpiredBooks();
      respond.sendJson(res, 200, result);
      return true;
    }

    if (isBooksRoute) {
      const rest = pathname.slice(`${LIBRARY_API_ROUTES.books}/`.length);
      const segments = rest.split('/');
      const bookId = decodePathSegment(segments[0] ?? '', 'book ID');

      if (segments.length === 1) {
        if (method === 'GET' || method === 'HEAD') {
          const detail = books.getBookDetail(bookId);
          respond.sendJson(res, 200, detail, { headOnly });
          return true;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const metadata = parseUpdateBookMetadataBody(body);
          const prep = deps.getPrepOrchestrator?.();
          const updated = prep
            ? prep.updateBookMetadata(bookId, metadata)
            : books.updateBookMetadata(bookId, metadata);
          respond.sendJson(res, 200, { book: updated });
          return true;
        }
        if (method === 'DELETE') {
          const deleted = books.softDeleteBook(bookId);
          respond.sendJson(res, 200, deleted);
          return true;
        }
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }

      if (segments.length === 2) {
        const action = segments[1]!;

        if (action === 'pdf') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const pdfLocation = books.resolveActiveBookPdfPath(bookId);
          await streamPdfWithRange({
            req,
            res,
            filePath: pdfLocation.absolutePath,
            headOnly,
          });
          return true;
        }

        if (action === 'restore') {
          if (method !== 'POST') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const restored = books.restoreBook(bookId);
          respond.sendJson(res, 200, restored);
          return true;
        }

        if (action === 'pages') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const layer = parseTextLayerType(searchParams.get('layer'));
          const pages = books.getBookPages(bookId, layer);
          const payload: BookPagesResponse = {
            bookId,
            layerType: layer,
            pages,
          };
          respond.sendJson(res, 200, payload, { headOnly });
          return true;
        }

        if (action === 'page-blocks') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const from = parsePositivePageParam(searchParams.get('from'), 'from');
          const to = parsePositivePageParam(searchParams.get('to'), 'to');
          if (from > to) {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Query param "from" must be less than or equal to "to".',
            });
          }
          if (to - from + 1 > MAX_PAGE_BLOCKS_WINDOW_SPAN) {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: `Requested page-blocks window exceeds maximum span of ${MAX_PAGE_BLOCKS_WINDOW_SPAN} pages.`,
            });
          }
          const layer = parsePageBlocksLayerMode(searchParams.get('layer'));
          const payload = books.getBookPageBlocks(bookId, { from, to, layer });
          respond.sendJson(res, 200, payload, { headOnly });
          return true;
        }

        if (action === 'media-assets') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const rawFrom = searchParams.get('from');
          const rawTo = searchParams.get('to');
          const from =
            rawFrom !== null
              ? parsePositivePageParam(rawFrom, 'from')
              : undefined;
          const to =
            rawTo !== null ? parsePositivePageParam(rawTo, 'to') : undefined;
          if (from !== undefined && to !== undefined && from > to) {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: 'Query param "from" must be less than or equal to "to".',
            });
          }
          const payload = books.getBookMediaAssets(bookId, { from, to });
          respond.sendJson(res, 200, payload, { headOnly });
          return true;
        }

        if (action === 'chapters') {
          if (method !== 'GET' && method !== 'HEAD') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const chapters = books.getBookChapters(bookId);
          const payload: BookChaptersResponse = {
            bookId,
            chapters,
          };
          respond.sendJson(res, 200, payload, { headOnly });
          return true;
        }
      }

      const routeShape =
        segments.length === 3
          ? `/v1/books/:bookId/${segments[1]}/${segments[2]}`
          : segments.length === 4 &&
              segments[1] === 'media-assets' &&
              segments[3] === 'file'
            ? '/v1/books/:bookId/media-assets/:assetId/file'
            : '';
      if (routeShape === '/v1/books/:bookId/media-assets/:assetId/file') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const assetId = decodePathSegment(segments[2] ?? '', 'asset ID');
        const asset = books.resolveBookMediaAssetFile(bookId, assetId);
        const fileStat = statSync(asset.absolutePath);
        res.writeHead(200, {
          'content-type': asset.mimeType,
          'content-length': String(fileStat.size),
          'content-security-policy': "default-src 'none'",
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
        });
        if (headOnly) {
          res.end();
          return true;
        }
        await new Promise<void>((resolveStream, rejectStream) => {
          const stream = createReadStream(asset.absolutePath);
          stream.once('error', rejectStream);
          res.once('close', () => {
            stream.destroy();
            resolveStream();
          });
          stream.once('end', resolveStream);
          stream.pipe(res);
        });
        return true;
      }
      if (routeShape === '/v1/books/:bookId/epub/reparse-spine') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const body = await readJsonBody(req);
        const spineItemId =
          typeof body.spineItemId === 'string' ? body.spineItemId.trim() : '';
        if (spineItemId.length === 0) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "spineItemId" must be a non-empty string.',
          });
        }
        let targetPageChars: number | undefined;
        if (body.targetPageChars !== undefined) {
          if (
            typeof body.targetPageChars !== 'number' ||
            !Number.isInteger(body.targetPageChars) ||
            body.targetPageChars < 200 ||
            body.targetPageChars > 20_000
          ) {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message:
                'Field "targetPageChars" must be an integer between 200 and 20000.',
            });
          }
          targetPageChars = body.targetPageChars;
        }
        const result = books.reparseBookEpubSpine(
          bookId,
          spineItemId,
          targetPageChars,
        );
        respond.sendJson(res, 200, result);
        return true;
      }

      if (routeShape === '/v1/books/:bookId/chapters/redetect') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const parseQueue = deps.getParseJobQueue();
        if (parseQueue === null) {
          respond.sendError(
            res,
            503,
            {
              error: {
                code: 'INTERNAL_ERROR',
                category: 'network',
                message: 'Parse job queue is not initialized.',
                retryable: true,
              },
            },
            { headOnly },
          );
          return true;
        }
        const hasBody =
          Number(req.headers['content-length']) > 0 ||
          Boolean(req.headers['transfer-encoding']);
        const body = hasBody ? await readJsonBody(req) : {};
        if (
          body.clearExistingPrep !== undefined &&
          typeof body.clearExistingPrep !== 'boolean'
        ) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "clearExistingPrep" must be a boolean.',
          });
        }
        if (
          body.clearLearningHistory !== undefined &&
          typeof body.clearLearningHistory !== 'boolean'
        ) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "clearLearningHistory" must be a boolean.',
          });
        }
        if (
          body.granularity !== undefined &&
          (typeof body.granularity !== 'string' ||
            !['auto', 'level1', 'level2'].includes(body.granularity))
        ) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "granularity" must be auto, level1, or level2.',
          });
        }
        const controller = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            controller.abort();
          }
        };
        res.once('close', onClose);
        try {
          const result = await parseQueue.redetectBookChapters(bookId, {
            clearExistingPrep: body.clearExistingPrep === true,
            clearLearningHistory: body.clearLearningHistory === true,
            granularity:
              (body.granularity as ChapterGranularity | undefined) ?? 'auto',
            signal: controller.signal,
          });
          respond.sendJson(res, 200, result);
        } finally {
          res.off('close', onClose);
        }
        return true;
      }

      if (routeShape === '/v1/books/:bookId/chapters/merge') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const parseQueue = deps.getParseJobQueue();
        if (parseQueue === null) {
          respond.sendError(
            res,
            503,
            {
              error: {
                code: 'INTERNAL_ERROR',
                category: 'network',
                message: 'Parse job queue is not initialized.',
                retryable: true,
              },
            },
            { headOnly },
          );
          return true;
        }
        const body = await readJsonBody(req);
        if (
          !Array.isArray(body.chapterIds) ||
          body.chapterIds.length < 2 ||
          body.chapterIds.some(
            (chapterId: unknown) =>
              typeof chapterId !== 'string' || chapterId.trim().length === 0,
          )
        ) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message:
              'Field "chapterIds" must be an array containing at least two non-empty strings.',
          });
        }
        for (const key of [
          'clearExistingPrep',
          'clearLearningHistory',
        ] as const) {
          if (body[key] !== undefined && typeof body[key] !== 'boolean') {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: `Field "${key}" must be a boolean.`,
            });
          }
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "title" must be a string.',
          });
        }
        const request: MergeChaptersRequest = {
          chapterIds: body.chapterIds as string[],
          title: body.title as string | undefined,
          clearExistingPrep: body.clearExistingPrep === true,
          clearLearningHistory: body.clearLearningHistory === true,
        };
        const result = await parseQueue.mergeBookChapters(bookId, request);
        respond.sendJson(res, 200, result);
        return true;
      }

      if (routeShape === '/v1/books/:bookId/crop-margins/recompute') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const hasBody =
          Number(req.headers['content-length']) > 0 ||
          Boolean(req.headers['transfer-encoding']);
        if (hasBody && Object.keys(await readJsonBody(req)).length > 0) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Recompute crop margins accepts no request fields.',
          });
        }
        const cropMargins = await books.recomputeBookCropMargins(bookId);
        const payload: RecomputeBookCropMarginsResponse = {
          bookId,
          cropMargins,
        };
        respond.sendJson(res, 200, payload);
        return true;
      }

      if (routeShape === '/v1/books/:bookId/chapters/reclassify') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const parseQueue = deps.getParseJobQueue();
        if (parseQueue === null) {
          respond.sendError(
            res,
            503,
            {
              error: {
                code: 'INTERNAL_ERROR',
                category: 'network',
                message: 'Parse job queue is not initialized.',
                retryable: true,
              },
            },
            { headOnly },
          );
          return true;
        }
        const hasBody =
          Number(req.headers['content-length']) > 0 ||
          Boolean(req.headers['transfer-encoding']);
        if (hasBody && Object.keys(await readJsonBody(req)).length > 0) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Reclassify chapters accepts no request fields.',
          });
        }
        const controller = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            controller.abort();
          }
        };
        res.once('close', onClose);
        try {
          const result = await parseQueue.reclassifyBookChapters(bookId, {
            signal: controller.signal,
          });
          respond.sendJson(res, 200, result);
        } finally {
          res.off('close', onClose);
        }
        return true;
      }
    }

    if (isJobsRoute) {
      const parseQueue = deps.getParseJobQueue();
      const sseHub = deps.getSseHub();
      if (parseQueue === null || sseHub === null) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'Parse job queue is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }

      if (pathname === LIBRARY_API_ROUTES.jobs) {
        return false;
      }

      const rest = pathname.slice(`${LIBRARY_API_ROUTES.jobs}/`.length);
      const segments = rest.split('/');
      const jobId = decodePathSegment(segments[0] ?? '', 'job ID');
      const prep = deps.getPrepOrchestrator?.();
      const queue = prep?.ownsJob(jobId) ? prep : parseQueue;

      if (segments.length === 1) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return true;
        }
        const snapshot = queue.getJobSnapshot(jobId);
        respond.sendJson(res, 200, snapshot, { headOnly });
        return true;
      }

      if (segments.length === 2) {
        const action = segments[1]!;

        if (action === 'events') {
          if (method !== 'GET') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const snapshot = queue.getJobSnapshot(jobId);
          sseHub.subscribe(jobId, req, res, snapshot.job);
          return true;
        }

        if (action === 'retry') {
          if (method !== 'POST') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const hasBody =
            (typeof req.headers['content-type'] === 'string' &&
              req.headers['content-type'].trim().length > 0) ||
            (typeof req.headers['content-length'] === 'string' &&
              Number(req.headers['content-length']) > 0) ||
            (typeof req.headers['transfer-encoding'] === 'string' &&
              req.headers['transfer-encoding'].trim().length > 0);
          let overrideOcrEngine: OcrEngineKind | undefined;
          if (hasBody) {
            const body = (await readJsonBody(req)) as RetryJobRequest;
            if (body.overrideOcrEngine !== undefined) {
              if (
                typeof body.overrideOcrEngine !== 'string' ||
                !(OCR_ENGINES as readonly string[]).includes(
                  body.overrideOcrEngine,
                )
              ) {
                throw new LibraryServiceError({
                  statusCode: 400,
                  code: 'VALIDATION_ERROR',
                  message: `Invalid overrideOcrEngine "${String(body.overrideOcrEngine)}". Expected one of: ${OCR_ENGINES.join(', ')}.`,
                });
              }
              overrideOcrEngine = body.overrideOcrEngine;
            }
          }
          const retried = queue.retryJob(
            jobId,
            overrideOcrEngine ? { overrideOcrEngine } : undefined,
          );
          respond.sendJson(res, 200, retried);
          return true;
        }

        if (action === 'cancel') {
          if (method !== 'POST') {
            sendMethodNotAllowed(res, method, pathname, headOnly);
            return true;
          }
          const canceled = queue.cancelJob(jobId);
          respond.sendJson(res, 200, canceled);
          return true;
        }
      }
    }

    return false;
  };
}
