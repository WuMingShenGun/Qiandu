import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  SOFT_DELETE_RETENTION_MS,
  buildBookOcrRoute,
  buildBookPagesRoute,
  buildBookRoute,
  buildJobCancelRoute,
  buildJobEventsRoute,
  buildJobRetryRoute,
  createManualClock,
  type ApiErrorBody,
  type BookDetailResponse,
  type BookPagesResponse,
  type JobResponse,
  type ParseJobSsePayload,
  type PurgeExpiredBooksResponse,
  type TriggerBookOcrResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from '../../test/paddleocr-stub.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { OcrEngineError, type OcrEngine } from '../ocr/ocr-engine.ts';
import { createPaddleOcrAdapter } from '../ocr/paddleocr-adapter.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const stubServers: PaddleOcrStubServer[] = [];

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: () => resolveFn() };
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeUploadForm(
  bytes: Uint8Array,
  filename: string,
  extra?: { readonly allowOutboundContent?: boolean },
): FormData {
  const form = new FormData();
  form.append(
    'file',
    new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }),
    filename,
  );
  if (extra?.allowOutboundContent !== undefined) {
    form.append('allowOutboundContent', String(extra.allowOutboundContent));
  }
  return form;
}

async function waitForJobTerminalViaSse(
  baseUrl: string,
  jobId: string,
): Promise<ParseJobSsePayload['job']> {
  const response = await fetch(`${baseUrl}${buildJobEventsRoute(jobId)}`, {
    headers: { accept: 'text/event-stream' },
  });
  expect(response.status).toBe(200);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastJob: ParseJobSsePayload['job'] | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    while (true) {
      const sep = buffer.indexOf('\n\n');
      if (sep === -1) {
        break;
      }
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice('data:'.length).trim());
        }
      }
      if (dataLines.length > 0) {
        const parsed = JSON.parse(dataLines.join('\n')) as ParseJobSsePayload;
        lastJob = parsed.job;
      }
    }
  }

  expect(lastJob).not.toBeNull();
  return lastJob!;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()?.stop();
  }
  while (stubServers.length > 0) {
    await stubServers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('end-to-end scanned-page OCR, segregated dual text layers, graceful degradation, re-OCR & checkpoint resumption', () => {
  it('auto-rasterizes scanned pages via real pdftoppm, stores strictly segregated native & ocr layers with aligned wordBoxes, cleans ocr-tmp, and purges with zero residue', async () => {
    const dataDir = makeTempDir('qiandu-ocr-e2e-data-');
    const clock = createManualClock('2026-12-14T20:00:00.000Z');
    const apiKey = 'e2e-paddle-secret-5566';

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit(sub) {
        const pageTag = sub.filename ?? `sub-${sub.index}`;
        return {
          pollStatuses: ['pending', 'running', 'done'],
          resultPayload: {
            ocrResults: [
              {
                prunedResult: {
                  rec_texts: [`Scanned ${pageTag} alpha`, '第二段文字'],
                  rec_scores: [0.99, 0.97],
                  text_word: [
                    ['Scanned', pageTag, 'alpha'],
                    ['第二段', '文字'],
                  ],
                  text_word_region: [
                    [
                      [
                        [30, 40],
                        [110, 40],
                        [110, 64],
                        [30, 64],
                      ],
                      [
                        [120, 40],
                        [210, 40],
                        [210, 64],
                        [120, 64],
                      ],
                      [
                        [220, 40],
                        [280, 40],
                        [280, 64],
                        [220, 64],
                      ],
                    ],
                    [
                      [
                        [30, 180],
                        [120, 180],
                        [120, 204],
                        [30, 204],
                      ],
                      [
                        [124, 180],
                        [190, 180],
                        [190, 204],
                        [124, 204],
                      ],
                    ],
                  ],
                },
              },
            ],
          },
        };
      },
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: makeTempDir('qiandu-ocr-e2e-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Configure PaddleOCR
    const cfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey,
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // Build a mixed 3-page PDF: Page 1 = native text, Page 2 = scanned image, Page 3 = scanned image.
    const mixedPdf = buildValidPdfFixture({
      pages: [
        {
          width: 288,
          height: 216,
          lines: [
            { text: 'Native text on page one.', x: 18, y: 180, fontSize: 12 },
          ],
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 20, height: 20 },
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 20, height: 20 },
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(mixedPdf, 'mixed-scanned.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    const jobId = uploaded.job!.id;

    const finalJob = await waitForJobTerminalViaSse(url, jobId);
    expect(finalJob.status).toBe('succeeded');

    // Only scanned pages 2 and 3 were rasterized and sent to PaddleOCR (page 1 had native text!).
    expect(stub.submissions).toHaveLength(2);
    expect(stub.submissions.map((s) => s.filename)).toEqual([
      'page-2.png',
      'page-3.png',
    ]);
    expect(stub.submissions.every((s) => s.isPngHeader)).toBe(true);

    // Temp rasterized PNG directory must be cleaned up!
    const ocrTmpDir = join(dataDir, 'derived', bookId, 'ocr-tmp');
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }

    // Native layer MUST contain ONLY native extraction (zero OCR text or wordBoxes mixed in!).
    const nativeRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(nativeRes.layerType).toBe('native');
    expect(nativeRes.pages).toHaveLength(3);
    expect(nativeRes.pages[0]!.hasNativeText).toBe(true);
    expect(nativeRes.pages[0]!.canonicalText).toBe('Native text on page one.');
    expect(nativeRes.pages[0]!.wordBoxes).toBeUndefined();
    expect(nativeRes.pages[1]!.hasNativeText).toBe(false);
    expect(nativeRes.pages[1]!.canonicalText).toBe('');
    expect(nativeRes.pages[1]!.wordBoxes).toBeUndefined();
    expect(nativeRes.pages[2]!.hasNativeText).toBe(false);
    expect(nativeRes.pages[2]!.canonicalText).toBe('');

    // OCR layer MUST contain ONLY OCR rows for pages 2 & 3 with strictly aligned wordBoxes!
    const ocrRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrRes.layerType).toBe('ocr');
    expect(ocrRes.pages.map((p) => p.physicalPage)).toEqual([2, 3]);

    for (const ocrPage of ocrRes.pages) {
      expect(ocrPage.layerType).toBe('ocr');
      expect(ocrPage.hasNativeText).toBe(false);
      expect(ocrPage.width).toBe(300);
      expect(ocrPage.height).toBe(450);
      expect(ocrPage.wordBoxes).toBeDefined();
      expect(ocrPage.wordBoxes!.length).toBe(5);
      for (const box of ocrPage.wordBoxes!) {
        expect(
          ocrPage.canonicalText.slice(box.startOffset, box.endOffset),
        ).toBe(box.text);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x).toBeLessThanOrEqual(1);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeLessThanOrEqual(1);
      }
    }
    expect(ocrRes.pages[0]!.canonicalText).toBe(
      'Scanned page-2.png alpha\n\n第二段文字',
    );

    // Hard purge cleans up books, book_pages, book_page_word_boxes, and ocr_job_targets with zero residue!
    await fetch(`${url}${buildBookRoute(bookId)}`, { method: 'DELETE' });
    clock.advanceBy(SOFT_DELETE_RETENTION_MS);
    const purgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksPurgeExpired}`,
      {
        method: 'POST',
      },
    );
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as PurgeExpiredBooksResponse;
    expect(purgeBody.purgedBookIds).toEqual([bookId]);
    expect(purgeBody.verifiedZeroResidue).toBe(true);
  });

  it('gracefully degrades scanned pages when OCR is unconfigured, disabled, unauthorized per-book, or AI is off, keeping book readable and recording structured skip reasons', async () => {
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'key-graceful-1111',
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-degrade-data-'),
      webDistDir: makeTempDir('qiandu-ocr-degrade-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T21:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    async function uploadAndAssertDegraded(
      tag: string,
      expectedReason: string,
      allowOutboundContent = true,
    ): Promise<void> {
      const pdf = buildValidPdfFixture({
        pages: [
          {
            width: 144,
            height: 216,
            lines: [],
            scannedImage: {
              width: 12,
              height: 12,
              rgb: [tag.charCodeAt(0) % 255, 220, 210],
            },
          },
        ],
      });
      const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
        method: 'POST',
        body: makeUploadForm(pdf, `${tag}.pdf`, { allowOutboundContent }),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as UploadBookResponse;
      const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
      expect(finalJob.status).toBe('succeeded');

      const detail = (await (
        await fetch(`${url}${buildBookRoute(uploaded.book.id)}`)
      ).json()) as BookDetailResponse;
      expect(detail.book.importStatus).toBe('readable');

      const nativePages = (await (
        await fetch(`${url}${buildBookPagesRoute(uploaded.book.id, 'native')}`)
      ).json()) as BookPagesResponse;
      expect(nativePages.pages[0]!.canonicalText).toBe('');
      expect(nativePages.pages[0]!.hasNativeText).toBe(false);

      const ocrPages = (await (
        await fetch(`${url}${buildBookPagesRoute(uploaded.book.id, 'ocr')}`)
      ).json()) as BookPagesResponse;
      expect(ocrPages.pages).toEqual([]);

      // Structured skip reason persisted in parse_checkpoints!
      const cp = server
        .getDatabase()!
        .db.prepare(
          `SELECT status, payload_json
           FROM parse_checkpoints
           WHERE book_id = ? AND stage = 'parse' AND item_key = 'ocr-page:1'`,
        )
        .get(uploaded.book.id) as { status: string; payload_json: string };
      expect(cp.status).toBe('completed');
      expect(JSON.parse(cp.payload_json)).toMatchObject({
        outcome: 'skipped',
        reason: expectedReason,
      });
    }

    // 1. provider_not_configured
    await uploadAndAssertDegraded('unconfigured', 'provider_not_configured');

    // Configure OCR now
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey: 'key-graceful-1111',
        pollIntervalMs: 20,
      }),
    });

    // 2. book_not_authorized
    await uploadAndAssertDegraded('book-denied', 'book_not_authorized', false);

    // 3. feature_disabled
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    await uploadAndAssertDegraded('feature-off', 'feature_disabled', true);

    // 4. ai_off
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });
    await uploadAndAssertDegraded('global-ai-off', 'ai_off', true);

    // Stub must NEVER have received a single outbound OCR request across all 4 degraded uploads!
    expect(stub.submissions).toHaveLength(0);
  });

  it('supports single-page and full-book on-demand re-OCR without modifying native rows, and resumes from checkpoint after mid-book OCR failure', async () => {
    let runVersion = 1;
    let failPage3Once = false;
    const submittedFilenames: string[] = [];

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'reocr-secret-3344',
      onSubmit(sub) {
        const fname = sub.filename ?? 'unknown.png';
        submittedFilenames.push(fname);
        if (failPage3Once && fname === 'page-3.png') {
          failPage3Once = false;
          return {
            submitStatusCode: 500,
            submitBody: {
              message:
                'Transient PaddleOCR failure on page 3 with reocr-secret-3344',
            },
          };
        }
        return {
          pollStatuses: ['pending', 'done'],
          resultPayload: {
            words: [
              { text: `Run${runVersion}`, bbox: [20, 30, 80, 24] },
              { text: fname, bbox: [110, 30, 120, 24] },
            ],
          },
        };
      },
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-reocr-data-'),
      webDistDir: makeTempDir('qiandu-reocr-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T22:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey: 'reocr-secret-3344',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });

    // 3-page PDF: Page 1 native, Page 2 scanned, Page 3 scanned
    const pdfBytes = buildValidPdfFixture({
      pages: [
        {
          width: 288,
          height: 216,
          lines: [
            { text: 'Untouchable native page 1.', x: 18, y: 180, fontSize: 12 },
          ],
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'reocr-book.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    expect((await waitForJobTerminalViaSse(url, uploaded.job!.id)).status).toBe(
      'succeeded',
    );

    // Snapshot native layer before any re-OCR
    const nativeBefore = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;

    // 1. Single-page on-demand re-OCR for page 2 ONLY
    runVersion = 2;
    submittedFilenames.length = 0;
    const singleRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [2] }),
    });
    expect(singleRes.status).toBe(202);
    const singleTriggered = (await singleRes.json()) as TriggerBookOcrResponse;
    expect(singleTriggered.targetPages).toEqual([2]);
    expect(singleTriggered.job.jobType).toBe('ocr');

    const singleDone = await waitForJobTerminalViaSse(
      url,
      singleTriggered.job.id,
    );
    expect(singleDone.status).toBe('succeeded');
    expect(submittedFilenames).toEqual(['page-2.png']);

    const ocrAfterSingle = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrAfterSingle.pages.map((p) => p.physicalPage)).toEqual([2, 3]);
    expect(ocrAfterSingle.pages[0]!.canonicalText).toBe('Run2 page-2.png');
    expect(ocrAfterSingle.pages[1]!.canonicalText).toBe('Run1 page-3.png');

    // 2. Full-book on-demand re-OCR with simulated failure on page 3 -> checkpoint resumption!
    runVersion = 3;
    failPage3Once = true;
    submittedFilenames.length = 0;
    const fullRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(fullRes.status).toBe(202);
    const fullTriggered = (await fullRes.json()) as TriggerBookOcrResponse;
    expect(fullTriggered.targetPages).toEqual([1, 2, 3]);

    const fullFailed = await waitForJobTerminalViaSse(
      url,
      fullTriggered.job.id,
    );
    expect(fullFailed.status).toBe('failed');
    expect(fullFailed.errorMessage).not.toContain('reocr-secret-3344');
    // Attempt 1 processed pages 1, 2, then failed on page 3.
    expect(submittedFilenames).toEqual([
      'page-1.png',
      'page-2.png',
      'page-3.png',
    ]);

    // Retry the failed OCR job -> MUST skip already-checkpointed pages 1 and 2, OCRing ONLY page 3!
    submittedFilenames.length = 0;
    const retryRes = await fetch(
      `${url}${buildJobRetryRoute(fullTriggered.job.id)}`,
      { method: 'POST' },
    );
    expect(retryRes.status).toBe(200);
    const retried = (await retryRes.json()) as JobResponse;
    expect(retried.job.attempt).toBe(2);

    const retryDone = await waitForJobTerminalViaSse(url, fullTriggered.job.id);
    expect(retryDone.status).toBe('succeeded');
    expect(submittedFilenames).toEqual(['page-3.png']);

    // All 3 pages now have Run3 OCR layer, while native layer is 100% UNCHANGED!
    const ocrAfterFull = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrAfterFull.pages.map((p) => p.physicalPage)).toEqual([1, 2, 3]);
    expect(ocrAfterFull.pages.map((p) => p.canonicalText)).toEqual([
      'Run3 page-1.png',
      'Run3 page-2.png',
      'Run3 page-3.png',
    ]);

    const nativeAfter = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(nativeAfter).toEqual(nativeBefore);

    // 3. On-demand re-OCR rejects cleanly when book outbound auth is disabled.
    await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowOutboundContent: false }),
    });
    const blockedReocr = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [2] }),
    });
    expect(blockedReocr.status).toBe(403);
  });

  it('resumes initial pdf_parse OCR from per-page checkpoint after mid-book PaddleOCR failure without re-OCRing completed pages', async () => {
    let failPage2Once = true;
    const ocrCalls: string[] = [];

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'parse-ocr-resume-key-7788',
      onSubmit(sub) {
        const fname = sub.filename ?? 'unknown.png';
        ocrCalls.push(fname);
        if (failPage2Once && fname === 'page-2.png') {
          failPage2Once = false;
          return {
            submitStatusCode: 500,
            submitBody: { message: 'Mid-book upstream 500 on page 2' },
          };
        }
        return {
          pollStatuses: ['done'],
          resultPayload: {
            words: [
              { text: 'Recovered', bbox: [10, 20, 90, 24] },
              { text: fname, bbox: [110, 20, 90, 24] },
            ],
          },
        };
      },
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-parse-ocr-resume-data-'),
      webDistDir: makeTempDir('qiandu-parse-ocr-resume-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T22:30:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey: 'parse-ocr-resume-key-7788',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });

    const scannedTwoPagePdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(scannedTwoPagePdf, 'scanned-resume.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    // Attempt 1 succeeds OCR on page 1, fails on page 2.
    const failedJob = await waitForJobTerminalViaSse(url, jobId);
    expect(failedJob.status).toBe('failed');
    expect(ocrCalls).toEqual(['page-1.png', 'page-2.png']);

    // Retry attempt 2 -> MUST NOT re-OCR page 1!
    ocrCalls.length = 0;
    const retryRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);
    const succeededJob = await waitForJobTerminalViaSse(url, jobId);
    expect(succeededJob.status).toBe('succeeded');
    expect(ocrCalls).toEqual(['page-2.png']);

    const ocrPages = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrPages.pages.map((p) => p.canonicalText)).toEqual([
      'Recovered page-1.png',
      'Recovered page-2.png',
    ]);
  });

  it('rejects concurrent POST /v1/books/:id/ocr with 409 SUBMISSION_CONFLICT while pdf_parse or another ocr job is active on the same book', async () => {
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'concurrency-guard-key-1122',
      onSubmit(sub) {
        return {
          pollStatuses: ['done'],
          resultPayload: {
            words: [{ text: sub.filename ?? 'ocr', bbox: [10, 20, 80, 24] }],
          },
        };
      },
    });
    stubServers.push(stub);

    let pauseEnabled = true;
    let paused = createDeferred();
    let gate = createDeferred();

    const resetGate = () => {
      pauseEnabled = true;
      paused = createDeferred();
      gate = createDeferred();
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-conflict-data-'),
      webDistDir: makeTempDir('qiandu-ocr-conflict-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T23:00:00.000Z'),
      parseQueueHooks: {
        async onBeforePage(ctx) {
          if (pauseEnabled && ctx.physicalPage === 1) {
            pauseEnabled = false;
            paused.resolve();
            const currentGate = gate;
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              ctx.signal.addEventListener('abort', onAbort, { once: true });
              void currentGate.promise.then(() => {
                ctx.signal.removeEventListener('abort', onAbort);
                resolve();
              });
            });
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey: 'concurrency-guard-key-1122',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });

    const twoPagePdf = buildValidPdfFixture({
      pages: [
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Page one', x: 18, y: 180 }],
        },
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Page two', x: 18, y: 180 }],
        },
      ],
    });

    // 1. Upload starts pdf_parse which populates pageCount=2, then pauses on page 1.
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(twoPagePdf, 'conflict-test.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    await paused.promise;

    const midParseDetail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(midParseDetail.book.pageCount).toBe(2);
    expect(midParseDetail.book.importStatus).toBe('parsing');

    // Concurrent OCR submission while pdf_parse is active MUST be rejected with 409 SUBMISSION_CONFLICT!
    const conflictDuringParse = await fetch(
      `${url}${buildBookOcrRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pages: [1] }),
      },
    );
    expect(conflictDuringParse.status).toBe(409);
    expect(
      ((await conflictDuringParse.json()) as ApiErrorBody).error.code,
    ).toBe('SUBMISSION_CONFLICT');

    // Let pdf_parse complete cleanly.
    gate.resolve();
    expect((await waitForJobTerminalViaSse(url, uploaded.job!.id)).status).toBe(
      'succeeded',
    );

    // 2. Now start an active OCR job paused on page 1; a second concurrent OCR request MUST get 409!
    resetGate();
    const firstOcrRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [1, 2] }),
    });
    expect(firstOcrRes.status).toBe(202);
    const firstOcr = (await firstOcrRes.json()) as TriggerBookOcrResponse;
    await paused.promise;

    const conflictDuringOcr = await fetch(
      `${url}${buildBookOcrRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pages: [1] }),
      },
    );
    expect(conflictDuringOcr.status).toBe(409);
    expect(((await conflictDuringOcr.json()) as ApiErrorBody).error.code).toBe(
      'SUBMISSION_CONFLICT',
    );

    gate.resolve();
    expect((await waitForJobTerminalViaSse(url, firstOcr.job.id)).status).toBe(
      'succeeded',
    );
  });

  it('never lets failed or canceled ocr jobs mutate a readable book import_status or updated_at', async () => {
    const clock = createManualClock('2026-12-14T23:30:00.000Z');
    let failOcr = false;

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'status-safety-key-3344',
      onSubmit() {
        if (failOcr) {
          return {
            submitStatusCode: 500,
            submitBody: { message: 'Simulated OCR failure' },
          };
        }
        return {
          pollStatuses: ['done'],
          resultPayload: {
            words: [{ text: 'OK', bbox: [10, 10, 40, 20] }],
          },
        };
      },
    });
    stubServers.push(stub);

    let pauseOcrPage = false;
    let ocrPaused = createDeferred();
    let ocrGate = createDeferred();

    const armOcrPause = () => {
      pauseOcrPage = true;
      ocrPaused = createDeferred();
      ocrGate = createDeferred();
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-status-data-'),
      webDistDir: makeTempDir('qiandu-ocr-status-web-'),
      authMode: 'none',
      clock,
      parseQueueHooks: {
        async onBeforePage(ctx) {
          if (pauseOcrPage && ctx.physicalPage === 1) {
            pauseOcrPage = false;
            ocrPaused.resolve();
            const currentGate = ocrGate;
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              ctx.signal.addEventListener('abort', onAbort, { once: true });
              void currentGate.promise.then(() => {
                ctx.signal.removeEventListener('abort', onAbort);
                resolve();
              });
            });
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey: 'status-safety-key-3344',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });

    const nativePdf = buildValidPdfFixture({
      pages: [
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Readable native page', x: 18, y: 180 }],
        },
      ],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(nativePdf, 'readable-book.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    expect((await waitForJobTerminalViaSse(url, uploaded.job!.id)).status).toBe(
      'succeeded',
    );

    const beforeDetail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(beforeDetail.book.importStatus).toBe('readable');
    const readableUpdatedAt = beforeDetail.book.updatedAt;

    // 1. Failed OCR job MUST leave books.import_status === 'readable' and books.updated_at untouched!
    clock.advanceBy(30_000);
    failOcr = true;
    const failOcrRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [1] }),
    });
    expect(failOcrRes.status).toBe(202);
    const failOcrTriggered =
      (await failOcrRes.json()) as TriggerBookOcrResponse;
    expect(
      (await waitForJobTerminalViaSse(url, failOcrTriggered.job.id)).status,
    ).toBe('failed');

    const afterFailDetail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(afterFailDetail.book.importStatus).toBe('readable');
    expect(afterFailDetail.book.updatedAt).toBe(readableUpdatedAt);

    // 2. Canceled OCR job MUST leave books.import_status === 'readable' and books.updated_at untouched!
    clock.advanceBy(30_000);
    failOcr = false;
    armOcrPause();
    const cancelOcrRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [1] }),
    });
    expect(cancelOcrRes.status).toBe(202);
    const cancelOcrTriggered =
      (await cancelOcrRes.json()) as TriggerBookOcrResponse;
    await ocrPaused.promise;

    const cancelRes = await fetch(
      `${url}${buildJobCancelRoute(cancelOcrTriggered.job.id)}`,
      { method: 'POST' },
    );
    expect(cancelRes.status).toBe(200);
    const canceledJob = (await cancelRes.json()) as JobResponse;
    expect(canceledJob.job.status).toBe('canceled');
    ocrGate.resolve();

    const afterCancelDetail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(afterCancelDetail.book.importStatus).toBe('readable');
    expect(afterCancelDetail.book.updatedAt).toBe(readableUpdatedAt);

    // 3. Even if book import_status is 'parsing', an OCR job failure/cancel MUST NOT overwrite it!
    server
      .getDatabase()!
      .db.prepare("UPDATE books SET import_status = 'parsing' WHERE id = ?")
      .run(bookId);
    clock.advanceBy(30_000);
    failOcr = true;
    const failWhileParsingRes = await fetch(
      `${url}${buildBookOcrRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pages: [1] }),
      },
    );
    expect(failWhileParsingRes.status).toBe(202);
    const failWhileParsing =
      (await failWhileParsingRes.json()) as TriggerBookOcrResponse;
    expect(
      (await waitForJobTerminalViaSse(url, failWhileParsing.job.id)).status,
    ).toBe('failed');

    const stillParsingDetail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(stillParsingDetail.book.importStatus).toBe('parsing');
  });

  it('degrades incidental scanned-page OCR failures on predominantly native-text PDFs and trips the per-job circuit breaker on RATE_LIMITED', async () => {
    const apiKey = 'native-degrade-key-10010';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit() {
        return {
          submitStatusCode: 400,
          submitBody: {
            traceId: '85de-incidental',
            code: 10010,
            msg: '任务提交队列已满，请稍后重试',
          },
        };
      },
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-native-degrade-data-'),
      webDistDir: makeTempDir('qiandu-ocr-native-degrade-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-15T00:00:00.000Z'),
      ocrEngine: createPaddleOcrAdapter({ rateLimitBackoffMs: [5, 10] }),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const cfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey,
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 6-page PDF: pages 1 (cover) and 4 (divider) are scanned; pages 2, 3, 5, 6 have native text (67% native).
    const mixedPdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Native chapter body page two.', x: 18, y: 180 }],
        },
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Native chapter body page three.', x: 18, y: 180 }],
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Native chapter body page five.', x: 18, y: 180 }],
        },
        {
          width: 288,
          height: 216,
          lines: [{ text: 'Native chapter body page six.', x: 18, y: 180 }],
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(mixedPdf, 'mostly-native.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('succeeded');

    const detail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('readable');

    // All 4 native pages retain full native text intact.
    const nativeRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(nativeRes.pages).toHaveLength(6);
    expect(nativeRes.pages[1]!.canonicalText).toBe(
      'Native chapter body page two.',
    );
    expect(nativeRes.pages[2]!.canonicalText).toBe(
      'Native chapter body page three.',
    );
    expect(nativeRes.pages[4]!.canonicalText).toBe(
      'Native chapter body page five.',
    );
    expect(nativeRes.pages[5]!.canonicalText).toBe(
      'Native chapter body page six.',
    );

    // Both page 1 and page 4 recorded skipped checkpoints with ocr_upstream_failed.
    const checkpoints = server
      .getDatabase()!
      .db.prepare(
        `SELECT item_key, status, payload_json
         FROM parse_checkpoints
         WHERE book_id = ? AND stage = 'parse' AND item_key IN ('ocr-page:1', 'ocr-page:4')
         ORDER BY item_key ASC`,
      )
      .all(bookId) as Array<{
      item_key: string;
      status: string;
      payload_json: string;
    }>;
    expect(checkpoints).toHaveLength(2);
    for (const cp of checkpoints) {
      expect(cp.status).toBe('completed');
      expect(JSON.parse(cp.payload_json)).toMatchObject({
        outcome: 'skipped',
        reason: 'ocr_upstream_failed',
      });
    }

    // Circuit breaker tripped after page 1 exhausted retries (3 attempts), so page 4 sent ZERO OCR submissions!
    expect(stub.submissions).toHaveLength(3);
    expect(stub.submissions.every((s) => s.filename === 'page-1.png')).toBe(
      true,
    );

    // No OCR layer rows were written for skipped divider/cover pages.
    const ocrLayerRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrLayerRes.pages).toHaveLength(0);
  });

  it('still fails pure scanned PDFs cleanly with RATE_LIMITED and parse_failed on persistent Baidu code 10010', async () => {
    const apiKey = 'scanned-fail-key-10010';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit() {
        return {
          submitStatusCode: 400,
          submitBody: {
            traceId: '85de-scanned-fail',
            code: 10010,
            msg: '任务提交队列已满，请稍后重试',
          },
        };
      },
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-scanned-fail-data-'),
      webDistDir: makeTempDir('qiandu-ocr-scanned-fail-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-15T00:10:00.000Z'),
      ocrEngine: createPaddleOcrAdapter({ rateLimitBackoffMs: [5, 10] }),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const cfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: stub.baseUrl,
        apiKey,
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });
    expect(cfgRes.status).toBe(200);

    const scannedTwoPagePdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(scannedTwoPagePdf, 'pure-scanned.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('failed');
    expect(finalJob.errorCode).toBe('RATE_LIMITED');

    const detail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('parse_failed');
    expect(stub.submissions).toHaveLength(3);
    expect(stub.submissions.every((s) => s.filename === 'page-1.png')).toBe(
      true,
    );
  });

  it('reports stage="ocr", falls back per page, and trips task-level circuit breaker after 2 consecutive primary failures', async () => {
    let primaryCalls = 0;
    let localCalls = 0;
    const seenStages: string[] = [];
    const seenFallbackMeta: Array<{
      readonly ocrEngine?: string | null;
      readonly ocrFallbackFrom?: string | null;
    }> = [];

    const failingPrimary: OcrEngine = {
      kind: 'paddleocr',
      isConfigured: () => true,
      async recognizePage() {
        primaryCalls += 1;
        throw new OcrEngineError({
          category: 'upstream',
          code: 'UPSTREAM_ERROR',
          isTimeout: true,
          retryable: true,
          message: 'Upstream timeout after 5000ms',
        });
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };
    const localFallback: OcrEngine = {
      kind: 'local_ppocr',
      isConfigured: () => true,
      async recognizePage(input) {
        localCalls += 1;
        const text = `Local OCR ${input.filename}`;
        return {
          canonicalText: text,
          paragraphs: [
            {
              index: 0,
              startOffset: 0,
              endOffset: text.length,
              text,
              yTop: 0.1,
              yBottom: 0.15,
              fontSize: 12,
              lineCount: 1,
            },
          ],
          wordBoxes: [
            {
              index: 0,
              text,
              startOffset: 0,
              endOffset: text.length,
              x: 0.1,
              y: 0.1,
              width: 0.5,
              height: 0.05,
            },
          ],
          pageWidth: input.imageWidth,
          pageHeight: input.imageHeight,
          model: 'PP-OCRv6-small',
        };
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'local_ppocr',
          model: 'PP-OCRv6-small',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-cb-data-'),
      webDistDir: makeTempDir('qiandu-ocr-cb-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T05:20:00.000Z'),
      ocrEngines: { paddleocr: failingPrimary, local_ppocr: localFallback },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const cfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: 'local_ppocr',
        dpi: 150,
        paddleocr: {
          baseUrl: 'https://paddleocr.aistudio-app.com',
          apiKey: 'secret-key-0001',
        },
      }),
    });
    expect(cfgRes.status).toBe(200);

    const threePageScanned = buildValidPdfFixture({
      pages: [1, 2, 3].map(() => ({
        width: 144,
        height: 216,
        lines: [],
        scannedImage: { width: 16, height: 16 },
      })),
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(threePageScanned, 'three-scanned.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    // Collect SSE updates to verify stage='ocr' and fallback metadata were emitted.
    const sseRes = await fetch(`${url}${buildJobEventsRoute(jobId)}`, {
      headers: { accept: 'text/event-stream' },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalJob: ParseJobSsePayload['job'] | null = null;
    while (!finalJob) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLine = block
          .split('\n')
          .find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        const evt = JSON.parse(dataLine.slice(5).trim()) as ParseJobSsePayload;
        seenStages.push(evt.job.stage);
        seenFallbackMeta.push({
          ocrEngine: evt.job.ocrEngine,
          ocrFallbackFrom: evt.job.ocrFallbackFrom,
        });
        if (
          evt.job.status === 'succeeded' ||
          evt.job.status === 'failed' ||
          evt.job.status === 'canceled'
        ) {
          finalJob = evt.job;
        }
      }
    }
    await reader.cancel();

    expect(finalJob?.status).toBe('succeeded');
    expect(seenStages).toContain('ocr');
    expect(
      seenFallbackMeta.some(
        (m) =>
          m.ocrEngine === 'local_ppocr' && m.ocrFallbackFrom === 'paddleocr',
      ),
    ).toBe(true);
    // Task-level circuit breaker tripped after 2 consecutive failures -> page 3 skipped primary!
    expect(primaryCalls).toBe(2);
    expect(localCalls).toBe(3);

    const ocrPages = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrPages.pages).toHaveLength(3);
    expect(ocrPages.pages[2]?.canonicalText).toContain('Local OCR page-3.png');
  });

  it('auto-selects ready local_ppocr fallback on private books without calling cloud primary', async () => {
    let cloudCalls = 0;
    let localCalls = 0;
    const cloudPrimary: OcrEngine = {
      kind: 'paddleocr',
      isConfigured: () => true,
      async recognizePage() {
        cloudCalls += 1;
        throw new Error('cloud MUST NOT be called for private book');
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };
    const localFallback: OcrEngine = {
      kind: 'local_ppocr',
      isConfigured: () => true,
      async recognizePage(input) {
        localCalls += 1;
        const text = 'Private local OCR';
        return {
          canonicalText: text,
          paragraphs: [
            {
              index: 0,
              startOffset: 0,
              endOffset: text.length,
              text,
              yTop: 0.1,
              yBottom: 0.15,
              fontSize: 12,
              lineCount: 1,
            },
          ],
          wordBoxes: [],
          pageWidth: input.imageWidth,
          pageHeight: input.imageHeight,
          model: 'PP-OCRv6-small',
        };
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'local_ppocr',
          model: 'PP-OCRv6-small',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-priv-auto-data-'),
      webDistDir: makeTempDir('qiandu-ocr-priv-auto-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T05:25:00.000Z'),
      ocrEngines: { paddleocr: cloudPrimary, local_ppocr: localFallback },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: 'local_ppocr',
        dpi: 150,
        paddleocr: {
          baseUrl: 'https://paddleocr.aistudio-app.com',
          apiKey: 'secret-key-0002',
        },
      }),
    });

    const scannedPdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
      ],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(scannedPdf, 'private-scan.pdf', {
        allowOutboundContent: false,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;

    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('succeeded');
    expect(cloudCalls).toBe(0);
    expect(localCalls).toBe(1);
    expect(finalJob.ocrEngine).toBe('local_ppocr');
    expect(finalJob.ocrFallbackFrom).toBe('paddleocr');

    const ocrPages = (await (
      await fetch(`${url}${buildBookPagesRoute(uploaded.book.id, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(ocrPages.pages[0]?.canonicalText).toBe('Private local OCR');
  });

  it('reports failed stage="ocr" and supports transient overrideOcrEngine on POST /v1/jobs/:jobId/retry without modifying global primaryEngine', async () => {
    let primaryCalls = 0;
    let mineruCalls = 0;
    const primary: OcrEngine = {
      kind: 'paddleocr',
      isConfigured: () => true,
      async recognizePage() {
        primaryCalls += 1;
        throw new OcrEngineError({
          category: 'upstream',
          code: 'UPSTREAM_ERROR',
          isTimeout: true,
          retryable: true,
          message: 'PaddleOCR timeout',
        });
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };
    const mineru: OcrEngine = {
      kind: 'mineru',
      isConfigured: () => true,
      async recognizePage(input) {
        mineruCalls += 1;
        const text = 'MinerU override success';
        return {
          canonicalText: text,
          paragraphs: [
            {
              index: 0,
              startOffset: 0,
              endOffset: text.length,
              text,
              yTop: 0.1,
              yBottom: 0.15,
              fontSize: 12,
              lineCount: 1,
            },
          ],
          wordBoxes: [],
          pageWidth: input.imageWidth,
          pageHeight: input.imageHeight,
          model: 'vlm',
        };
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'mineru',
          model: 'vlm',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-override-data-'),
      webDistDir: makeTempDir('qiandu-ocr-override-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T05:30:00.000Z'),
      ocrEngines: { paddleocr: primary, mineru },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: null,
        dpi: 150,
        paddleocr: {
          baseUrl: 'https://paddleocr.aistudio-app.com',
          apiKey: 'secret-paddle-0003',
        },
        mineru: {
          baseUrl: 'https://mineru.net',
          apiKey: 'secret-mineru-0003',
        },
      }),
    });

    const scannedPdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 16, height: 16 },
        },
      ],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(scannedPdf, 'retry-override.pdf', {
        allowOutboundContent: true,
      }),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;

    const failedJob = await waitForJobTerminalViaSse(url, jobId);
    expect(failedJob.status).toBe('failed');
    expect(failedJob.stage).toBe('ocr');
    expect(primaryCalls).toBe(1);

    // Invalid override engine fails with 400.
    const badRetry = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ overrideOcrEngine: 'bogus_engine' }),
    });
    expect(badRetry.status).toBe(400);

    // Retry with transient overrideOcrEngine = 'mineru'.
    const retryRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ overrideOcrEngine: 'mineru' }),
    });
    expect(retryRes.status).toBe(200);
    const retriedBody = (await retryRes.json()) as JobResponse;
    expect(retriedBody.job.ocrEngine).toBe('mineru');

    const succeededJob = await waitForJobTerminalViaSse(url, jobId);
    expect(succeededJob.status).toBe('succeeded');
    expect(mineruCalls).toBe(1);
    expect(primaryCalls).toBe(1);

    // Global persisted primaryEngine MUST still be 'paddleocr'.
    const settingsRes = await fetch(`${url}${OCR_API_ROUTES.settings}`);
    const settingsJson = (await settingsRes.json()) as {
      settings: { primaryEngine: string };
    };
    expect(settingsJson.settings.primaryEngine).toBe('paddleocr');
  });
});
