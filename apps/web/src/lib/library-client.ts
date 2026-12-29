import {
  LIBRARY_API_ROUTES,
  buildBookChaptersReclassifyRoute,
  buildBookChaptersMergeRoute,
  buildBookChaptersRedetectRoute,
  buildBookChaptersRoute,
  buildBookCropMarginsRecomputeRoute,
  buildBookPagesRoute,
  buildBookPageBlocksRoute,
  buildBookMediaAssetsRoute,
  type BookMediaAssetsResponse,
  type GetBookPageBlocksResponse,
  buildBookRestoreRoute,
  buildBookTrashRoute,
  buildBookRoute,
  buildJobCancelRoute,
  buildJobEventsRoute,
  buildJobRetryRoute,
  buildJobRoute,
  isTerminalJobStatus,
  type ApiErrorBody,
  type BookChaptersResponse,
  type BookDetailResponse,
  type BookPagesResponse,
  type BookSummary,
  type BooksListResponse,
  type JobResponse,
  type ParseJobSsePayload,
  type ParseJobSummary,
  type ClearTrashRequest,
  type ClearTrashResponse,
  type PrepStrategy,
  type PurgeExpiredBooksResponse,
  type ReadingMode,
  type ReclassifyChaptersResponse,
  type RecomputeBookCropMarginsResponse,
  type RedetectChaptersRequest,
  type RedetectChaptersResponse,
  type MergeChaptersRequest,
  type MergeChaptersResponse,
  type ReflectiveSubGenre,
  type RestoreBookResponse,
  type SoftDeleteBookResponse,
  type TextLayerType,
  type UpdateBookMetadataRequest,
  type UploadBookResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

export type ImportWizardStep =
  | 'select_file'
  | 'select_mode'
  | 'outbound_auth'
  | 'parse_progress'
  | 'sub_genre'
  | 'reading_goal';

/**
 * Returns the exact D28 import wizard step sequence:
 * 选文件 → 选模式 → 按书确认原文外发授权 → 解析进度 → (仅体悟类)子体裁推断确认 → 阅读目标
 */
export function getImportWizardSteps(
  readingMode: ReadingMode,
): readonly ImportWizardStep[] {
  if (readingMode === 'reflective') {
    return [
      'select_file',
      'select_mode',
      'outbound_auth',
      'parse_progress',
      'sub_genre',
      'reading_goal',
    ];
  }
  return [
    'select_file',
    'select_mode',
    'outbound_auth',
    'parse_progress',
    'reading_goal',
  ];
}

export function validateClientBookFile(file: {
  readonly name: string;
  readonly type?: string;
  readonly size: number;
}): string | null {
  if (file.size <= 0) {
    return '所选文件为空，请选择有效的 PDF 或 EPUB 文件。';
  }
  const lowerName = file.name.trim().toLowerCase();
  const hasPdfExt = lowerName.endsWith('.pdf');
  const hasEpubExt = lowerName.endsWith('.epub');
  const normalizedType = file.type?.split(';')[0]?.trim().toLowerCase() ?? '';

  if (hasPdfExt) {
    const allowedPdf =
      normalizedType === '' ||
      normalizedType === 'application/pdf' ||
      normalizedType === 'application/x-pdf' ||
      normalizedType === 'application/octet-stream';
    return allowedPdf ? null : 'PDF 文件 MIME 类型异常，请重新选择。';
  }
  if (hasEpubExt) {
    const allowedEpub =
      normalizedType === '' ||
      normalizedType === 'application/epub+zip' ||
      normalizedType === 'application/zip' ||
      normalizedType === 'application/x-zip-compressed' ||
      normalizedType === 'application/octet-stream';
    return allowedEpub ? null : 'EPUB 文件 MIME 类型异常，请重新选择。';
  }
  return '潜读仅支持 PDF（.pdf）或 EPUB（.epub）文件，请重新选择。';
}

export function validateClientPdfFile(file: {
  readonly name: string;
  readonly type?: string;
  readonly size: number;
}): string | null {
  if (file.size <= 0) {
    return '所选文件为空，请选择有效的 PDF 文件。';
  }
  const lowerName = file.name.trim().toLowerCase();
  const hasPdfExt = lowerName.endsWith('.pdf');
  const normalizedType = file.type?.split(';')[0]?.trim().toLowerCase() ?? '';
  const hasAllowedType =
    normalizedType === '' ||
    normalizedType === 'application/pdf' ||
    normalizedType === 'application/x-pdf' ||
    normalizedType === 'application/octet-stream';

  if (!hasPdfExt || !hasAllowedType) {
    return '潜读仅支持 PDF 文件（.pdf），请重新选择。';
  }
  return null;
}

export function inferReflectiveSubGenre(
  title: string,
  chapterTitles: readonly string[],
): ReflectiveSubGenre {
  const haystack = `${title} ${chapterTitles.join(' ')}`.toLowerCase();

  if (/(回忆录|自传|往事|memoir|autobiography)/.test(haystack)) {
    return 'memoir';
  }
  if (
    /(传记|小传|年谱|传(?:\s|$|[（(：:])|biography|\blife of\b)/.test(haystack)
  ) {
    return 'biography';
  }
  if (
    /(哲学|存在|伦理|形而上|沉思|思想录|philosophy|ethics|meditations|ontology|epistemology)/.test(
      haystack,
    )
  ) {
    return 'philosophy';
  }
  if (
    /(小说|散文|诗集|文学|剧作|novel|poems|poetry|fiction|essays|stories)/.test(
      haystack,
    )
  ) {
    return 'literature';
  }
  return 'undecided';
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LibraryClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly capabilities?: CapabilitiesClient;
}

interface UploadPdfClientInput {
  readonly file: Blob;
  readonly filename: string;
  readonly title?: string;
  readonly readingMode: ReadingMode;
  readonly prepStrategy?: PrepStrategy;
  readonly allowOutboundContent: boolean;
  readonly subGenre?: ReflectiveSubGenre;
  readonly readingGoal?: string | null;
  readonly signal?: AbortSignal;
}

export function createLibraryClient(options?: LibraryClientOptions) {
  const fetchImpl: FetchLike =
    options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const capabilities = options?.capabilities ?? capabilitiesClient;

  async function parseErrorResponse(response: Response): Promise<never> {
    if (response.status === 401) {
      capabilities.invalidate();
    }

    let parsed: ApiErrorBody | null;
    try {
      parsed = (await response.json()) as ApiErrorBody;
    } catch {
      parsed = null;
    }

    if (parsed && parsed.error) {
      throw new ApiClientError({
        status: response.status,
        code: parsed.error.code,
        category: parsed.error.category,
        message: parsed.error.message,
        retryable: parsed.error.retryable,
        retryAfterSeconds: parsed.error.retryAfterSeconds,
        lockedUntil: parsed.error.lockedUntil,
        reason: parsed.error.reason,
      });
    }

    throw new ApiClientError({
      status: response.status,
      message: `Request failed with HTTP ${response.status}`,
    });
  }

  async function requestJson<T>(
    url: string,
    init?: {
      readonly method?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    let serializedBody: string | undefined;
    if (init?.body !== undefined) {
      headers['content-type'] = 'application/json';
      serializedBody = JSON.stringify(init.body);
    }

    const response = await fetchImpl(url, {
      method: init?.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      body: serializedBody,
      signal: init?.signal,
    });

    if (!response.ok) {
      await parseErrorResponse(response);
    }
    return (await response.json()) as T;
  }

  return {
    requestJson,
    listBooks(listOptions?: {
      readonly includeDeleted?: boolean;
      readonly signal?: AbortSignal;
    }): Promise<BooksListResponse> {
      const url = listOptions?.includeDeleted
        ? `${LIBRARY_API_ROUTES.books}?includeDeleted=true`
        : LIBRARY_API_ROUTES.books;
      return requestJson<BooksListResponse>(url, {
        signal: listOptions?.signal,
      });
    },

    listTrash(signal?: AbortSignal): Promise<BooksListResponse> {
      return requestJson<BooksListResponse>(LIBRARY_API_ROUTES.booksTrash, {
        signal,
      });
    },

    permanentlyDeleteTrashBook(
      bookId: string,
    ): Promise<PurgeExpiredBooksResponse> {
      return requestJson<PurgeExpiredBooksResponse>(
        buildBookTrashRoute(bookId),
        { method: 'DELETE' },
      );
    },

    clearTrash(snapshot: ClearTrashRequest): Promise<ClearTrashResponse> {
      return requestJson<ClearTrashResponse>(LIBRARY_API_ROUTES.booksTrash, {
        method: 'DELETE',
        body: snapshot,
      });
    },

    getBookDetail(
      bookId: string,
      signal?: AbortSignal,
    ): Promise<BookDetailResponse> {
      return requestJson<BookDetailResponse>(buildBookRoute(bookId), {
        signal,
      });
    },

    getBookPageBlocks(
      bookId: string,
      from: number,
      to: number,
      signal?: AbortSignal,
    ) {
      return requestJson<GetBookPageBlocksResponse>(
        buildBookPageBlocksRoute(bookId, { from, to }),
        { signal },
      );
    },

    getBookMediaAssets(
      bookId: string,
      range?: { readonly from?: number; readonly to?: number },
      signal?: AbortSignal,
    ): Promise<BookMediaAssetsResponse> {
      return requestJson<BookMediaAssetsResponse>(
        buildBookMediaAssetsRoute(bookId, range),
        { signal },
      );
    },

    getBookPages(
      bookId: string,
      layer: TextLayerType = 'native',
      signal?: AbortSignal,
    ): Promise<BookPagesResponse> {
      return requestJson<BookPagesResponse>(
        buildBookPagesRoute(bookId, layer),
        { signal },
      );
    },

    getBookChapters(
      bookId: string,
      signal?: AbortSignal,
    ): Promise<BookChaptersResponse> {
      return requestJson<BookChaptersResponse>(buildBookChaptersRoute(bookId), {
        signal,
      });
    },

    redetectBookChapters(
      bookId: string,
      request?: RedetectChaptersRequest,
      signal?: AbortSignal,
    ): Promise<RedetectChaptersResponse> {
      return requestJson<RedetectChaptersResponse>(
        buildBookChaptersRedetectRoute(bookId),
        {
          method: 'POST',
          body: request ?? {},
          signal,
        },
      );
    },

    reclassifyBookChapters(
      bookId: string,
      signal?: AbortSignal,
    ): Promise<ReclassifyChaptersResponse> {
      return requestJson<ReclassifyChaptersResponse>(
        buildBookChaptersReclassifyRoute(bookId),
        {
          method: 'POST',
          signal,
        },
      );
    },

    mergeBookChapters(
      bookId: string,
      request: MergeChaptersRequest,
      signal?: AbortSignal,
    ): Promise<MergeChaptersResponse> {
      return requestJson<MergeChaptersResponse>(
        buildBookChaptersMergeRoute(bookId),
        {
          method: 'POST',
          body: request,
          signal,
        },
      );
    },

    recomputeBookCropMargins(
      bookId: string,
      signal?: AbortSignal,
    ): Promise<RecomputeBookCropMarginsResponse> {
      return requestJson<RecomputeBookCropMarginsResponse>(
        buildBookCropMarginsRecomputeRoute(bookId),
        {
          method: 'POST',
          signal,
        },
      );
    },

    async uploadPdf(input: UploadPdfClientInput): Promise<UploadBookResponse> {
      const form = new FormData();
      form.append('file', input.file, input.filename);
      if (input.title !== undefined && input.title.trim().length > 0) {
        form.append('title', input.title.trim());
      }
      form.append('readingMode', input.readingMode);
      if (input.readingMode === 'cognitive' && input.prepStrategy) {
        form.append('prepStrategy', input.prepStrategy);
      }
      form.append('allowOutboundContent', String(input.allowOutboundContent));
      if (input.subGenre !== undefined) {
        form.append('subGenre', input.subGenre);
      }
      if (input.readingGoal !== undefined && input.readingGoal !== null) {
        form.append('readingGoal', input.readingGoal);
      }

      const response = await fetchImpl(LIBRARY_API_ROUTES.booksUpload, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        body: form,
        signal: input.signal,
      });

      if (!response.ok) {
        await parseErrorResponse(response);
      }
      const uploaded = (await response.json()) as UploadBookResponse;
      if (uploaded.restoredFromTrash) {
        capabilities.invalidate();
      }
      return uploaded;
    },

    async updateBookMetadata(
      bookId: string,
      patch: UpdateBookMetadataRequest,
      signal?: AbortSignal,
    ): Promise<BookSummary> {
      const res = await requestJson<{ readonly book: BookSummary }>(
        buildBookRoute(bookId),
        {
          method: 'PATCH',
          body: patch,
          signal,
        },
      );
      if (
        patch.allowOutboundContent !== undefined ||
        patch.readingMode !== undefined
      ) {
        capabilities.invalidate();
      }
      return res.book;
    },

    softDeleteBook(bookId: string): Promise<SoftDeleteBookResponse> {
      return requestJson<SoftDeleteBookResponse>(buildBookRoute(bookId), {
        method: 'DELETE',
      });
    },

    restoreBook(bookId: string): Promise<RestoreBookResponse> {
      return requestJson<RestoreBookResponse>(buildBookRestoreRoute(bookId), {
        method: 'POST',
      });
    },

    purgeExpiredBooks(): Promise<PurgeExpiredBooksResponse> {
      return requestJson<PurgeExpiredBooksResponse>(
        LIBRARY_API_ROUTES.booksPurgeExpired,
        { method: 'POST' },
      );
    },

    getJob(jobId: string, signal?: AbortSignal): Promise<JobResponse> {
      return requestJson<JobResponse>(buildJobRoute(jobId), { signal });
    },

    retryJob(
      jobId: string,
      signal?: AbortSignal,
      options?: { readonly overrideOcrEngine?: string },
    ): Promise<JobResponse> {
      return requestJson<JobResponse>(buildJobRetryRoute(jobId), {
        method: 'POST',
        ...(options?.overrideOcrEngine
          ? { body: { overrideOcrEngine: options.overrideOcrEngine } }
          : {}),
        signal,
      });
    },

    cancelJob(jobId: string, signal?: AbortSignal): Promise<JobResponse> {
      return requestJson<JobResponse>(buildJobCancelRoute(jobId), {
        method: 'POST',
        signal,
      });
    },

    async streamJobEvents(
      jobId: string,
      streamOptions: {
        readonly onEvent: (payload: ParseJobSsePayload) => void;
        readonly signal?: AbortSignal;
        readonly maxReconnects?: number;
        readonly reconnectBaseDelayMs?: number;
      },
    ): Promise<ParseJobSummary | null> {
      const maxReconnects = Math.max(0, streamOptions.maxReconnects ?? 3);
      const reconnectBaseDelayMs = Math.max(
        0,
        streamOptions.reconnectBaseDelayMs ?? 250,
      );
      const signal = streamOptions.signal;
      let lastJob: ParseJobSummary | null = null;

      for (let attempt = 0; attempt <= maxReconnects; attempt += 1) {
        if (signal?.aborted) {
          return lastJob;
        }

        let response: Response;
        try {
          response = await fetchImpl(buildJobEventsRoute(jobId), {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'text/event-stream' },
            signal,
          });
        } catch (error) {
          if (signal?.aborted) {
            return lastJob;
          }
          if (attempt < maxReconnects) {
            const delayMs = Math.min(2000, reconnectBaseDelayMs * 2 ** attempt);
            const shouldContinue = await sleepWithAbort(delayMs, signal);
            if (!shouldContinue) {
              return lastJob;
            }
            continue;
          }
          throw error;
        }

        if (!response.ok) {
          const isRetryableHttp =
            response.status === 429 || response.status >= 500;
          if (isRetryableHttp && attempt < maxReconnects && !signal?.aborted) {
            const delayMs = Math.min(2000, reconnectBaseDelayMs * 2 ** attempt);
            const shouldContinue = await sleepWithAbort(delayMs, signal);
            if (!shouldContinue) {
              return lastJob;
            }
            continue;
          }
          await parseErrorResponse(response);
        }

        if (!response.body) {
          return lastJob;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const onAbort = () => {
          void reader.cancel().catch(() => undefined);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        try {
          while (!signal?.aborted) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder
              .decode(value, { stream: true })
              .replaceAll('\r\n', '\n');

            while (true) {
              const sepIndex = buffer.indexOf('\n\n');
              if (sepIndex === -1) {
                break;
              }
              const rawBlock = buffer.slice(0, sepIndex);
              buffer = buffer.slice(sepIndex + 2);

              const dataLines: string[] = [];
              for (const line of rawBlock.split('\n')) {
                if (line.startsWith('data:')) {
                  dataLines.push(line.slice('data:'.length).trim());
                }
              }
              if (dataLines.length > 0) {
                const payload = JSON.parse(
                  dataLines.join('\n'),
                ) as ParseJobSsePayload;
                lastJob = payload.job;
                streamOptions.onEvent(payload);
                if (signal?.aborted) {
                  break;
                }
              }
            }
          }
        } catch (error) {
          if (signal?.aborted) {
            return lastJob;
          }
          if (attempt >= maxReconnects) {
            throw error;
          }
        } finally {
          signal?.removeEventListener('abort', onAbort);
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }

        if (signal?.aborted) {
          return lastJob;
        }
        if (lastJob !== null && isTerminalJobStatus(lastJob.status)) {
          return lastJob;
        }
        if (attempt < maxReconnects) {
          const delayMs = Math.min(2000, reconnectBaseDelayMs * 2 ** attempt);
          const shouldContinue = await sleepWithAbort(delayMs, signal);
          if (!shouldContinue) {
            return lastJob;
          }
        }
      }

      return lastJob;
    },
  };
}

export type LibraryClient = ReturnType<typeof createLibraryClient>;

export const libraryClient = createLibraryClient();
