import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  RegionCropResponse,
  RegionVisualQueryRequest,
  NormalizedRegionBox,
  BookQaLanguage,
  GatewayStreamEvent,
} from '@qiandu/shared';
import type { BookService } from '../library/book-service.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { rasterizePdfPage, readPngDimensions } from '../ocr/pdf-rasterizer.ts';
import { createCognitiveAiGate } from '../cognitive/cognitive-ai-gate.ts';
import {
  buildRegionVisualQueryPrompt,
  DEFAULT_REGION_VISUAL_QUESTION,
} from '../cognitive/wave3-prompts.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import { invalid } from '../retrieval/service-config.ts';

const DPI = 200;
function fraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}
export function validateRegionCropInput(
  raw: unknown,
  pageCount: number,
): RegionVisualQueryRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    invalid('Invalid region request.');
  const { physicalPage, regionBox, cropImagePath, prompt } = raw as Record<
    string,
    unknown
  >;
  if (
    typeof physicalPage !== 'number' ||
    !Number.isInteger(physicalPage) ||
    physicalPage < 1 ||
    physicalPage > pageCount
  )
    invalid('physicalPage is outside this book.');
  if (!regionBox || typeof regionBox !== 'object' || Array.isArray(regionBox))
    invalid('Invalid regionBox.');
  const { x, y, w, h } = regionBox as Record<string, unknown>;
  if (
    !fraction(x) ||
    !fraction(y) ||
    !fraction(w) ||
    !fraction(h) ||
    x >= 1 ||
    y >= 1 ||
    w < 0.01 ||
    h < 0.01 ||
    x + w > 1.0001 ||
    y + h > 1.0001
  )
    invalid('regionBox is outside the original page bounds.');
  if (
    prompt !== undefined &&
    (typeof prompt !== 'string' || prompt.length > 4000)
  )
    invalid('Invalid question.');
  if (cropImagePath !== undefined && typeof cropImagePath !== 'string')
    invalid('Invalid cropImagePath.');
  return { physicalPage, regionBox: { x, y, w, h }, cropImagePath, prompt };
}

function pixels(
  regionBox: NormalizedRegionBox,
  widthPt: number,
  heightPt: number,
) {
  const width = Math.round((widthPt * DPI) / 72);
  const height = Math.round((heightPt * DPI) / 72);
  if (
    width < 1 ||
    height < 1 ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height)
  )
    invalid('Invalid page size.');
  const x = Math.min(width - 1, Math.round(regionBox.x * width));
  const y = Math.min(height - 1, Math.round(regionBox.y * height));
  return {
    x,
    y,
    width: Math.min(width - x, Math.max(1, Math.round(regionBox.w * width))),
    height: Math.min(height - y, Math.max(1, Math.round(regionBox.h * height))),
  };
}

export function cropUrl(bookId: string, file: string) {
  return (
    '/v1/books/' +
    encodeURIComponent(bookId) +
    '/crops/' +
    encodeURIComponent(file)
  );
}

