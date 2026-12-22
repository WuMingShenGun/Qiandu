import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, createManualClock } from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import { createAuthClient } from '../../web/src/lib/auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Minimal browser-equivalent same-origin cookie jar adapter wrapping Node fetch
 * against a live Qiandu server so the real frontend clients run over real HTTP.
 */
function createSameOriginFetch(baseUrl: string): {
  readonly fetchImpl: FetchLike;
  getCapabilitiesHttpCount(): number;
} {
  let cookiePair: string | null = null;
  let capabilitiesHttpCount = 0;

  const fetchImpl: FetchLike = async (input, init) => {
    if (input === API_ROUTES.capabilities) {
      capabilitiesHttpCount += 1;
    }

    const headers = new Headers(init?.headers);
    if (cookiePair !== null) {
      headers.set('cookie', cookiePair);
    }

    const response = await fetch(`${baseUrl}${input}`, {
      ...init,
      headers,
    });

    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      if (setCookie.includes('Max-Age=0')) {
        cookiePair = null;
      } else {
        const match = /qiandu_session=([^;]+)/.exec(setCookie);
        if (match && match[1]) {
          cookiePair = `qiandu_session=${match[1]}`;
        }
      }
    }

    return response;
  };

  return {
    fetchImpl,
    getCapabilitiesHttpCount: () => capabilitiesHttpCount,
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('real-HTTP frontend capabilities cache integration', () => {
  it('caches GET /v1/capabilities for 60s against a live server and invalidates immediately on auth and AI toggle changes', async () => {
    const clock = createManualClock('2026-12-14T20:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-int-caps-data-'),
      webDistDir: makeTempDir('qiandu-int-caps-web-'),
      authMode: 'password',
      ownerPassword: 'integration-password-1!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const transport = createSameOriginFetch(url);
    const capabilities = createCapabilitiesClient({
      clock,
      fetchImpl: transport.fetchImpl,
    });
    const auth = createAuthClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });

    // 1. Initial unauthenticated fetch returns auth_missing over real HTTP.
    const unauth1 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(1);
    expect(unauth1.generatedAt).toBe('2026-12-14T20:00:00.000Z');
    expect(unauth1.features.ocr).toEqual({
      available: false,
      reason: 'auth_missing',
    });
    expect(unauth1.limits).toEqual({
      dailyNew: 15,
      dailyTotal: 30,
      perBookRatio: 0.75,
      prepMaxParallel: 3,
    });

    // 2. Within 59s, cache serves without hitting HTTP server again.
    clock.advanceBy(59_000);
    const unauthCached = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(1);
    expect(unauthCached.generatedAt).toBe('2026-12-14T20:00:00.000Z');

    // 3. At 60s, cache expires and issues HTTP request #2 with fresh server timestamp.
    clock.advanceBy(1_000);
    const unauthRefreshed = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(2);
    expect(unauthRefreshed.generatedAt).toBe('2026-12-14T20:01:00.000Z');

    // 4. Logging in via real authClient immediately invalidates cache (0ms later -> HTTP request #3).
    await auth.login({ password: 'integration-password-1!' });
    const authed = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(3);
    expect(authed.aiEnabled).toBe(true);
    expect(authed.features.ocr).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    // Within 59s after login, cached authenticated manifest is reused.
    clock.advanceBy(30_000);
    await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(3);

    // 5. Toggling global AI master switch off immediately invalidates cache -> HTTP request #4 returns ai_off.
    await auth.setAiEnabled(false);
    const aiOff = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(4);
    expect(aiOff.aiEnabled).toBe(false);
    expect(aiOff.features.ocr).toEqual({
      available: false,
      reason: 'ai_off',
    });

    // 6. Logging out immediately invalidates cache -> HTTP request #5 returns auth_missing.
    await auth.logout();
    const afterLogout = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(5);
    expect(afterLogout.features.ocr).toEqual({
      available: false,
      reason: 'auth_missing',
    });
  });
});
