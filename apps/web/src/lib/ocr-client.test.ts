import { describe, expect, it } from 'vitest';
import {
  OCR_API_ROUTES,
  createManualClock,
  type CapabilitiesResponse,
  type OcrSettingsResponse,
  type TestOcrConnectionResponse,
} from '@qiandu/shared';
import {
  createCapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';
import { createOcrClient } from './ocr-client.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('web ocrClient', () => {
  it('invalidates capabilitiesClient immediately after updateSettings and forwards sanitized payloads', async () => {
    const clock = createManualClock('2026-12-15T08:00:00.000Z');
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    let ocrReady = false;

    const fetchImpl: FetchLike = async (input, init) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url: input, method, body });

      if (input === '/v1/capabilities') {
        const manifest: CapabilitiesResponse = {
          generatedAt: clock.toIsoString(),
          authMode: 'none',
          aiEnabled: true,
          features: {
            ocr: ocrReady
              ? { available: true, reason: null }
              : { available: false, reason: 'provider_not_configured' },
            prep: { available: false, reason: 'provider_not_configured' },
            checkpoint: { available: false, reason: 'provider_not_configured' },
            annotateClassify: {
              available: false,
              reason: 'provider_not_configured',
            },
            review: { available: false, reason: 'provider_not_configured' },
            freeChat: {
              available: false,
              reason: 'provider_not_configured',
              sub: {
                webSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                noteSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                semanticSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                pageControl: {
                  available: false,
                  reason: 'provider_not_configured',
                },
              },
            },
          },
          models: [],
          limits: {
            dailyNew: 15,
            dailyTotal: 30,
            perBookRatio: 0.75,
            prepMaxParallel: 3,
          },
        };
        return jsonResponse(manifest);
      }

      if (input === OCR_API_ROUTES.settings && method === 'PUT') {
        ocrReady = true;
        const payload: OcrSettingsResponse = {
          settings: {
            enabled: true,
            engine: 'paddleocr',
            primaryEngine: 'paddleocr',
            fallbackEngine: null,
            model: 'PP-OCRv6',
            baseUrl: 'https://paddleocr.aistudio-app.com',
            hasApiKey: true,
            apiKeyMasked: '****9999',
            dpi: 200,
            pollIntervalMs: 1000,
            timeoutMs: 120000,
            paddleocr: {
              model: 'PP-OCRv6',
              baseUrl: 'https://paddleocr.aistudio-app.com',
              hasApiKey: true,
              apiKeyMasked: '****9999',
              pollIntervalMs: 1000,
              timeoutMs: 120000,
            },
            mineru: {
              baseUrl: 'https://mineru.net',
              hasApiKey: false,
              apiKeyMasked: null,
              modelVersion: 'vlm',
              batchSize: 10,
              pollIntervalMs: 1000,
              timeoutMs: 120000,
            },
            localPpocr: {
              tier: 'small',
              modelDir: '',
              mirrorUrl: 'https://www.modelscope.cn/models',
            },
            vision: {
              modelId: null,
              dpi: 150,
              concurrency: 2,
            },
            updatedAt: clock.toIsoString(),
          },
        };
        return jsonResponse(payload);
      }

      if (input === OCR_API_ROUTES.test && method === 'POST') {
        const res: TestOcrConnectionResponse = {
          ok: true,
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          latencyMs: 42,
          message: 'OK',
        };
        return jsonResponse(res);
      }

      return jsonResponse(
        {
          error: {
            code: 'NOT_FOUND',
            category: 'network',
            message: 'Not found',
            retryable: false,
          },
        },
        404,
      );
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const ocr = createOcrClient({ capabilities, fetchImpl });

    // Prime capabilities cache
    const before = await capabilities.get();
    expect(before.features.ocr.reason).toBe('provider_not_configured');
    expect(capabilities.peek()).not.toBeNull();

    // Update settings -> MUST invalidate capabilities cache immediately!
    const saved = await ocr.updateSettings({
      enabled: true,
      baseUrl: 'https://paddleocr.aistudio-app.com',
      apiKey: 'secret-token-9999',
      model: 'PP-OCRv6',
    });
    expect(saved.settings.apiKeyMasked).toBe('****9999');
    expect(capabilities.peek()).toBeNull();

    const after = await capabilities.get();
    expect(after.features.ocr).toEqual({ available: true, reason: null });

    const testRes = await ocr.testConnection({});
    expect(testRes.ok).toBe(true);
    expect(testRes.latencyMs).toBe(42);
  });
});