export function createRegionCropService(options: {
  db: DatabaseSync;
  books: BookService;
  dataDir: DataDirLayout;
  gateway: ModelGatewayService;
  appRoot: string;
  pdftoppmPath?: string;
  promptsDir?: string;
  rasterize?: typeof rasterizePdfPage;
  logger: { warn(message: string): void };
}) {
  const { db, dataDir, books, gateway } = options;
  const gate = createCognitiveAiGate(db);
  const rasterize = options.rasterize ?? rasterizePdfPage;
  const stopping = new AbortController();
  const pending = new Set<Promise<unknown>>();
  async function track<T>(work: Promise<T>) {
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  }
  async function shutdown() {
    stopping.abort();
    await Promise.allSettled(pending);
  }

  function target(bookId: string, file: string) {
    if (
      !/^[a-zA-Z0-9_-]+\.png$/.test(file) ||
      !/^[-\w.]+$/.test(bookId) ||
      bookId === '.' ||
      bookId === '..'
    )
      invalid('Invalid crop filename.');
    const root = dataDir.resolveRelative('derived', 'crops').absolutePath;
    const folder = resolve(root, bookId);
    const path = dataDir.resolveRelative('derived', 'crops', bookId, file);
    if (
      dirname(folder) !== root ||
      dirname(path.absolutePath) !== folder ||
      [root, folder, path.absolutePath].some((part) =>
        lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink(),
      )
    )
      invalid('Invalid crop path.');
    return path;
  }

  function plan(bookId: string, raw: unknown) {
    const req = validateRegionCropInput(raw, books.getBook(bookId).pageCount);
    const { x, y, w, h } = req.regionBox;
    const key = [
      bookId,
      req.physicalPage,
      ...[x, y, w, h].map((n) => n.toFixed(4)),
    ];
    const cropId = createHash('sha256')
      .update(JSON.stringify(key))
      .digest('hex')
      .slice(0, 32);
    const file = cropId + '.png';
    const path = target(bookId, file);
    if (
      req.cropImagePath !== undefined &&
      req.cropImagePath !== path.relativePath
    )
      invalid('cropImagePath does not match the selected page and region.');
    return { req, cropId, file, path };
  }

  function requireFile(bookId: string, file: string) {
    books.getBook(bookId);
    const { absolutePath } = target(bookId, file);
    if (!lstatSync(absolutePath, { throwIfNoEntry: false })?.isFile())
      throw new ModelServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: 'Crop not found.',
      });
    return absolutePath;
  }

  function read(bookId: string, file: string) {
    return readFileSync(requireFile(bookId, file));
  }

  async function create(
    bookId: string,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<RegionCropResponse> {
    signal = signal
      ? AbortSignal.any([signal, stopping.signal])
      : stopping.signal;
    signal.throwIfAborted();
    const { req, cropId, file, path } = plan(bookId, raw);
    const { physicalPage, regionBox } = req;
    if (!lstatSync(path.absolutePath, { throwIfNoEntry: false })?.isFile()) {
      const page = db
        .prepare(
          `SELECT width, height FROM book_pages WHERE book_id=? AND physical_page=?
           AND width>0 AND height>0 ORDER BY layer_type='native' DESC LIMIT 1`,
        )
        .get(bookId, physicalPage);
      if (!page) invalid('Page dimensions unavailable.');
      const crop = pixels(regionBox, Number(page.width), Number(page.height));
      const pdfPath = books.resolveActiveBookPdfPath(bookId).absolutePath;
      const rendered = await track(
        rasterize({
          pdfPath,
          pageNumber: physicalPage,
          dpi: DPI,
          crop,
          signal,
          appRoot: options.appRoot,
          pdftoppmPath: options.pdftoppmPath,
          tempDir: dataDir.resolveRelative('derived', 'crop-tmp').absolutePath,
        }),
      );
      signal.throwIfAborted();
      // Recheck after Poppler exits. A purge must never recreate a deleted book's directory.
      books.getBook(bookId);
      target(bookId, file);
      readPngDimensions(rendered.pngBytes);
      mkdirSync(dirname(path.absolutePath), { recursive: true });
      const temp = path.absolutePath + '.' + randomUUID();
      try {
        writeFileSync(temp, rendered.pngBytes, { flag: 'wx' });
        renameSync(temp, path.absolutePath);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    const { width, height } = readPngDimensions(
      readFileSync(path.absolutePath),
    );
    return {
      cropId,
      cropImagePath: path.relativePath,
      cropImageUrl: cropUrl(bookId, file),
      widthPx: width,
      heightPx: height,
    };
  }

  function removeUnused(bookId: string, relativePath: string) {
    const file = relativePath.split('/').at(-1)!;
    if (!/^[\w-]+\.png$/.test(file)) return;
    try {
      const path = target(bookId, file);
      if (path.relativePath !== relativePath) return;
      const referenced = db
        .prepare(
          'SELECT 1 FROM notes WHERE book_id=? AND crop_image_path=? LIMIT 1',
        )
        .get(bookId, relativePath);
      if (!referenced) rmSync(path.absolutePath, { force: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      options.logger.warn(
        `Unable to remove unused region crop for ${bookId}: ${detail}`,
      );
    }
  }

  async function query(
    bookId: string,
    raw: unknown,
    signal: AbortSignal,
    onEvent: (event: GatewayStreamEvent) => void,
  ) {
    signal = AbortSignal.any([signal, stopping.signal]);
    signal.throwIfAborted();
    const req = validateRegionCropInput(raw, books.getBook(bookId).pageCount);
    const requestId = randomUUID();
    gate.assertBookAiAllowed(bookId, requestId);
    const selection = {
      requestId,
      taskType: 'chat' as const,
      requiresVision: true,
    };
    try {
      gateway.resolver.resolveModelForTask(selection);
    } catch (error) {
      if (
        !(error instanceof ModelServiceError) ||
        error.code !== 'MODEL_UNAVAILABLE'
      )
        throw error;
      throw new ModelServiceError({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        category: 'model_unavailable',
        reason: 'vision_required',
        message:
          '当前对话模型不支持图片识别，请在模型设置中选用支持视觉输入的模型。',
        canSwitchModel: true,
      });
    }
    const { cropId } = await create(bookId, req, signal);
    gate.assertBookAiAllowed(bookId, requestId);
    const { physicalPage } = req;
    const page = db
      .prepare(
        `SELECT b.title, b.qa_language, substr(p.canonical_text, 1, 4000) AS context,
          (SELECT title FROM book_chapters c WHERE c.book_id=b.id
           AND p.physical_page BETWEEN c.start_physical_page AND c.end_physical_page
           ORDER BY level DESC, chapter_index DESC LIMIT 1) AS chapter
         FROM books b JOIN book_pages p ON p.book_id=b.id
         WHERE b.id=? AND p.physical_page=? AND b.deleted_at IS NULL
         ORDER BY p.has_native_text DESC, length(p.canonical_text) DESC LIMIT 1`,
      )
      .get(bookId, physicalPage) as
      | {
          title: string;
          qa_language: BookQaLanguage;
          context: string;
          chapter: string | null;
        }
      | undefined;
    if (!page) invalid('Page unavailable.');
    const text = buildRegionVisualQueryPrompt(
      options.appRoot,
      {
        bookTitle: page.title,
        chapterTitle: page.chapter,
        physicalPage,
        pageContextText: page.context,
        qaLanguage: page.qa_language,
        question: req.prompt?.trim() || DEFAULT_REGION_VISUAL_QUESTION,
      },
      options.promptsDir,
    );
    const image = read(bookId, cropId + '.png');
    return track(
      gateway.invoke(
        {
          ...selection,
          bookId,
          stream: true,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text },
                {
                  type: 'image',
                  mimeType: 'image/png',
                  dataBase64: image.toString('base64'),
                },
              ],
            },
          ],
        },
        { signal, onEvent, ephemeral: true, subTask: 'region-visual-query.v1' },
      ),
    );
  }
  return { create, read, requireFile, removeUnused, query, shutdown };
}
export type RegionCropService = ReturnType<typeof createRegionCropService>;
