import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  CAPABILITY_REASON_CODES,
  createManualClock,
  type AiEnabledSettingResponse,
  type ApiErrorBody,
  type CapabilitiesResponse,
  type FeatureCapability,
} from '@qiandu/shared';
import { createCapabilitiesService } from '../capabilities/capabilities-service.ts';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectAllFeatures(caps: CapabilitiesResponse): FeatureCapability[] {
  return [
    caps.features.ocr,
    caps.features.prep,
    caps.features.checkpoint,
    caps.features.annotateClassify,
    caps.features.review,
    {
      available: caps.features.freeChat.available,
      reason: caps.features.freeChat.reason,
    },
    caps.features.freeChat.sub.webSearch,
    caps.features.freeChat.sub.noteSearch,
    caps.features.freeChat.sub.semanticSearch,
    caps.features.freeChat.sub.pageControl,
  ];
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

describe('GET /v1/capabilities and persisted AI master toggle', () => {
  it('reads and strictly patches privacy and reading settings', async () => {
    const clock = createManualClock('2026-12-14T17:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-privacy-data-'),
      webDistDir: makeTempDir('qiandu-privacy-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();
    const route = '/v1/settings/privacy';
    const initial = await fetch(`${url}${route}`);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      allowAiReadNotes: false,
      autoClassifyNotes: true,
      researchEnhancedMode: false,
      updatedAt: '2026-12-14T17:00:00.000Z',
    });
    const update = await fetch(`${url}${route}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        allowAiReadNotes: true,
        researchEnhancedMode: true,
      }),
    });
    expect(update.status).toBe(200);
    expect(await update.json()).toEqual({
      allowAiReadNotes: true,
      autoClassifyNotes: true,
      researchEnhancedMode: true,
      updatedAt: '2026-12-14T17:00:00.000Z',
    });
    clock.advanceBy(1000);
    const changed = await fetch(`${url}${route}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoClassifyNotes: false }),
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { updatedAt: string }).updatedAt).toBe(
      '2026-12-14T17:00:01.000Z',
    );
    const head = await fetch(`${url}${route}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(
      (
        await fetch(`${url}${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${url}${route}`, {
          method: 'PATCH',
          headers: { 'content-type': 'text/plain' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    for (const body of [{}, { unknown: true }, { autoClassifyNotes: 'yes' }]) {
      const invalid = await fetch(`${url}${route}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(invalid.status).toBe(400);
      expect(((await invalid.json()) as ApiErrorBody).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }
  });

  it('returns auth_missing when unauthenticated under password mode, transitions through provider_not_configured and ai_off, and persists across restart', async () => {
    const dataDir = makeTempDir('qiandu-caps-data-');
    const webDistDir = makeTempDir('qiandu-caps-web-');
    const clock = createManualClock('2026-12-14T15:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'owner-caps-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Unauthenticated request returns 200 with zero private models/config and reason='auth_missing'.
    const unauthRes = await fetch(`${url}${API_ROUTES.capabilities}`);
    expect(unauthRes.status).toBe(200);
    const unauthCaps = (await unauthRes.json()) as CapabilitiesResponse;
    expect(unauthCaps.generatedAt).toBe('2026-12-14T15:00:00.000Z');
    expect(unauthCaps.authMode).toBe('password');
    expect(unauthCaps.aiEnabled).toBe(false);
    expect(unauthCaps.models).toEqual([]);
    for (const feature of collectAllFeatures(unauthCaps)) {
      expect(feature).toEqual({ available: false, reason: 'auth_missing' });
      expect(CAPABILITY_REASON_CODES).toContain(feature.reason);
    }

    // Mutating AI toggle without authentication fails with 401.
    const unauthToggle = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });
    expect(unauthToggle.status).toBe(401);
    const unauthPrivacy = await fetch(`${url}/v1/settings/privacy`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowAiReadNotes: true }),
    });
    expect(unauthPrivacy.status).toBe(401);

    // Log in and inspect authenticated capabilities (AI on by default, no providers yet).
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-caps-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    clock.advanceBy(2000);
    const authedCapsRes = await fetch(`${url}${API_ROUTES.capabilities}`, {
      headers: { cookie: cookiePair },
    });
    expect(authedCapsRes.status).toBe(200);
    const authedCaps = (await authedCapsRes.json()) as CapabilitiesResponse;
    expect(authedCaps.generatedAt).toBe('2026-12-14T15:00:02.000Z');
    expect(authedCaps.authMode).toBe('password');
    expect(authedCaps.aiEnabled).toBe(true);
    expect(authedCaps.models).toEqual([]);
    expect(authedCaps.limits).toEqual({
      dailyNew: 15,
      dailyTotal: 30,
      perBookRatio: 0.75,
      prepMaxParallel: 3,
    });
    expect(authedCaps.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
    expect(authedCaps.features.checkpoint).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
    expect(authedCaps.features.annotateClassify).toEqual({
      available: false,
      reason: 'feature_disabled',
    });
    expect(authedCaps.features.freeChat).toEqual({
      available: false,
      reason: 'provider_not_configured',
      sub: {
        noteSearch: { available: false, reason: 'provider_not_configured' },
        pageControl: { available: false, reason: 'provider_not_configured' },
        semanticSearch: { available: false, reason: 'provider_not_configured' },
        webSearch: { available: false, reason: 'provider_not_configured' },
      },
    });

    // Invalid payload rejected cleanly.
    const badToggle = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ aiEnabled: 'nope' }),
    });
    expect(badToggle.status).toBe(400);
    expect(((await badToggle.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // Toggle global AI off -> capabilities immediately report reason='ai_off'.
    clock.advanceBy(3000);
    const disableRes = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ aiEnabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect((await disableRes.json()) as AiEnabledSettingResponse).toEqual({
      aiEnabled: false,
      updatedAt: '2026-12-14T15:00:05.000Z',
    });

    const aiOffCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, {
        headers: { cookie: cookiePair },
      })
    ).json()) as CapabilitiesResponse;
    expect(aiOffCaps.aiEnabled).toBe(false);
    for (const feature of collectAllFeatures(aiOffCaps)) {
      expect(feature).toEqual({ available: false, reason: 'ai_off' });
    }

    // Restart server against the same dataDir -> aiEnabled=false persists!
    await server.stop();
    const restarted = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      clock,
    });
    runningServers.push(restarted);
    const restartedAddr = await restarted.start();

    const persistedCaps = (await (
      await fetch(`${restartedAddr.url}${API_ROUTES.capabilities}`, {
        headers: { cookie: cookiePair },
      })
    ).json()) as CapabilitiesResponse;
    expect(persistedCaps.aiEnabled).toBe(false);
    expect(persistedCaps.features.prep).toEqual({
      available: false,
      reason: 'ai_off',
    });

    // Re-enable AI -> returns to provider_not_configured.
    const reenable = await fetch(
      `${restartedAddr.url}${API_ROUTES.settingsAiEnabled}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: cookiePair },
        body: JSON.stringify({ aiEnabled: true }),
      },
    );
    expect(reenable.status).toBe(200);

    const backOnCaps = (await (
      await fetch(`${restartedAddr.url}${API_ROUTES.capabilities}`, {
        headers: { cookie: cookiePair },
      })
    ).json()) as CapabilitiesResponse;
    expect(backOnCaps.aiEnabled).toBe(true);
    expect(backOnCaps.features.freeChat.sub.webSearch).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
  });

  it('serves authenticated capabilities immediately under AUTH_MODE=none', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-caps-none-'),
      webDistDir: makeTempDir('qiandu-caps-none-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T16:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const caps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(caps.authMode).toBe('none');
    expect(caps.aiEnabled).toBe(true);
    expect(caps.features.ocr).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
  });

  it('reports acp_auth_required when all configured models require ACP auth, and model_unavailable otherwise', () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-caps-acp-'));
    const clock = createManualClock('2026-12-14T16:30:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      const acpAuthOnly = createCapabilitiesService({
        db: handle.db,
        clock,
        authMode: 'none',
        listConfiguredModels: () => [
          {
            id: 'acp-gemini',
            providerId: 'prov-1',
            providerKind: 'acp',
            displayName: 'Gemini CLI',
            available: false,
            reason: 'acp_auth_required',
          },
        ],
      });
      const acpCaps = acpAuthOnly.getCapabilities({ authenticated: true });
      // OCR uses its own PaddleOCR config independent of ACP chat models.
      expect(acpCaps.features.ocr).toEqual({
        available: false,
        reason: 'provider_not_configured',
      });
      for (const feature of [
        acpCaps.features.prep,
        acpCaps.features.checkpoint,
        acpCaps.features.review,
      ]) {
        expect(feature).toEqual({
          available: false,
          reason: 'acp_auth_required',
        });
      }
      expect(acpCaps.features.freeChat).toMatchObject({
        available: false,
        reason: 'acp_auth_required',
        sub: { noteSearch: { reason: 'acp_auth_required' } },
      });
      expect(acpCaps.features.annotateClassify.reason).toBe('feature_disabled');

      const mixedUnavailable = createCapabilitiesService({
        db: handle.db,
        clock,
        authMode: 'none',
        listConfiguredModels: () => [
          {
            id: 'acp-gemini',
            providerId: 'prov-1',
            providerKind: 'acp',
            displayName: 'Gemini CLI',
            available: false,
            reason: 'acp_auth_required',
          },
          {
            id: 'http-gpt',
            providerId: 'prov-2',
            providerKind: 'http',
            displayName: 'GPT',
            available: false,
            reason: 'model_unavailable',
          },
        ],
      });
      const mixedCaps = mixedUnavailable.getCapabilities({
        authenticated: true,
      });
      expect(mixedCaps.features.prep).toEqual({
        available: false,
        reason: 'model_unavailable',
      });
    } finally {
      handle.close();
    }
  });
});
