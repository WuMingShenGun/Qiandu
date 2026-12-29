import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  buildBookOcrRoute,
  buildBookPagesRoute,
  buildJobEventsRoute,
  createManualClock,
  type BookPagesResponse,
  type OcrSettingsResponse,
  type ParseJobSsePayload,
  type TestOcrConnectionResponse,
  type TriggerBookOcrResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import {
  startMinerUStubServer,
  type MinerUStubServer,
} from '../../test/mineru-stub.ts';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from '../../test/paddleocr-stub.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createMinerUAdapter } from '../ocr/mineru-adapter.ts';
import { createPaddleOcrAdapter } from '../ocr/paddleocr-adapter.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const mineruStubs: MinerUStubServer[] = [];
const paddleStubs: PaddleOcrStubServer[] = [];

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
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    while (true) {
      const sep = buffer.indexOf('\n\n');
      if (sep === -1) break;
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
  while (mineruStubs.length > 0) {
    await mineruStubs.pop()?.close();
  }
  while (paddleStubs.length > 0) {
    await paddleStubs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('MinerU 4.5 end-to-end HTTP + SQLite + batch OCR pipeline', () => {
  it('wires MinerU by default, isolates keys from PaddleOCR, tests connectivity, and batches only scanned pages', async () => {
    const dataDir = makeTempDir('qiandu-mineru-e2e-');
    const clock = createManualClock('2026-12-29T07:00:00.000Z');
    const mineruKey = 'mineru-e2e-token-1234';
    const paddleKey = 'paddle-e2e-token-5678';

    const mineruStub = await startMinerUStubServer({
      expectedApiKey: mineruKey,
      onBatch: () => ({ pollSequence: ['pending', 'done'] }),
    });
    mineruStubs.push(mineruStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir,
      webDistDir: makeTempDir('qiandu-mineru-e2e-web-'),
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Save both PaddleOCR and MinerU keys independently
    const putRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'mineru',
        dpi: 72,
        paddleocr: {
          baseUrl: 'https://paddle.example.org',
          apiKey: paddleKey,
        },
        mineru: {
          baseUrl: mineruStub.baseUrl,
          apiKey: mineruKey,
          modelVersion: 'pipeline',
          batchSize: 10,
          pollIntervalMs: 20,
          timeoutMs: 10_000,
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as OcrSettingsResponse;
    expect(saved.settings.primaryEngine).toBe('mineru');
    expect(saved.settings.paddleocr.hasApiKey).toBe(true);
    expect(saved.settings.mineru.hasApiKey).toBe(true);
    expect(saved.settings.mineru.modelVersion).toBe('pipeline');

    // Connectivity test succeeds via default wired MinerU adapter
    const testOkRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'mineru' }),
    });
    expect(testOkRes.status).toBe(200);
    const testOk = (await testOkRes.json()) as TestOcrConnectionResponse;
    expect(testOk.ok).toBe(true);
    expect(testOk.engine).toBe('mineru');
    expect(testOk.model).toBe('pipeline');

    // Cross-origin test without explicit apiKey is blocked (400)
    const testCrossRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        engine: 'mineru',
        baseUrl: 'https://evil.example.org',
      }),
    });
    expect(testCrossRes.status).toBe(400);

    // Wrong key returns auth category without leaking token
    const badKey = 'mineru-invalid-probe-9999';
    const testAuthRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        engine: 'mineru',
        baseUrl: mineruStub.baseUrl,
        apiKey: badKey,
      }),
    });
    expect(testAuthRes.status).toBe(200);
    const testAuth = (await testAuthRes.json()) as TestOcrConnectionResponse;
    expect(testAuth.ok).toBe(false);
    expect(testAuth.errorCategory).toBe('auth');
    expect(testAuth.message).not.toContain(badKey);

    // Upload mixed PDF: 1 native page + 22 scanned pages -> ONLY 22 scanned pages sent in batches [10, 10, 2]
    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Native Cover Page With Enough Text', y: 720 }] },
        ...Array.from({ length: 22 }, () => ({
          lines: [],
          scannedImage: { width: 16, height: 16 },
        })),
      ],
    });
    const submissionsBefore = mineruStub.submissions.length;
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'mixed-mineru.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('succeeded');

    const bookBatches = mineruStub.submissions.slice(submissionsBefore);
    expect(bookBatches.map((b) => b.files.length)).toEqual([10, 10, 2]);
    const uploadedNames = bookBatches.flatMap((b) =>
      b.files.map((f) => f.name),
    );
    expect(uploadedNames).not.toContain('page-1.png');
    expect(uploadedNames).toContain('page-2.png');
    expect(uploadedNames).toContain('page-23.png');

    // Verify segregated OCR layer & normalized wordBoxes on page 2
    const pagesRes = await fetch(
      `${url}${buildBookPagesRoute(uploaded.book.id, 'ocr')}`,
    );
    expect(pagesRes.status).toBe(200);
    const pagesJson = (await pagesRes.json()) as BookPagesResponse;
    const page2 = pagesJson.pages.find((p) => p.physicalPage === 2);
    expect(page2?.layerType).toBe('ocr');
    expect(page2?.canonicalText).toContain('MinerU 识别 page-2.png');
    expect(page2?.wordBoxes?.length).toBeGreaterThan(0);

    // Privacy gate: allowOutboundContent=false skips MinerU cloud OCR with 0 new requests
    const countBeforePrivate = mineruStub.submissions.length;
    const privPdf = buildValidPdfFixture({
      pages: [{ lines: [], scannedImage: { width: 16, height: 16 } }],
    });
    const privUploadRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makeUploadForm(privPdf, 'private-scan.pdf', {
          allowOutboundContent: false,
        }),
      },
    );
    expect(privUploadRes.status).toBe(201);
    const privUploaded = (await privUploadRes.json()) as UploadBookResponse;
    const privJob = await waitForJobTerminalViaSse(url, privUploaded.job!.id);
    expect(privJob.status).toBe('succeeded');
    expect(mineruStub.submissions.length).toBe(countBeforePrivate);
  });

  it('automatically splits a 205-page scanned PDF into 21 batches (10 pages each) without hitting the 200-page limit', async () => {
    const dataDir = makeTempDir('qiandu-mineru-205-');
    const clock = createManualClock('2026-12-29T07:10:00.000Z');
    const mineruKey = 'mineru-205-token-4321';

    const mineruStub = await startMinerUStubServer({
      expectedApiKey: mineruKey,
      onBatch: () => ({ pollSequence: ['done'] }),
    });
    mineruStubs.push(mineruStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir,
      webDistDir: makeTempDir('qiandu-mineru-205-web-'),
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'mineru',
        dpi: 72,
        mineru: {
          baseUrl: mineruStub.baseUrl,
          apiKey: mineruKey,
          batchSize: 10,
          pollIntervalMs: 20,
          timeoutMs: 10_000,
        },
      }),
    });

    const pdfBytes = buildValidPdfFixture({
      pages: Array.from({ length: 205 }, () => ({
        lines: [],
        scannedImage: { width: 8, height: 8 },
      })),
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'how-to-learn-205.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('succeeded');

    expect(mineruStub.submissions).toHaveLength(21);
    expect(
      mineruStub.submissions.slice(0, 20).every((b) => b.files.length === 10),
    ).toBe(true);
    expect(mineruStub.submissions[20]!.files).toHaveLength(5);
    expect(mineruStub.uploads).toHaveLength(205);
    expect(mineruStub.zipDownloads).toHaveLength(205);
  }, 60_000);

  it('triggers fallback to PaddleOCR on MinerU 429/timeout and trips task-level circuit breaker after 2 consecutive failures', async () => {
    const dataDir = makeTempDir('qiandu-mineru-fallback-');
    const clock = createManualClock('2026-12-29T07:20:00.000Z');
    const mineruKey = 'mineru-fb-token-1111';
    const paddleKey = 'paddle-fb-token-2222';

    const mineruStub = await startMinerUStubServer({
      expectedApiKey: mineruKey,
      onBatch: () => ({
        httpStatus: 429,
        msg: 'too many requests',
        retryAfter: '0',
      }),
    });
    mineruStubs.push(mineruStub);

    const paddleStub = await startPaddleOcrStubServer({
      expectedApiKey: paddleKey,
      onSubmit: (sub) => ({
        pollStatuses: ['done'],
        resultPayload: {
          ocrResults: [
            {
              prunedResult: {
                rec_texts: [`PaddleFallback ${sub.filename ?? ''}`],
                rec_scores: [0.98],
                rec_boxes: [[10, 10, 200, 40]],
              },
            },
          ],
        },
      }),
    });
    paddleStubs.push(paddleStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir,
      webDistDir: makeTempDir('qiandu-mineru-fb-web-'),
      clock,
      ocrEngines: {
        mineru: createMinerUAdapter({ rateLimitBackoffMs: [5] }),
        paddleocr: createPaddleOcrAdapter({ rateLimitBackoffMs: [5] }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'mineru',
        fallbackEngine: 'paddleocr',
        dpi: 72,
        paddleocr: {
          baseUrl: paddleStub.baseUrl,
          apiKey: paddleKey,
          pollIntervalMs: 20,
          timeoutMs: 5000,
        },
        mineru: {
          baseUrl: mineruStub.baseUrl,
          apiKey: mineruKey,
          batchSize: 1,
          pollIntervalMs: 20,
          timeoutMs: 5000,
        },
      }),
    });

    const pdfBytes = buildValidPdfFixture({
      pages: Array.from({ length: 4 }, () => ({
        lines: [],
        scannedImage: { width: 12, height: 12 },
      })),
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'fallback-4.pdf', {
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const finalJob = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(finalJob.status).toBe('succeeded');
    expect(finalJob.ocrFallbackFrom).toBe('mineru');
    expect(finalJob.ocrEngine).toBe('paddleocr');

    // Only first 2 batches should hit MinerU (each tried twice due to single 429 retry); pages 3 & 4 go directly to PaddleOCR!
    expect(mineruStub.submissions).toHaveLength(4);
    expect(paddleStub.submissions).toHaveLength(4);

    // Manual re-OCR endpoint also uses batching + fallback cleanly
    const ocrRes = await fetch(`${url}${buildBookOcrRoute(uploaded.book.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [1, 2] }),
    });
    expect(ocrRes.status).toBe(202);
    const triggered = (await ocrRes.json()) as TriggerBookOcrResponse;
    const manualJob = await waitForJobTerminalViaSse(url, triggered.job.id);
    expect(manualJob.status).toBe('succeeded');
    expect(manualJob.ocrFallbackFrom).toBe('mineru');
  });
});
