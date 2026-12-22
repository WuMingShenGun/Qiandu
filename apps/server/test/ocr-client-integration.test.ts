import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, createManualClock } from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';
import { createOcrClient } from '../../web/src/lib/ocr-client.ts';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from './paddleocr-stub.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const stubServers: PaddleOcrStubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('real-HTTP web ocrClient & capabilities cache invalidation integration', () => {
  it('saves PaddleOCR settings, invalidates capabilities cache immediately, and executes sanitized connectivity probe over live HTTP', async () => {
    const clock = createManualClock('2026-12-15T09:00:00.000Z');
    const stub = await startPaddleOcrStubServer({
      expectedApiKey: 'web-client-key-2468',
    });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-web-ocr-int-data-'),
      webDistDir: makeTempDir('qiandu-web-ocr-int-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    let capabilitiesFetches = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      if (input === API_ROUTES.capabilities) {
        capabilitiesFetches += 1;
      }
      return fetch(`${url}${input}`, init);
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const ocrClient = createOcrClient({ capabilities, fetchImpl });

    // 1. Cached initial capabilities -> provider_not_configured
    const initialCaps = await capabilities.get();
    expect(capabilitiesFetches).toBe(1);
    expect(initialCaps.features.ocr).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    // 2. Save OCR config -> cache invalidated immediately (0ms elapsed -> fetch #2!)
    const updated = await ocrClient.updateSettings({
      enabled: true,
      model: 'PP-OCRv6',
      baseUrl: stub.baseUrl,
      apiKey: 'web-client-key-2468',
      pollIntervalMs: 20,
    });
    expect(updated.settings.hasApiKey).toBe(true);
    expect(updated.settings.apiKeyMasked).toBe('****2468');

    const refreshedCaps = await capabilities.get();
    expect(capabilitiesFetches).toBe(2);
    expect(refreshedCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    // 3. Connectivity test succeeds cleanly over live HTTP
    const probe = await ocrClient.testConnection({});
    expect(probe.ok).toBe(true);
    expect(probe.model).toBe('PP-OCRv6');
  });
});
