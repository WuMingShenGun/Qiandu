import { afterEach, describe, expect, it } from 'vitest';
import {
  startMinerUStubServer,
  writeTestZip,
  type MinerUStubServer,
} from '../../test/mineru-stub.ts';
import { createMinerUAdapter } from './mineru-adapter.ts';
import { OcrEngineError, type OcrRuntimeConfig } from './ocr-engine.ts';

const stubs: MinerUStubServer[] = [];
const TINY_PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
    'base64',
  ),
);

function makeConfig(
  baseUrl: string,
  overrides?: Partial<OcrRuntimeConfig>,
): OcrRuntimeConfig {
  return {
    engine: 'mineru',
    model: 'PP-OCRv6',
    baseUrl,
    apiKey: 'mineru-secret-token-9988',
    modelVersion: 'vlm',
    batchSize: 10,
    pollIntervalMs: 20,
    timeoutMs: 5000,
    ...overrides,
  };
}

afterEach(async () => {
  while (stubs.length > 0) {
    await stubs.pop()?.close();
  }
});

describe('MinerU 4.5 official cloud v4 adapter', () => {
  it('uploads PNGs via presigned PUT without Authorization or Content-Type, polls states, and downloads cross-origin ZIP without Authorization', async () => {
    const stub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        return {
          pollSequence: [
            'waiting-file',
            'pending',
            'running',
            'converting',
            'done',
          ],
          itemPlan: (idx, name) => ({
            state: 'done',
            zipBytes: writeTestZip([
              {
                path: 'content_list.json',
                content: JSON.stringify([
                  {
                    type: 'text',
                    text: `页面${idx + 1}内容 ${name}`,
                    bbox: [100, 100, 900, 200],
                    page_idx: 0,
                  },
                ]),
              },
            ]),
          }),
        };
      },
    });
    stubs.push(stub);

    const adapter = createMinerUAdapter({ rateLimitBackoffMs: [5, 10] });
    const config = makeConfig(stub.baseUrl, { modelVersion: 'custom-v4.5' });

    const results = await adapter.recognizeBatch!({
      config,
      pages: [
        {
          imageBytes: TINY_PNG,
          mimeType: 'image/png',
          filename: 'page-1.png',
          imageWidth: 1000,
          imageHeight: 1400,
          config,
        },
        {
          imageBytes: TINY_PNG,
          mimeType: 'image/png',
          filename: 'page-2.png',
          imageWidth: 1000,
          imageHeight: 1400,
          config,
        },
      ],
    });

    expect(stub.submissions).toHaveLength(1);
    expect(stub.submissions[0]).toMatchObject({
      modelVersion: 'custom-v4.5',
      enableFormula: true,
      enableTable: true,
      language: 'ch',
      authorization: 'Bearer mineru-secret-token-9988',
    });
    expect(stub.submissions[0]!.files).toHaveLength(2);

    // Every presigned PUT upload must omit Authorization & Content-Type
    expect(stub.uploads).toHaveLength(2);
    for (const up of stub.uploads) {
      expect(up.hasAuthorization).toBe(false);
      expect(up.contentType).toBeUndefined();
      expect(up.byteLength).toBe(TINY_PNG.length);
    }

    // Every cross-origin ZIP download must omit Authorization
    expect(stub.zipDownloads).toHaveLength(2);
    for (const dl of stub.zipDownloads) {
      expect(dl.hasAuthorization).toBe(false);
    }

    expect(results).toHaveLength(2);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(true);
    if (results[0]!.ok && results[1]!.ok) {
      expect(results[0]!.result.canonicalText).toContain(
        '页面1内容 page-1.png',
      );
      expect(results[1]!.result.canonicalText).toContain(
        '页面2内容 page-2.png',
      );
      expect(results[0]!.result.model).toBe('custom-v4.5');
      expect(results[0]!.result.wordBoxes.length).toBeGreaterThan(0);
    }
  });

  it('preserves succeeded pages when a single item fails inside a batch', async () => {
    const stub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        return {
          pollSequence: ['done'],
          itemPlan: (idx) =>
            idx === 1
              ? { state: 'failed', errMsg: 'corrupted image' }
              : { state: 'done' },
        };
      },
    });
    stubs.push(stub);

    const adapter = createMinerUAdapter({ rateLimitBackoffMs: [5] });
    const config = makeConfig(stub.baseUrl);
    const results = await adapter.recognizeBatch!({
      config,
      pages: [1, 2, 3].map((p) => ({
        imageBytes: TINY_PNG,
        mimeType: 'image/png' as const,
        filename: `page-${p}.png`,
        imageWidth: 800,
        imageHeight: 1000,
        config,
      })),
    });

    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(false);
    if (!results[1]!.ok) {
      expect(results[1]!.error).toBeInstanceOf(OcrEngineError);
      expect(results[1]!.error.category).toBe('task_failed');
    }
    expect(results[2]!.ok).toBe(true);
  });

  it('classifies auth, file-limit, rate-limit (429 retry), timeout, and abort errors cleanly without leaking token', async () => {
    let attempt = 0;
    const stub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        attempt += 1;
        if (attempt === 1) {
          return { httpStatus: 429, msg: 'rate limit', retryAfter: '0' };
        }
        return { pollSequence: ['done'] };
      },
    });
    stubs.push(stub);

    const adapter = createMinerUAdapter({ rateLimitBackoffMs: [10] });
    const okConfig = makeConfig(stub.baseUrl);
    const page = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'p1.png',
      imageWidth: 800,
      imageHeight: 1000,
      config: okConfig,
    });
    expect(page.canonicalText).toContain('MinerU 识别 p1.png');
    expect(attempt).toBe(2);

    // Wrong key -> auth failure with secret scrubbed
    const badKey = 'super-secret-wrong-token-7777';
    const authRes = await adapter.testConnection({
      ...okConfig,
      apiKey: badKey,
    });
    expect(authRes.ok).toBe(false);
    expect(authRes.errorCategory).toBe('auth');
    expect(authRes.message).not.toContain(badKey);

    // AbortSignal cancellation
    const slowStub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        return { pollSequence: ['running'] };
      },
    });
    stubs.push(slowStub);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await expect(
      adapter.recognizePage(
        {
          imageBytes: TINY_PNG,
          mimeType: 'image/png',
          filename: 'cancel.png',
          imageWidth: 800,
          imageHeight: 1000,
          config: makeConfig(slowStub.baseUrl, { timeoutMs: 5000 }),
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ isAbort: true });

    // Timeout
    await expect(
      adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'timeout.png',
        imageWidth: 800,
        imageHeight: 1000,
        config: makeConfig(slowStub.baseUrl, {
          pollIntervalMs: 20,
          timeoutMs: 100,
        }),
      }),
    ).rejects.toMatchObject({ isTimeout: true });

    // -60006 page limit code
    const codeStub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        return { code: -60006, msg: 'page count exceeds limit' };
      },
    });
    stubs.push(codeStub);
    await expect(
      adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'limit.png',
        imageWidth: 800,
        imageHeight: 1000,
        config: makeConfig(codeStub.baseUrl),
      }),
    ).rejects.toMatchObject({ category: 'task_failed', retryable: false });
  });

  it('blocks metadata baseUrl and rejects public->loopback full_zip_url SSRF', async () => {
    const adapter = createMinerUAdapter();
    await expect(
      adapter.testConnection(makeConfig('http://169.254.169.254')),
    ).resolves.toMatchObject({ ok: false, errorCategory: 'upstream' });

    const ssrfStub = await startMinerUStubServer({
      expectedApiKey: 'mineru-secret-token-9988',
      onBatch() {
        return {
          pollSequence: ['done'],
          itemPlan: () => ({
            state: 'done',
            zipUrl: 'http://169.254.169.254/latest/meta-data.zip',
          }),
        };
      },
    });
    stubs.push(ssrfStub);

    const results = await adapter.recognizeBatch!({
      config: makeConfig(ssrfStub.baseUrl),
      pages: [
        {
          imageBytes: TINY_PNG,
          mimeType: 'image/png',
          filename: 'ssrf.png',
          imageWidth: 800,
          imageHeight: 1000,
          config: makeConfig(ssrfStub.baseUrl),
        },
      ],
    });
    expect(results[0]!.ok).toBe(false);
    if (!results[0]!.ok) {
      expect(results[0]!.error.category).toBe('upstream');
      expect(results[0]!.error.message).toMatch(/blocked/i);
    }
  });
});
