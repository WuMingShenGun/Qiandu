import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from '../../test/paddleocr-stub.ts';
import { OcrEngineError } from './ocr-engine.ts';
import {
  createPaddleOcrAdapter,
  validateOcrBaseUrl,
  validateResultJsonUrl,
} from './paddleocr-adapter.ts';
import { parsePaddleOcrResultPayload } from './wordbox-layout.ts';

const stubs: PaddleOcrStubServer[] = [];
const auxServers: Server[] = [];

// Minimal valid 1x1 white PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  'base64',
);

afterEach(async () => {
  while (stubs.length > 0) {
    await stubs.pop()?.close();
  }
  while (auxServers.length > 0) {
    const srv = auxServers.pop();
    if (srv) {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

describe('PaddleOCR official async adapter & word-box alignment', () => {
  it('retries transient connection and polling errors without replaying an ambiguous submission', async () => {
    const config = {
      engine: 'paddleocr',
      model: 'PaddleOCR-VL-1.8',
      baseUrl: 'https://ocr.example.org',
      apiKey: 'test-ocr-only',
      pollIntervalMs: 20,
      timeoutMs: 5000,
    } as const;
    const failure = (code: string) =>
      new TypeError('fetch failed', { cause: { code } });
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(failure('EAI_AGAIN'))
      .mockResolvedValueOnce(Response.json({ jobId: 'job' }))
      .mockRejectedValueOnce(failure('ECONNRESET'))
      .mockResolvedValueOnce(Response.json({ state: 'done', result: {} }))
      .mockRejectedValue(failure('ECONNRESET'));
    try {
      const adapter = createPaddleOcrAdapter();
      expect(await adapter.testConnection(config)).toMatchObject({ ok: true });
      expect(await adapter.testConnection(config)).toMatchObject({
        ok: false,
        errorCategory: 'network',
        message: expect.stringContaining('提交任务失败（ECONNRESET）'),
      });
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual([
        'POST',
        'POST',
        'GET',
        'GET',
        'POST',
      ]);
    } finally {
      request.mockRestore();
    }
  });

  it('validates custom baseUrl rejecting credentials, query, hash, non-http schemes, and metadata IP 169.254.169.254 while allowing 127.0.0.1', () => {
    expect(validateOcrBaseUrl('https://paddleocr.aistudio-app.com/')).toBe(
      'https://paddleocr.aistudio-app.com',
    );
    expect(validateOcrBaseUrl('http://127.0.0.1:8080/custom/')).toBe(
      'http://127.0.0.1:8080/custom',
    );

    expect(() => validateOcrBaseUrl('ftp://127.0.0.1:8080')).toThrow(/http/i);
    expect(() =>
      validateOcrBaseUrl('https://user:pass@paddleocr.aistudio-app.com'),
    ).toThrow(/credential/i);
    expect(() =>
      validateOcrBaseUrl('https://paddleocr.aistudio-app.com?key=123'),
    ).toThrow(/query|hash/i);
    expect(() =>
      validateOcrBaseUrl('https://paddleocr.aistudio-app.com#frag'),
    ).toThrow(/query|hash/i);
    expect(() => validateOcrBaseUrl('http://169.254.169.254')).toThrow(
      /metadata|blocked|disallowed/i,
    );
    expect(() =>
      validateOcrBaseUrl('http://[::ffff:169.254.169.254]/latest'),
    ).toThrow(/metadata|blocked|disallowed/i);

    const gcpMetadataHost = ['metadata', 'google', 'internal'].join('.');
    expect(() => validateOcrBaseUrl(`http://${gcpMetadataHost}`)).toThrow(
      /metadata|blocked|disallowed/i,
    );
    expect(() => validateOcrBaseUrl('http://[fe80::1]/latest')).toThrow(
      /metadata|blocked|disallowed/i,
    );
    expect(() => validateOcrBaseUrl('http://[febf::1234]/latest')).toThrow(
      /metadata|blocked|disallowed/i,
    );
    expect(() =>
      validateOcrBaseUrl('http://[fd00:ec2::254]/latest/meta-data/'),
    ).toThrow(/metadata|blocked|disallowed/i);
  });

  it('enforces SSRF boundaries in validateResultJsonUrl for public vs loopback baseUrl and blocks metadata hosts always', async () => {
    const publicBase = 'https://paddleocr.aistudio-app.com';
    const loopbackBase = 'http://127.0.0.1:8080';
    const gcpMetadataHost = ['metadata', 'google', 'internal'].join('.');
    const rfc1918A = ['10', '0', '0', '1'].join('.');
    const rfc1918B = ['172', '16', '0', '1'].join('.');
    const rfc1918C = ['192', '168', '1', '10'].join('.');

    // Public baseUrl ALLOWS public resultUrl.
    expect(
      validateResultJsonUrl(
        'https://cdn.example.com/results/1.json',
        publicBase,
      ).href,
    ).toBe('https://cdn.example.com/results/1.json');

    // Public baseUrl MUST REJECT loopback, private RFC1918, IPv6 ULA, and metadata hosts!
    for (const blockedUrl of [
      'http://127.0.0.1:3721/v1/health',
      'http://[::1]:3721/v1/health',
      'http://localhost:3721/v1/health',
      'http://[::ffff:127.0.0.1]:3721/v1/health',
      `http://${rfc1918A}/secret.json`,
      `http://${rfc1918B}/secret.json`,
      `http://${rfc1918C}/secret.json`,
      `http://[::ffff:${rfc1918C}]/secret.json`,
      'http://[fc00::1]/secret.json',
      'http://[fd12:3456::1]/secret.json',
      'http://169.254.169.254/latest/meta-data/',
      `http://${gcpMetadataHost}/computeMetadata/v1/`,
      'http://[fe80::1]/latest',
      'http://[fd00:ec2::254]/latest',
    ]) {
      expect(() => validateResultJsonUrl(blockedUrl, publicBase)).toThrow(
        OcrEngineError,
      );
    }

    // Loopback baseUrl STILL ALLOWS loopback resultUrl (local test stub / local PaddleOCR),
    // while STILL rejecting metadata & link-local hosts!
    expect(
      validateResultJsonUrl('http://127.0.0.1:9000/artifact.json', loopbackBase)
        .href,
    ).toBe('http://127.0.0.1:9000/artifact.json');
    expect(
      validateResultJsonUrl('http://[::1]:9000/artifact.json', loopbackBase)
        .href,
    ).toBe('http://[::1]:9000/artifact.json');
    expect(
      validateResultJsonUrl('http://localhost:9000/artifact.json', loopbackBase)
        .href,
    ).toBe('http://localhost:9000/artifact.json');

    for (const metadataUrl of [
      'http://169.254.169.254/latest',
      `http://${gcpMetadataHost}/computeMetadata/v1/`,
      'http://[fe80::1]/latest',
      'http://[fd00:ec2::254]/latest',
    ]) {
      expect(() => validateResultJsonUrl(metadataUrl, loopbackBase)).toThrow(
        OcrEngineError,
      );
    }

    // End-to-end adapter rejects blocked metadata resultUrl returned by upstream.
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'ssrf-test-key',
      onSubmit() {
        return {
          pollStatuses: ['done'],
          resultJsonUrl: 'http://[fd00:ec2::254]/latest/meta-data/',
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter();
    await expect(
      adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-ssrf.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: 'ssrf-test-key',
          pollIntervalMs: 20,
          timeoutMs: 2000,
        },
      }),
    ).rejects.toMatchObject({
      category: 'upstream',
    });
  });

  it('submits PP-OCRv6 job with returnWordBox=true, polls pending->running->done, normalizes polygon & [x,y,w,h] word boxes to [0..1], and aligns character offsets strictly', async () => {
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'paddle-secret-token-9988',
      onSubmit() {
        return {
          pollStatuses: ['pending', 'running', 'done'],
          resultPayload: {
            ocrResults: [
              {
                prunedResult: {
                  rec_texts: ['潜读系统支持 OCR', 'Second paragraph text'],
                  rec_scores: [0.98, 0.96],
                  text_word: [
                    ['潜读', '系统', '支持', 'OCR'],
                    ['Second', 'paragraph', 'text'],
                  ],
                  text_word_region: [
                    [
                      [
                        [100, 100],
                        [200, 100],
                        [200, 140],
                        [100, 140],
                      ],
                      [
                        [205, 100],
                        [305, 100],
                        [305, 140],
                        [205, 140],
                      ],
                      [
                        [310, 100],
                        [410, 100],
                        [410, 140],
                        [310, 140],
                      ],
                      [
                        [420, 100],
                        [520, 100],
                        [520, 140],
                        [420, 140],
                      ],
                    ],
                    [
                      [
                        [100, 360],
                        [220, 360],
                        [220, 400],
                        [100, 400],
                      ],
                      [
                        [230, 360],
                        [420, 360],
                        [420, 400],
                        [230, 400],
                      ],
                      [
                        [430, 360],
                        [510, 360],
                        [510, 400],
                        [430, 400],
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
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter();
    const result = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'page-1.png',
      imageWidth: 1000,
      imageHeight: 2000,
      config: {
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey: 'paddle-secret-token-9988',
        pollIntervalMs: 20,
        timeoutMs: 5000,
      },
    });

    // Verify wire protocol: multipart PNG upload + PP-OCRv6 + returnWordBox=true + 3 polls
    expect(stub.submissions).toHaveLength(1);
    expect(stub.submissions[0]!.model).toBe('PP-OCRv6');
    expect(stub.submissions[0]!.optionalPayload).toMatchObject({
      returnWordBox: true,
    });
    expect(stub.submissions[0]!.isPngHeader).toBe(true);
    expect(stub.polls).toHaveLength(3);

    expect(result.canonicalText).toBe(
      '潜读系统支持OCR\n\nSecond paragraph text',
    );
    expect(result.paragraphs).toHaveLength(2);
    expect(result.wordBoxes).toHaveLength(7);

    // Every single word box MUST strictly match canonicalText slice and normalized [0..1] coords!
    for (const box of result.wordBoxes) {
      expect(result.canonicalText.slice(box.startOffset, box.endOffset)).toBe(
        box.text,
      );
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x).toBeLessThanOrEqual(1);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeLessThanOrEqual(1);
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
    }

    expect(result.wordBoxes[0]).toMatchObject({
      text: '潜读',
      x: 0.1,
      y: 0.05,
      width: 0.1,
      height: 0.02,
    });
    expect(result.wordBoxes[4]).toMatchObject({
      text: 'Second',
      x: 0.1,
      y: 0.18,
      width: 0.12,
      height: 0.02,
    });
  });

  it('parses official PP-OCRv6 returnWordBox pruned.text_word_boxes and pruned.rec_polys preserving exact per-word coordinates', async () => {
    // Non-proportional spacing and widths: proportional splitBoxAcrossTokens would put "I" at ~1/14th of line width with zero gap.
    const officialPayload = {
      ocrResults: [
        {
          prunedResult: {
            rec_texts: ['I read', 'Fallback line'],
            rec_scores: [0.99, 0.95],
            rec_polys: [
              [
                [100, 100],
                [600, 100],
                [600, 150],
                [100, 150],
              ],
              [
                [120, 300],
                [520, 300],
                [520, 340],
                [120, 340],
              ],
            ],
            text_word: [['I', 'read'], []],
            text_word_boxes: [
              [
                [100, 100, 120, 150],
                [
                  [350, 100],
                  [600, 100],
                  [600, 150],
                  [350, 150],
                ],
              ],
              [],
            ],
          },
        },
      ],
    };

    const parsed = parsePaddleOcrResultPayload({
      payload: officialPayload,
      model: 'PP-OCRv6',
      fallbackWidth: 1000,
      fallbackHeight: 1000,
    });

    expect(parsed.canonicalText).toBe('I read\n\nFallback line');
    expect(parsed.wordBoxes).toHaveLength(4);
    for (const box of parsed.wordBoxes) {
      expect(parsed.canonicalText.slice(box.startOffset, box.endOffset)).toBe(
        box.text,
      );
    }

    // Exact text_word_boxes preserved (xyxy for "I", 4-point polygon for "read")!
    expect(parsed.wordBoxes[0]).toMatchObject({
      text: 'I',
      x: 0.1,
      y: 0.1,
      width: 0.02,
      height: 0.05,
    });
    expect(parsed.wordBoxes[1]).toMatchObject({
      text: 'read',
      x: 0.35,
      y: 0.1,
      width: 0.25,
      height: 0.05,
      polygon: [
        [0.35, 0.1],
        [0.6, 0.1],
        [0.6, 0.15],
        [0.35, 0.15],
      ],
    });

    // Line 2 has no word boxes and no dt_polys/rec_boxes, so rec_polys provides exact line geometry!
    expect(parsed.wordBoxes[2]).toMatchObject({
      text: 'Fallback',
      x: 0.12,
      y: 0.3,
      height: 0.04,
    });
    expect(parsed.wordBoxes[3]).toMatchObject({
      text: 'line',
      y: 0.3,
      height: 0.04,
    });
    expect(parsed.wordBoxes[3]!.x + parsed.wordBoxes[3]!.width).toBeCloseTo(
      0.52,
      5,
    );

    // Also verify end-to-end through the adapter with text_word_boxes + rec_polys.
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'wordbox-official-key',
      onSubmit() {
        return {
          pollStatuses: ['done'],
          resultPayload: officialPayload,
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter();
    const res = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'official-wordbox.png',
      imageWidth: 1000,
      imageHeight: 1000,
      config: {
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey: 'wordbox-official-key',
        pollIntervalMs: 20,
        timeoutMs: 5000,
      },
    });
    expect(res.wordBoxes[0]).toMatchObject({ text: 'I', x: 0.1, width: 0.02 });
    expect(res.wordBoxes[1]).toMatchObject({
      text: 'read',
      x: 0.35,
      width: 0.25,
    });
  });

  it('supports [x, y, width, height] word boxes, PaddleOCR-VL-1.8 layout parsing, and cross-origin resultUrl.jsonUrl without forwarding API keys', async () => {
    // Separate origin server hosting pre-signed jsonUrl artifact -> must NEVER receive Authorization!
    let externalAuthHeader: string | undefined = 'not-called';
    const externalJsonServer = createServer((req, res) => {
      externalAuthHeader =
        typeof req.headers.authorization === 'string'
          ? req.headers.authorization
          : undefined;
      const body = JSON.stringify({
        layoutParsingResults: [
          {
            prunedResult: {
              parsing_res_list: [
                {
                  block_label: 'doc_title',
                  block_content: '# Chapter One',
                  block_bbox: [100, 100, 500, 160],
                },
                {
                  block_label: 'text',
                  block_content: 'Deep reading builds durable memory.',
                  block_bbox: [100, 220, 900, 280],
                },
              ],
            },
          },
        ],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
    auxServers.push(externalJsonServer);
    await new Promise<void>((resolve) =>
      externalJsonServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const extPort = (externalJsonServer.address() as AddressInfo).port;
    const externalJsonUrl = `http://127.0.0.1:${extPort}/artifact.json`;

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'vl-secret-key-4321',
      onSubmit(sub) {
        if (sub.model === 'PaddleOCR-VL-1.8') {
          return {
            pollStatuses: ['done'],
            resultJsonUrl: externalJsonUrl,
          };
        }
        return {
          pollStatuses: ['done'],
          resultPayload: {
            words: [
              { text: 'Alpha', bbox: [50, 100, 150, 40], confidence: 0.97 },
              { text: 'Beta', bbox: [220, 100, 120, 40], confidence: 0.95 },
            ],
          },
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter();

    // 1. PP-OCRv6 with [x, y, width, height] word boxes
    const xywhRes = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'page-xywh.png',
      imageWidth: 1000,
      imageHeight: 1000,
      config: {
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey: 'vl-secret-key-4321',
        pollIntervalMs: 20,
        timeoutMs: 5000,
      },
    });
    expect(xywhRes.canonicalText).toBe('Alpha Beta');
    expect(xywhRes.wordBoxes[0]).toMatchObject({
      text: 'Alpha',
      startOffset: 0,
      endOffset: 5,
      x: 0.05,
      y: 0.1,
      width: 0.15,
      height: 0.04,
    });
    expect(xywhRes.wordBoxes[1]).toMatchObject({
      text: 'Beta',
      startOffset: 6,
      endOffset: 10,
      x: 0.22,
      y: 0.1,
      width: 0.12,
      height: 0.04,
    });

    // 2. PaddleOCR-VL-1.8 layout/markdown path via cross-origin jsonUrl
    const vlRes = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'page-vl.png',
      imageWidth: 1000,
      imageHeight: 1000,
      config: {
        engine: 'paddleocr',
        model: 'PaddleOCR-VL-1.8',
        baseUrl: stub.baseUrl,
        apiKey: 'vl-secret-key-4321',
        pollIntervalMs: 20,
        timeoutMs: 5000,
      },
    });

    expect(externalAuthHeader).toBeUndefined();
    expect(vlRes.model).toBe('PaddleOCR-VL-1.8');
    expect(vlRes.paragraphs).toHaveLength(2);
    expect(vlRes.canonicalText).toContain('Chapter One');
    expect(vlRes.canonicalText).toContain(
      'Deep reading builds durable memory.',
    );
    expect(vlRes.wordBoxes.length).toBeGreaterThanOrEqual(5);
    for (const box of vlRes.wordBoxes) {
      expect(vlRes.canonicalText.slice(box.startOffset, box.endOffset)).toBe(
        box.text,
      );
    }
  });

  it('downloads and parses multi-line JSONL payloads from resultUrl.jsonUrl alongside single-JSON payloads', async () => {
    const jsonlServer = createServer((req, res) => {
      if (req.url === '/bad.jsonl') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{"result":{"ocrResults":[]}}\n{not valid json\n');
        return;
      }
      const line1 = JSON.stringify({
        result: {
          ocrResults: [
            {
              prunedResult: {
                rec_texts: ['First JSONL line'],
                rec_scores: [0.99],
                text_word: [['First', 'JSONL', 'line']],
                text_word_boxes: [
                  [
                    [100, 100, 200, 140],
                    [210, 100, 330, 140],
                    [340, 100, 420, 140],
                  ],
                ],
              },
            },
          ],
        },
      });
      const line2 = JSON.stringify({
        result: {
          ocrResults: [
            {
              prunedResult: {
                rec_texts: ['Second JSONL paragraph'],
                rec_scores: [0.97],
                text_word: [['Second', 'JSONL', 'paragraph']],
                text_word_boxes: [
                  [
                    [100, 340, 230, 380],
                    [240, 340, 360, 380],
                    [370, 340, 560, 380],
                  ],
                ],
              },
            },
          ],
        },
      });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(`${line1}\r\n\n${line2}\n`);
    });
    auxServers.push(jsonlServer);
    await new Promise<void>((resolve) =>
      jsonlServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (jsonlServer.address() as AddressInfo).port;
    let serveBad = false;

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'jsonl-secret-key',
      onSubmit() {
        return {
          pollStatuses: ['done'],
          resultJsonUrl: serveBad
            ? `http://127.0.0.1:${port}/bad.jsonl`
            : `http://127.0.0.1:${port}/result.jsonl`,
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter();
    const res = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'page-jsonl.png',
      imageWidth: 1000,
      imageHeight: 1000,
      config: {
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey: 'jsonl-secret-key',
        pollIntervalMs: 20,
        timeoutMs: 5000,
      },
    });

    expect(res.canonicalText).toBe(
      'First JSONL line\n\nSecond JSONL paragraph',
    );
    expect(res.paragraphs).toHaveLength(2);
    expect(res.wordBoxes).toHaveLength(6);
    for (const box of res.wordBoxes) {
      expect(res.canonicalText.slice(box.startOffset, box.endOffset)).toBe(
        box.text,
      );
    }
    expect(res.wordBoxes[0]).toMatchObject({
      text: 'First',
      x: 0.1,
      y: 0.1,
      width: 0.1,
      height: 0.04,
    });
    expect(res.wordBoxes[3]).toMatchObject({
      text: 'Second',
      x: 0.1,
      y: 0.34,
      width: 0.13,
      height: 0.04,
    });

    // Malformed JSONL rejects cleanly as upstream error.
    serveBad = true;
    await expect(
      adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'page-bad-jsonl.png',
        imageWidth: 1000,
        imageHeight: 1000,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: 'jsonl-secret-key',
          pollIntervalMs: 20,
          timeoutMs: 5000,
        },
      }),
    ).rejects.toMatchObject({
      category: 'upstream',
    });
  });

  it('classifies 401->auth, 500->upstream, failed->task_failed, timeout/abort/redirect->network with zero API key leakage', async () => {
    const secretKey = 'super-sensitive-ocr-key-7777';
    let mode:
      'unauth' | 'server_error' | 'job_failed' | 'timeout' | 'redirect' =
      'unauth';
    let redirectTargetHit = false;

    const redirectTarget = createServer((_req, res) => {
      redirectTargetHit = true;
      res.writeHead(200);
      res.end('should never reach');
    });
    auxServers.push(redirectTarget);
    await new Promise<void>((resolve) =>
      redirectTarget.listen(0, '127.0.0.1', () => resolve()),
    );
    const redirectPort = (redirectTarget.address() as AddressInfo).port;

    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'different-key-when-unauth',
      echoKeyOnUnauthorized: true,
    });
    stubs.push(stub);

    const stub2 = await startPaddleOcrStubServer({
      expectedApiKey: secretKey,
      onSubmit() {
        if (mode === 'server_error') {
          return {
            submitStatusCode: 500,
            submitBody: {
              message: `Upstream crash with key ${secretKey}`,
            },
          };
        }
        if (mode === 'job_failed') {
          return {
            pollStatuses: ['failed'],
            errorMessage: `Engine error leaking ${secretKey}`,
          };
        }
        if (mode === 'timeout') {
          return {
            pollStatuses: ['running', 'running', 'running'],
            pollDelayMs: 200,
          };
        }
        if (mode === 'redirect') {
          return {
            redirectTo: `http://127.0.0.1:${redirectPort}/steal`,
          };
        }
        return {};
      },
    });
    stubs.push(stub2);

    const adapter = createPaddleOcrAdapter();

    // 1. 401 -> auth, NEVER leaks secretKey even when upstream echoes it!
    let err401: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p1.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 2000,
        },
      });
    } catch (e) {
      err401 = e;
    }
    expect(err401).toBeInstanceOf(OcrEngineError);
    expect((err401 as OcrEngineError).category).toBe('auth');
    expect((err401 as OcrEngineError).message).not.toContain(secretKey);

    // 2. 500 -> upstream, zero key leakage
    mode = 'server_error';
    let err500: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p2.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub2.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 2000,
        },
      });
    } catch (e) {
      err500 = e;
    }
    expect(err500).toBeInstanceOf(OcrEngineError);
    expect((err500 as OcrEngineError).category).toBe('upstream');
    expect((err500 as OcrEngineError).message).not.toContain(secretKey);

    // 3. Job failed -> task_failed, zero key leakage
    mode = 'job_failed';
    let errFailed: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p3.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub2.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 2000,
        },
      });
    } catch (e) {
      errFailed = e;
    }
    expect(errFailed).toBeInstanceOf(OcrEngineError);
    expect((errFailed as OcrEngineError).category).toBe('task_failed');
    expect((errFailed as OcrEngineError).message).not.toContain(secretKey);

    // 4. Timeout -> network
    mode = 'timeout';
    let errTimeout: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p4.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub2.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 120,
        },
      });
    } catch (e) {
      errTimeout = e;
    }
    expect(errTimeout).toBeInstanceOf(OcrEngineError);
    expect((errTimeout as OcrEngineError).category).toBe('network');

    // 5. Redirect blocked via redirect: 'error' -> target NEVER hit!
    mode = 'redirect';
    let errRedirect: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p5.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub2.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 2000,
        },
      });
    } catch (e) {
      errRedirect = e;
    }
    expect(errRedirect).toBeInstanceOf(OcrEngineError);
    expect((errRedirect as OcrEngineError).category).toBe('network');
    expect(redirectTargetHit).toBe(false);

    // 6. External AbortSignal mid-poll -> network + isAbort=true without hanging!
    mode = 'timeout';
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 40);
    let errAbort: unknown;
    try {
      await adapter.recognizePage(
        {
          imageBytes: TINY_PNG,
          mimeType: 'image/png',
          filename: 'p6.png',
          imageWidth: 100,
          imageHeight: 100,
          config: {
            engine: 'paddleocr',
            model: 'PP-OCRv6',
            baseUrl: stub2.baseUrl,
            apiKey: secretKey,
            pollIntervalMs: 20,
            timeoutMs: 5000,
          },
        },
        abortController.signal,
      );
    } catch (e) {
      errAbort = e;
    }
    expect(errAbort).toBeInstanceOf(OcrEngineError);
    expect((errAbort as OcrEngineError).category).toBe('network');
    expect((errAbort as OcrEngineError).isAbort).toBe(true);
    expect((errAbort as OcrEngineError).message).not.toContain(secretKey);
  });

  it('fails fast on unexpected non-pending poll states and avoids 0ms spin when timeout budget is exhausted', async () => {
    const secretKey = 'poll-hardening-secret-5544';
    const unexpectedStub = await startPaddleOcrStubServer({
      expectedApiKey: secretKey,
      onSubmit() {
        return {
          pollStatuses: ['expired_unknown_state'],
          errorMessage: `Unexpected state leaking ${secretKey}`,
        };
      },
    });
    stubs.push(unexpectedStub);

    const adapter = createPaddleOcrAdapter();
    const startedAt = Date.now();
    let unexpectedErr: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-unexpected.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: unexpectedStub.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 50,
          timeoutMs: 5000,
        },
      });
    } catch (e) {
      unexpectedErr = e;
    }

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(unexpectedStub.polls).toHaveLength(1);
    expect(unexpectedErr).toBeInstanceOf(OcrEngineError);
    expect((unexpectedErr as OcrEngineError).category).toBe('upstream');
    expect((unexpectedErr as OcrEngineError).message).toMatch(/unexpected/i);
    expect((unexpectedErr as OcrEngineError).message).not.toContain(secretKey);

    // Exhaust deadline right when first poll finishes (remainingMs <= 0 before sleep):
    // must immediately reject with timeout instead of spinning with sleep(0)!
    let pollCount = 0;
    const spinCheckServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/v2/ocr/jobs') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { jobId: 'spin_job' } }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v2/ocr/jobs/spin_job') {
        pollCount += 1;
        // Block event loop slightly past timeoutMs so remainingMs() === 0 before setTimeout fires.
        const end = Date.now() + 35;
        while (Date.now() < end) {
          // intentional sync spin to simulate event-loop lag right past deadline
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: { jobId: 'spin_job', state: 'running' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    auxServers.push(spinCheckServer);
    await new Promise<void>((resolve) =>
      spinCheckServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const spinPort = (spinCheckServer.address() as AddressInfo).port;

    let timeoutErr: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-spin.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: `http://127.0.0.1:${spinPort}`,
          apiKey: secretKey,
          pollIntervalMs: 20,
          timeoutMs: 25,
        },
      });
    } catch (e) {
      timeoutErr = e;
    }

    expect(pollCount).toBe(1);
    expect(timeoutErr).toBeInstanceOf(OcrEngineError);
    expect((timeoutErr as OcrEngineError).isTimeout).toBe(true);
    expect((timeoutErr as OcrEngineError).category).toBe('network');
  });

  it('retries Baidu HTTP 400 code 10010 queue-full responses and succeeds on attempt 3 with parsed word boxes', async () => {
    const apiKey = 'baidu-queue-retry-key-10010';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit(sub) {
        if (sub.index <= 2) {
          return {
            submitStatusCode: 400,
            submitBody: {
              traceId: `85de-${sub.index}`,
              code: 10010,
              msg: '任务提交队列已满，请稍后重试',
            },
          };
        }
        return {
          pollStatuses: ['done'],
          resultPayload: {
            ocrResults: [
              {
                prunedResult: {
                  rec_texts: ['Retry ok'],
                  rec_scores: [0.99],
                  text_word: [['Retry', 'ok']],
                  text_word_boxes: [
                    [
                      [100, 100, 300, 140],
                      [310, 100, 420, 140],
                    ],
                  ],
                },
              },
            ],
          },
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter({
      rateLimitBackoffMs: [5, 10, 20],
    });
    const result = await adapter.recognizePage({
      imageBytes: TINY_PNG,
      mimeType: 'image/png',
      filename: 'page-retry.png',
      imageWidth: 1000,
      imageHeight: 1000,
      config: {
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey,
        pollIntervalMs: 10,
        timeoutMs: 5000,
      },
    });

    expect(stub.submissions).toHaveLength(3);
    expect(result.canonicalText).toBe('Retry ok');
    expect(result.wordBoxes).toHaveLength(2);
    expect(result.wordBoxes[0]).toMatchObject({
      text: 'Retry',
      x: 0.1,
      y: 0.1,
      width: 0.2,
      height: 0.04,
    });
    expect(result.wordBoxes[1]).toMatchObject({
      text: 'ok',
      x: 0.31,
      y: 0.1,
      width: 0.11,
      height: 0.04,
    });
  });

  it('exhausts retries on HTTP 429 with Retry-After and persistent 400 code 10010, throwing sanitized RATE_LIMITED without leaking apiKey', async () => {
    const secretKey = 'rate-limit-secret-9988';
    let mode: '429' | '10010' = '429';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: secretKey,
      onSubmit() {
        if (mode === '429') {
          return {
            submitStatusCode: 429,
            submitHeaders: { 'retry-after': '0' },
            submitBody: {
              msg: `Too many requests for ${secretKey}`,
            },
          };
        }
        return {
          submitStatusCode: 400,
          submitBody: {
            traceId: '85de-persistent',
            code: 10010,
            msg: `任务提交队列已满，请稍后重试 ${secretKey}`,
          },
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter({
      rateLimitBackoffMs: [5, 10],
    });

    // 1. HTTP 429 with Retry-After: 0 exhausts retries (1 initial + 2 retries = 3 attempts)
    let err429: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-429.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 10,
          timeoutMs: 5000,
        },
      });
    } catch (e) {
      err429 = e;
    }
    expect(stub.submissions).toHaveLength(3);
    expect(err429).toBeInstanceOf(OcrEngineError);
    expect((err429 as OcrEngineError).code).toBe('RATE_LIMITED');
    expect((err429 as OcrEngineError).category).toBe('upstream');
    expect((err429 as OcrEngineError).retryable).toBe(true);
    expect((err429 as OcrEngineError).statusCode).toBe(429);
    expect((err429 as OcrEngineError).message).not.toContain(secretKey);

    // 2. Persistent 400 / code 10010 exhausts retries with Chinese msg preserved and secret redacted
    mode = '10010';
    let err10010: unknown;
    try {
      await adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-10010.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: secretKey,
          pollIntervalMs: 10,
          timeoutMs: 5000,
        },
      });
    } catch (e) {
      err10010 = e;
    }
    expect(stub.submissions).toHaveLength(6);
    expect(err10010).toBeInstanceOf(OcrEngineError);
    expect((err10010 as OcrEngineError).code).toBe('RATE_LIMITED');
    expect((err10010 as OcrEngineError).category).toBe('upstream');
    expect((err10010 as OcrEngineError).retryable).toBe(true);
    expect((err10010 as OcrEngineError).statusCode).toBe(400);
    expect((err10010 as OcrEngineError).message).toContain(
      '任务提交队列已满，请稍后重试',
    );
    expect((err10010 as OcrEngineError).message).not.toContain(secretKey);
  });

  it('fails immediately on 400 code 10010 inside testConnection without backoff retry stall', async () => {
    const apiKey = 'probe-queue-full-key';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit() {
        return {
          submitStatusCode: 400,
          submitBody: {
            traceId: '85de-probe',
            code: 10010,
            msg: '任务提交队列已满，请稍后重试',
          },
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter({
      rateLimitBackoffMs: [5_000, 10_000],
    });
    const startedAt = Date.now();
    const res = await adapter.testConnection({
      engine: 'paddleocr',
      model: 'PP-OCRv6',
      baseUrl: stub.baseUrl,
      apiKey,
      pollIntervalMs: 10,
      timeoutMs: 5000,
    });

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(stub.submissions).toHaveLength(1);
    expect(res).toMatchObject({
      ok: false,
      errorCategory: 'upstream',
    });
    expect(res.message).toContain('任务提交队列已满，请稍后重试');
    expect(res.message).not.toContain(apiKey);
  });

  it('honors Retry-After overriding small backoff and fast-fails when Retry-After exceeds remaining timeout budget', async () => {
    const apiKey = 'retry-after-budget-key';
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: apiKey,
      onSubmit() {
        return {
          submitStatusCode: 429,
          submitHeaders: { 'retry-after': '2' },
          submitBody: { msg: 'Slow down' },
        };
      },
    });
    stubs.push(stub);

    const adapter = createPaddleOcrAdapter({
      rateLimitBackoffMs: [5, 10],
    });
    const startedAt = Date.now();
    await expect(
      adapter.recognizePage({
        imageBytes: TINY_PNG,
        mimeType: 'image/png',
        filename: 'p-budget.png',
        imageWidth: 100,
        imageHeight: 100,
        config: {
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey,
          pollIntervalMs: 10,
          timeoutMs: 300,
        },
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryable: true,
    });
    // Must fast-fail on attempt 1 without sleeping because Retry-After (2000ms) > timeoutMs (300ms)!
    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(stub.submissions).toHaveLength(1);
  });
});
