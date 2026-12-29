import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  MODEL_API_ROUTES,
  OCR_API_ROUTES,
  buildBookOcrRoute,
  buildBookPagesRoute,
  buildJobEventsRoute,
  createManualClock,
  type BookPagesResponse,
  type CapabilitiesResponse,
  type ParseJobSsePayload,
  type TestOcrConnectionResponse,
  type TriggerBookOcrResponse,
  type UploadBookResponse,
  type UsageLogsResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { OcrEngineError, type OcrEngine } from '../ocr/ocr-engine.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const stubServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RecordedChatRequest {
  readonly model: string;
  readonly body: Record<string, unknown>;
  readonly authHeader: string | undefined;
}

async function startMultimodalStub(options: {
  readonly handler: (
    req: RecordedChatRequest,
    index: number,
  ) => Promise<{
    readonly status?: number;
    readonly text?: string;
    readonly errorMessage?: string;
    readonly promptTokens?: number;
    readonly completionTokens?: number;
  }>;
}): Promise<{
  readonly baseUrl: string;
  readonly requests: RecordedChatRequest[];
  readonly maxInFlight: () => number;
  readonly close: () => Promise<void>;
}> {
  const requests: RecordedChatRequest[] = [];
  let inFlight = 0;
  let peak = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const recorded: RecordedChatRequest = {
          model: String(body.model ?? ''),
          body,
          authHeader: req.headers.authorization,
        };
        const index = requests.length;
        requests.push(recorded);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          const outcome = await options.handler(recorded, index);
          const status = outcome.status ?? 200;
          if (status !== 200) {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  message: outcome.errorMessage ?? `Stub error ${status}`,
                  type: 'server_error',
                },
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-stub-${index}`,
              object: 'chat.completion',
              model: recorded.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: outcome.text ?? `Recognized page ${index + 1}`,
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: outcome.promptTokens ?? 120,
                completion_tokens: outcome.completionTokens ?? 45,
                total_tokens:
                  (outcome.promptTokens ?? 120) +
                  (outcome.completionTokens ?? 45),
              },
            }),
          );
        } finally {
          inFlight -= 1;
        }
      })();
    });
  });
  stubServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind multimodal stub');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    maxInFlight: () => peak,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function makeScannedPdf(pageCount: number): Uint8Array {
  return buildValidPdfFixture({
    pages: Array.from({ length: pageCount }, () => ({ lines: [] })),
  });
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
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) continue;
      const payload = JSON.parse(dataLines.join('\n')) as ParseJobSsePayload;
      lastJob = payload.job;
      if (
        lastJob.status === 'succeeded' ||
        lastJob.status === 'failed' ||
        lastJob.status === 'canceled'
      ) {
        await reader.cancel().catch(() => undefined);
        return lastJob;
      }
    }
  }
  if (!lastJob) {
    throw new Error(`No SSE job payload received for ${jobId}`);
  }
  return lastJob;
}

function seedModels(
  server: QianduServer,
  rows: {
    readonly providers: ReadonlyArray<{
      readonly id: string;
      readonly displayName: string;
      readonly baseUrl: string;
      readonly preset?: string;
    }>;
    readonly models: ReadonlyArray<{
      readonly id: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly displayName: string;
      readonly tier: 'fast' | 'standard' | 'deep' | 'vision';
      readonly inputModalities: readonly string[];
    }>;
    readonly visionSlotModelId?: string | null;
  },
): void {
  const db = server.getDatabase()!.db;
  const now = '2026-12-29T07:00:00.000Z';
  for (const [idx, p] of rows.providers.entries()) {
    db.prepare(
      `INSERT INTO model_providers (id, kind, display_name, default_protocol, base_url, preset, enabled, sort_order, created_at, updated_at)
       VALUES (?, 'http', ?, 'openai-chat', ?, ?, 1, ?, ?, ?)`,
    ).run(p.id, p.displayName, p.baseUrl, p.preset ?? 'ollama', idx, now, now);
  }
  for (const [idx, m] of rows.models.entries()) {
    db.prepare(
      `INSERT INTO model_catalog (id, provider_id, model_id, display_name, tier, context_window, max_output, input_modalities_json, reasoning_levels_json, capability_source, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 16384, 4096, ?, '[]', 'manual', 1, ?, ?, ?)`,
    ).run(
      m.id,
      m.providerId,
      m.modelId,
      m.displayName,
      m.tier,
      JSON.stringify(m.inputModalities),
      idx,
      now,
      now,
    );
  }
  if (rows.visionSlotModelId !== undefined) {
    db.prepare(
      `UPDATE tier_model_defaults
       SET catalog_model_id = ?, explicit_binding = ?, bound_model_id_snapshot = ?, updated_at = ?
       WHERE tier = 'vision'`,
    ).run(
      rows.visionSlotModelId,
      rows.visionSlotModelId ? 1 : 0,
      rows.visionSlotModelId,
      now,
    );
  }
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()?.stop();
  }
  while (stubServers.length > 0) {
    const s = stubServers.pop();
    if (s?.listening) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Vision Model OCR engine integration (HTTP + SQLite + multimodal stub)', () => {
  it('routes default OCR to vision tier (never fast tier), supports explicit image-capable model override, and rejects non-image models', async () => {
    const stub = await startMultimodalStub({
      handler: async (req) => ({
        text: `Transcribed by ${req.model}`,
      }),
    });
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-vision-ocr-routing-'),
      webDistDir: makeTempDir('qiandu-vision-ocr-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T07:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    seedModels(server, {
      providers: [
        { id: 'p_local', displayName: 'Local Ollama', baseUrl: stub.baseUrl },
      ],
      models: [
        {
          id: 'm_fast_mm',
          providerId: 'p_local',
          modelId: 'fast-mm',
          displayName: 'Fast Multimodal',
          tier: 'fast',
          inputModalities: ['text', 'image'],
        },
        {
          id: 'm_vision_default',
          providerId: 'p_local',
          modelId: 'vision-default',
          displayName: 'Vision Default',
          tier: 'vision',
          inputModalities: ['text', 'image'],
        },
        {
          id: 'm_vision_override',
          providerId: 'p_local',
          modelId: 'vision-override',
          displayName: 'Vision Override',
          tier: 'standard',
          inputModalities: ['text', 'image'],
        },
        {
          id: 'm_text_only',
          providerId: 'p_local',
          modelId: 'text-only',
          displayName: 'Text Only',
          tier: 'standard',
          inputModalities: ['text'],
        },
      ],
      visionSlotModelId: 'm_vision_default',
    });

    // Enable vision OCR with default vision tier (no modelId override).
    const saveDefaultRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'vision',
        fallbackEngine: null,
        vision: { modelId: null, dpi: 150, concurrency: 2 },
      }),
    });
    expect(saveDefaultRes.status).toBe(200);

    // Connectivity test uses vision tier model, NOT fast-mm!
    const defaultTest = (await (
      await fetch(`${url}${OCR_API_ROUTES.test}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'vision', modelId: null }),
      })
    ).json()) as TestOcrConnectionResponse;
    expect(defaultTest).toMatchObject({
      ok: true,
      engine: 'vision',
      model: 'vision-default',
    });
    expect(stub.requests[0]?.model).toBe('vision-default');
    const sysMsg = (
      stub.requests[0]?.body.messages as Array<{
        role: string;
        content: unknown;
      }>
    )?.[0];
    expect(sysMsg?.role).toBe('system');
    expect(String(sysMsg?.content ?? '')).toContain(
      'transcribe the visible text',
    );

    // Explicit image-capable override routes directly to vision-override.
    const overrideTest = (await (
      await fetch(`${url}${OCR_API_ROUTES.test}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          engine: 'vision',
          modelId: 'm_vision_override',
        }),
      })
    ).json()) as TestOcrConnectionResponse;
    expect(overrideTest).toMatchObject({
      ok: true,
      engine: 'vision',
      model: 'vision-override',
    });

    // Non-image override fails cleanly with model_unavailable.
    const nonImageTest = (await (
      await fetch(`${url}${OCR_API_ROUTES.test}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'vision', modelId: 'm_text_only' }),
      })
    ).json()) as TestOcrConnectionResponse;
    expect(nonImageTest.ok).toBe(false);
    expect(nonImageTest.errorCategory).toBe('model_unavailable');
  });

  it('exempts local loopback vision endpoint from aiEnabled=false and allowOutboundContent=false while blocking cloud vision endpoints', async () => {
    const stub = await startMultimodalStub({
      handler: async () => ({
        text: '第一段本地转写正文。\n\n第二段公式 E = mc^2。',
        promptTokens: 80,
        completionTokens: 20,
      }),
    });
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-vision-ocr-privacy-'),
      webDistDir: makeTempDir('qiandu-vision-ocr-privacy-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T07:05:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    seedModels(server, {
      providers: [
        {
          id: 'p_ollama',
          displayName: 'Ollama',
          baseUrl: stub.baseUrl,
          preset: 'ollama',
        },
        {
          id: 'p_cloud',
          displayName: 'CloudVision',
          baseUrl: 'https://cloud.example.invalid/v1',
          preset: 'openai',
        },
      ],
      models: [
        // Deliberately placed on tier 'standard' (unbound vision tier must still match & recognize local!).
        {
          id: 'm_ollama_std',
          providerId: 'p_ollama',
          modelId: 'qwen2.5vl',
          displayName: 'Qwen2.5-VL Local',
          tier: 'standard',
          inputModalities: ['text', 'image'],
        },
        {
          id: 'm_cloud_v',
          providerId: 'p_cloud',
          modelId: 'gpt-4o-vision',
          displayName: 'Cloud GPT-4o',
          tier: 'vision',
          inputModalities: ['text', 'image'],
        },
      ],
    });

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'vision',
        fallbackEngine: null,
        vision: { modelId: null, dpi: 120, concurrency: 2 },
      }),
    });

    // Disable global AI switch and upload a private scanned PDF.
    await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(makeScannedPdf(1), 'private-scan.pdf', {
        allowOutboundContent: false,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    // Local unbound vision model MUST report available even with aiEnabled=false & allowOutboundContent=false.
    const localCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${bookId}`)
    ).json()) as CapabilitiesResponse;
    expect(localCaps.features.ocr).toEqual({ available: true, reason: null });

    const job = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(job.status).toBe('succeeded');

    // Segregated ocr layer written with empty wordBoxes: []
    const pagesRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'ocr')}`)
    ).json()) as BookPagesResponse;
    expect(pagesRes.pages).toHaveLength(1);
    expect(pagesRes.pages[0]?.canonicalText).toContain('第一段本地转写正文');
    expect(pagesRes.pages[0]?.wordBoxes).toEqual([]);
    expect(pagesRes.pages[0]?.paragraphs).toHaveLength(2);
    // Independent vision DPI (120) vs default PaddleOCR DPI (200): 612pt * 120/72 = 1020px.
    expect(pagesRes.pages[0]?.width).toBe(1020);

    // Usage log recorded under task_type='parse' with sub_task='vision-ocr-transcribe.v1' and bookId.
    const usageRes = (await (
      await fetch(`${url}${MODEL_API_ROUTES.usageLogs}?taskType=parse`)
    ).json()) as UsageLogsResponse;
    expect(usageRes.logs.length).toBeGreaterThanOrEqual(1);
    expect(usageRes.logs[0]).toMatchObject({
      taskType: 'parse',
      subTask: 'vision-ocr-transcribe.v1',
      bookId,
      modelId: 'qwen2.5vl',
      inputTokens: 80,
      outputTokens: 20,
      status: 'succeeded',
    });

    // Switching to cloud vision model must immediately fail closed.
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vision: { modelId: 'm_cloud_v' } }),
    });
    const cloudCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${bookId}`)
    ).json()) as CapabilitiesResponse;
    expect(cloudCaps.features.ocr).toEqual({
      available: false,
      reason: 'ai_off',
    });
  });

  it('runs scanned pages with bounded concurrency, preserves completed checkpoints on single-page failure, and logs all parse usage', async () => {
    let releaseBatch: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    let arrived = 0;
    const stub = await startMultimodalStub({
      handler: async (_req, idx) => {
        arrived += 1;
        if (arrived === 2) {
          releaseBatch();
        }
        // Hold first two calls briefly so both overlap when concurrency = 2.
        if (idx < 2) {
          await Promise.race([
            gate,
            new Promise<void>((resolve) => setTimeout(resolve, 400)),
          ]);
        }
        if (idx === 2) {
          return { status: 401, errorMessage: 'Invalid API key' };
        }
        return {
          text: `扫描页 ${idx + 1} 内容`,
          promptTokens: 100 + idx,
          completionTokens: 30,
        };
      },
    });

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-vision-ocr-conc-'),
      webDistDir: makeTempDir('qiandu-vision-ocr-conc-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T07:10:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    seedModels(server, {
      providers: [
        { id: 'p_local', displayName: 'Local Vision', baseUrl: stub.baseUrl },
      ],
      models: [
        {
          id: 'm_v',
          providerId: 'p_local',
          modelId: 'vision-conc',
          displayName: 'Vision Conc',
          tier: 'vision',
          inputModalities: ['text', 'image'],
        },
      ],
      visionSlotModelId: 'm_v',
    });

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'vision',
        fallbackEngine: null,
        vision: { modelId: 'm_v', dpi: 150, concurrency: 2 },
      }),
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(makeScannedPdf(3), 'three-scans.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    const job = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(job.status).toBe('failed');
    expect(stub.maxInFlight()).toBe(2);

    // Completed pages 1 & 2 checkpoints must be preserved despite page 3 failing.
    const checkpoints = server
      .getDatabase()!
      .db.prepare(
        `SELECT item_key FROM parse_checkpoints
         WHERE book_id = ? AND item_key LIKE 'ocr-page:%' AND status = 'completed'
         ORDER BY item_key ASC`,
      )
      .all(bookId) as Array<{ item_key: string }>;
    expect(checkpoints.map((r) => r.item_key)).toEqual([
      'ocr-page:1',
      'ocr-page:2',
    ]);

    const usageRes = (await (
      await fetch(`${url}${MODEL_API_ROUTES.usageLogs}?taskType=parse`)
    ).json()) as UsageLogsResponse;
    expect(usageRes.logs.filter((l) => l.status === 'succeeded')).toHaveLength(
      2,
    );
    expect(usageRes.logs.filter((l) => l.status === 'failed')).toHaveLength(1);
  });

  it('trips the 2-consecutive-failure circuit breaker from vision OCR to a configured fallback engine', async () => {
    const stub = await startMultimodalStub({
      handler: async () => ({
        status: 500,
        errorMessage: 'upstream down',
      }),
    });
    const fallbackCalls: string[] = [];
    const fallbackEngine: OcrEngine = {
      kind: 'local_ppocr',
      isConfigured: () => true,
      async recognizePage(input) {
        fallbackCalls.push(input.filename);
        return {
          canonicalText: `兜底识别 ${input.filename}`,
          paragraphs: [
            {
              index: 0,
              text: `兜底识别 ${input.filename}`,
              startOffset: 0,
              endOffset: `兜底识别 ${input.filename}`.length,
              yTop: 0,
              yBottom: 1,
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
      dataDir: makeTempDir('qiandu-vision-ocr-fb-'),
      webDistDir: makeTempDir('qiandu-vision-ocr-fb-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T07:15:00.000Z'),
      ocrEngines: { local_ppocr: fallbackEngine },
      gateway: { maxRetries: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();

    seedModels(server, {
      providers: [
        { id: 'p_local', displayName: 'Local Vision', baseUrl: stub.baseUrl },
      ],
      models: [
        {
          id: 'm_v',
          providerId: 'p_local',
          modelId: 'vision-down',
          displayName: 'Vision Down',
          tier: 'vision',
          inputModalities: ['text', 'image'],
        },
      ],
      visionSlotModelId: 'm_v',
    });

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'vision',
        fallbackEngine: 'local_ppocr',
        vision: { modelId: 'm_v', dpi: 150, concurrency: 1 },
      }),
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(makeScannedPdf(3), 'fallback-scans.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const job = await waitForJobTerminalViaSse(url, uploaded.job!.id);
    expect(job.status).toBe('succeeded');
    expect(job.ocrFallbackFrom).toBe('vision');
    expect(job.ocrEngine).toBe('local_ppocr');
    // Only 2 primary attempts before circuit breaker routes page 3 directly to fallback!
    expect(stub.requests).toHaveLength(2);
    expect(fallbackCalls).toEqual(['page-1.png', 'page-2.png', 'page-3.png']);

    // Manual OCR trigger also works cleanly.
    const manualRes = await fetch(
      `${url}${buildBookOcrRoute(uploaded.book.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pages: [1] }),
      },
    );
    expect(manualRes.status).toBe(202);
    const manual = (await manualRes.json()) as TriggerBookOcrResponse;
    const manualJob = await waitForJobTerminalViaSse(url, manual.job.id);
    expect(manualJob.status).toBe('succeeded');
  });

  it('keeps OcrEngineError classification intact for connectivity test upstream failures', async () => {
    const stub = await startMultimodalStub({
      handler: async () => ({ status: 401, errorMessage: 'bad token' }),
    });
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-vision-ocr-err-'),
      webDistDir: makeTempDir('qiandu-vision-ocr-err-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T07:20:00.000Z'),
      gateway: { maxRetries: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    seedModels(server, {
      providers: [
        { id: 'p_local', displayName: 'Local', baseUrl: stub.baseUrl },
      ],
      models: [
        {
          id: 'm_v',
          providerId: 'p_local',
          modelId: 'vision-auth',
          displayName: 'Vision Auth',
          tier: 'vision',
          inputModalities: ['text', 'image'],
        },
      ],
    });
    const res = (await (
      await fetch(`${url}${OCR_API_ROUTES.test}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'vision', modelId: 'm_v' }),
      })
    ).json()) as TestOcrConnectionResponse;
    expect(res.ok).toBe(false);
    expect(res.errorCategory).toBe('auth');
    expect(OcrEngineError).toBeDefined();
  });
});
