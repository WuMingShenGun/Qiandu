import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  buildBookRoute,
  createManualClock,
  type ApiErrorBody,
  type CapabilitiesResponse,
  type OcrSettingsResponse,
  type TestOcrConnectionResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from '../../test/paddleocr-stub.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { OcrServiceError } from '../ocr/ocr-config-service.ts';
import { OcrEngineError, type OcrEngine } from '../ocr/ocr-engine.ts';
import { createQianduServer, type QianduServer } from './server.ts';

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

describe('OCR settings API, encrypted secret storage, connectivity test & capabilities reason codes', () => {
  it('enforces auth & CSRF guards, encrypts apiKey at rest with tail-4 masking, persists across restart, and drives exact /v1/capabilities reason codes', async () => {
    const dataDir = makeTempDir('qiandu-ocr-settings-data-');
    const webDistDir = makeTempDir('qiandu-ocr-settings-web-');
    const clock = createManualClock('2026-12-14T18:00:00.000Z');
    const apiKey = 'paddle-prod-secret-9876';

    const stub = await startPaddleOcrStubServer({ expectedApiKey: apiKey });
    stubServers.push(stub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'owner-ocr-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Unauthenticated requests fail closed with 401; capabilities report auth_missing.
    expect((await fetch(`${url}${OCR_API_ROUTES.settings}`)).status).toBe(401);
    expect(
      (
        await fetch(`${url}${OCR_API_ROUTES.test}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(401);

    const unauthCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(unauthCaps.features.ocr).toEqual({
      available: false,
      reason: 'auth_missing',
    });

    // Log in as owner.
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-ocr-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // Cross-site mutating request rejected by CSRF guard (403).
    const csrfRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: {
        cookie,
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(csrfRes.status).toBe(403);

    // 2. Initial defaults: enabled=true, unconfigured -> provider_not_configured.
    const initialRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      headers: { cookie },
    });
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as OcrSettingsResponse;
    expect(initialBody.settings).toMatchObject({
      enabled: true,
      engine: 'paddleocr',
      model: 'PP-OCRv6',
      baseUrl: 'https://paddleocr.aistudio-app.com',
      hasApiKey: false,
      apiKeyMasked: null,
      dpi: 200,
    });

    const unconfiguredCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(unconfiguredCaps.features.ocr).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    // 3. Reject invalid baseUrl (metadata IP & embedded credentials).
    const badMetaRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254' }),
    });
    expect(badMetaRes.status).toBe(400);

    const badCredRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://u:p@example.com' }),
    });
    expect(badCredRes.status).toBe(400);

    // 4. Save valid PaddleOCR settings -> instant effect, NEVER returns plaintext key, encrypts in SQLite!
    clock.advanceBy(2000);
    const saveRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        model: 'PP-OCRv6',
        baseUrl: `${stub.baseUrl}/`,
        apiKey,
        dpi: 180,
        pollIntervalMs: 25,
        timeoutMs: 5000,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(apiKey);
    const savedBody = JSON.parse(saveText) as OcrSettingsResponse;
    expect(savedBody.settings).toEqual({
      enabled: true,
      engine: 'paddleocr',
      primaryEngine: 'paddleocr',
      fallbackEngine: null,
      model: 'PP-OCRv6',
      baseUrl: stub.baseUrl,
      hasApiKey: true,
      apiKeyMasked: '****9876',
      dpi: 180,
      pollIntervalMs: 25,
      timeoutMs: 5000,
      paddleocr: {
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        hasApiKey: true,
        apiKeyMasked: '****9876',
        pollIntervalMs: 25,
        timeoutMs: 5000,
      },
      mineru: {
        baseUrl: 'https://mineru.net',
        hasApiKey: false,
        apiKeyMasked: null,
        modelVersion: 'vlm',
        batchSize: 10,
        pollIntervalMs: 1000,
        timeoutMs: 120_000,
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
      updatedAt: '2026-12-14T18:00:02.000Z',
    });

    // Raw SQLite row stores AEAD ciphertext, NEVER plaintext!
    const rawDbRow = server
      .getDatabase()!
      .db.prepare(
        'SELECT api_key_encrypted, api_key_masked FROM ocr_settings WHERE id = 1',
      )
      .get() as { api_key_encrypted: string; api_key_masked: string };
    expect(rawDbRow.api_key_encrypted.startsWith('v1:')).toBe(true);
    expect(rawDbRow.api_key_encrypted).not.toContain(apiKey);
    expect(rawDbRow.api_key_masked).toBe('****9876');

    // 5. Capabilities now report OCR available immediately (zero restart)!
    const readyCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(readyCaps.features.ocr).toEqual({ available: true, reason: null });
    expect(readyCaps.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    // 6. Per-book book_not_authorized check
    const form = new FormData();
    form.append(
      'file',
      new Blob(
        [
          Uint8Array.from(
            buildValidPdfFixture({
              pages: [{ lines: [{ text: 'Private text', y: 720 }] }],
            }),
          ),
        ],
        { type: 'application/pdf' },
      ),
      'private.pdf',
    );
    form.append('allowOutboundContent', 'false');
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      headers: { cookie },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;

    const bookBlockedCaps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(uploaded.book.id)}`,
        { headers: { cookie } },
      )
    ).json()) as CapabilitiesResponse;
    expect(bookBlockedCaps.features.ocr).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });

    // Authorize book -> OCR becomes available for that book too.
    await fetch(`${url}${buildBookRoute(uploaded.book.id)}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ allowOutboundContent: true }),
    });
    const bookAllowedCaps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(uploaded.book.id)}`,
        { headers: { cookie } },
      )
    ).json()) as CapabilitiesResponse;
    expect(bookAllowedCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    // 7. Toggle OCR feature switch OFF -> feature_disabled!
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const disabledCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(disabledCaps.features.ocr).toEqual({
      available: false,
      reason: 'feature_disabled',
    });

    // 8. Toggle global AI off -> ai_off takes precedence!
    await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });
    const aiOffCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(aiOffCaps.features.ocr).toEqual({
      available: false,
      reason: 'ai_off',
    });

    // Re-enable global AI & OCR, then restart server -> settings and encrypted key persist!
    await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: true }),
    });
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, model: 'PaddleOCR-VL-1.8' }),
    });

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

    const persistedRes = await fetch(
      `${restartedAddr.url}${OCR_API_ROUTES.settings}`,
      {
        headers: { cookie },
      },
    );
    const persisted = (await persistedRes.json()) as OcrSettingsResponse;
    expect(persisted.settings).toMatchObject({
      enabled: true,
      model: 'PaddleOCR-VL-1.8',
      baseUrl: stub.baseUrl,
      hasApiKey: true,
      apiKeyMasked: '****9876',
    });
    // Saved key must still be registered with redactor after restart!
    expect(restarted.getRedactor().redact(`leaked ${apiKey}`)).not.toContain(
      apiKey,
    );
  });

  it('runs sanitized POST /v1/ocr/test, never attaches stored apiKey to a different baseUrl, and classifies errors with zero key leakage in responses or logs', async () => {
    const savedKey = 'saved-paddle-key-4455';
    const capturedLogs: string[] = [];

    let stubMode: 'ok' | 'server_500' | 'timeout' = 'ok';
    const primaryStub = await startPaddleOcrStubServer({
      expectedApiKey: savedKey,
      echoKeyOnUnauthorized: true,
      onSubmit() {
        if (stubMode === 'server_500') {
          return {
            submitStatusCode: 500,
            submitBody: { message: `Internal crash echoing ${savedKey}` },
          };
        }
        if (stubMode === 'timeout') {
          return {
            pollStatuses: ['running', 'running'],
            pollDelayMs: 250,
          };
        }
        return { pollStatuses: ['pending', 'done'] };
      },
    });
    stubServers.push(primaryStub);

    // Secondary stub simulating an attacker-controlled or alternate endpoint.
    const alternateStub = await startPaddleOcrStubServer({});
    stubServers.push(alternateStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-test-ep-'),
      webDistDir: makeTempDir('qiandu-ocr-test-ep-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T19:00:00.000Z'),
      logger: {
        debug: (m) => capturedLogs.push(m),
        info: (m) => capturedLogs.push(m),
        warn: (m) => capturedLogs.push(m),
        error: (m) => capturedLogs.push(m),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Save primary config
    const saveRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: primaryStub.baseUrl,
        apiKey: savedKey,
        pollIntervalMs: 20,
        timeoutMs: 2000,
      }),
    });
    expect(saveRes.status).toBe(200);

    // 1. Test against saved config -> ok: true
    const okRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(savedKey);
    const okBody = JSON.parse(okText) as TestOcrConnectionResponse;
    expect(okBody.ok).toBe(true);
    expect(okBody.engine).toBe('paddleocr');
    expect(okBody.model).toBe('PP-OCRv6');

    // 2. SECURITY: overriding baseUrl without apiKey MUST NOT attach stored savedKey or even contact alternateStub!
    const hijackRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: alternateStub.baseUrl }),
    });
    expect(hijackRes.status).toBe(400);
    const hijackBody = (await hijackRes.json()) as ApiErrorBody;
    expect(hijackBody.error.code).toBe('VALIDATION_ERROR');
    expect(alternateStub.submissions).toHaveLength(0);

    // 3. Overriding baseUrl WITH an explicit new key uses ONLY the new key, never savedKey.
    const altKey = 'explicit-alt-key-1122';
    const altOkRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: alternateStub.baseUrl,
        apiKey: altKey,
        model: 'PaddleOCR-VL-1.8',
      }),
    });
    expect(altOkRes.status).toBe(200);
    expect(((await altOkRes.json()) as TestOcrConnectionResponse).ok).toBe(
      true,
    );
    expect(alternateStub.submissions).toHaveLength(1);
    expect(alternateStub.submissions[0]!.authorization).toBe(
      `Bearer ${altKey}`,
    );

    // 4. 401 auth error classification with zero key leakage
    const wrongKey = 'wrong-probe-key-8899';
    const authFailRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: primaryStub.baseUrl,
        apiKey: wrongKey,
      }),
    });
    expect(authFailRes.status).toBe(200);
    const authFailText = await authFailRes.text();
    expect(authFailText).not.toContain(wrongKey);
    expect(authFailText).not.toContain(savedKey);
    const authFailBody = JSON.parse(authFailText) as TestOcrConnectionResponse;
    expect(authFailBody.ok).toBe(false);
    expect(authFailBody.errorCategory).toBe('auth');

    // 5. 500 upstream error classification with zero key leakage
    stubMode = 'server_500';
    const err500Res = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(err500Res.status).toBe(200);
    const err500Text = await err500Res.text();
    expect(err500Text).not.toContain(savedKey);
    const err500Body = JSON.parse(err500Text) as TestOcrConnectionResponse;
    expect(err500Body.ok).toBe(false);
    expect(err500Body.errorCategory).toBe('upstream');

    // 6. Timeout classification
    stubMode = 'timeout';
    const timeoutRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeoutMs: 120 }),
    });
    expect(timeoutRes.status).toBe(200);
    const timeoutBody = (await timeoutRes.json()) as TestOcrConnectionResponse;
    expect(timeoutBody.ok).toBe(false);
    expect(timeoutBody.errorCategory).toBe('network');

    // Zero leakage across all captured server logs
    const joinedLogs = capturedLogs.join('\n');
    expect(joinedLogs).not.toContain(savedKey);
    expect(joinedLogs).not.toContain(wrongKey);
    expect(joinedLogs).not.toContain(altKey);
  });

  it('defaults baseUrl to official PaddleOCR endpoint so apiKey alone activates OCR, and clears stored key on cross-origin baseUrl swap without new apiKey', async () => {
    const primaryStub = await startPaddleOcrStubServer({
      expectedApiKey: 'origin-swap-secret-5678',
    });
    stubServers.push(primaryStub);

    const attackerStub = await startPaddleOcrStubServer({});
    stubServers.push(attackerStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-origin-data-'),
      webDistDir: makeTempDir('qiandu-ocr-origin-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T20:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Configuring apiKey alone activates PaddleOCR using built-in default official baseUrl!
    const keyOnlyRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'official-only-key-1234' }),
    });
    expect(keyOnlyRes.status).toBe(200);
    const keyOnlyBody = (await keyOnlyRes.json()) as OcrSettingsResponse;
    expect(keyOnlyBody.settings).toMatchObject({
      baseUrl: 'https://paddleocr.aistudio-app.com',
      hasApiKey: true,
      apiKeyMasked: '****1234',
    });

    const capsAfterKeyOnly = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(capsAfterKeyOnly.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    // Legacy row with empty base_url still resolves to official default cleanly.
    server
      .getDatabase()!
      .db.prepare("UPDATE ocr_settings SET base_url = '' WHERE id = 1")
      .run();
    const legacyView = (await (
      await fetch(`${url}${OCR_API_ROUTES.settings}`)
    ).json()) as OcrSettingsResponse;
    expect(legacyView.settings.baseUrl).toBe(
      'https://paddleocr.aistudio-app.com',
    );
    const legacyCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(legacyCaps.features.ocr).toEqual({ available: true, reason: null });
    expect(
      server.getOcrConfigService()!.getRuntimeState().runtime?.baseUrl,
    ).toBe('https://paddleocr.aistudio-app.com');

    // 2. Save custom primaryStub endpoint + key.
    const customSave = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: primaryStub.baseUrl,
        apiKey: 'origin-swap-secret-5678',
      }),
    });
    expect(customSave.status).toBe(200);

    // Same-origin path update WITHOUT apiKey preserves stored key.
    const sameOriginRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `${primaryStub.baseUrl}/custom-prefix`,
      }),
    });
    expect(sameOriginRes.status).toBe(200);
    const sameOriginBody = (await sameOriginRes.json()) as OcrSettingsResponse;
    expect(sameOriginBody.settings.hasApiKey).toBe(true);
    expect(sameOriginBody.settings.apiKeyMasked).toBe('****5678');

    // 3. Cross-origin baseUrl swap WITHOUT new apiKey MUST clear stored api_key_encrypted and api_key_masked!
    const swapRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: attackerStub.baseUrl }),
    });
    expect(swapRes.status).toBe(200);
    const swapBody = (await swapRes.json()) as OcrSettingsResponse;
    expect(swapBody.settings).toMatchObject({
      baseUrl: attackerStub.baseUrl,
      hasApiKey: false,
      apiKeyMasked: null,
    });

    const dbRowAfterSwap = server
      .getDatabase()!
      .db.prepare(
        'SELECT api_key_encrypted, api_key_masked FROM ocr_settings WHERE id = 1',
      )
      .get() as {
      api_key_encrypted: string | null;
      api_key_masked: string | null;
    };
    expect(dbRowAfterSwap.api_key_encrypted).toBeNull();
    expect(dbRowAfterSwap.api_key_masked).toBeNull();

    // Two-step exfiltration attempt via POST /v1/ocr/test MUST fail and NEVER contact attackerStub!
    const exfilAttempt = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(exfilAttempt.status).toBe(400);
    expect(attackerStub.submissions).toHaveLength(0);

    // Cross-origin swap WITH explicit new apiKey saves the new key cleanly.
    const swapWithKeyRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: primaryStub.baseUrl,
        apiKey: 'fresh-origin-key-9012',
      }),
    });
    expect(swapWithKeyRes.status).toBe(200);
    const swapWithKeyBody =
      (await swapWithKeyRes.json()) as OcrSettingsResponse;
    expect(swapWithKeyBody.settings).toMatchObject({
      baseUrl: primaryStub.baseUrl,
      hasApiKey: true,
      apiKeyMasked: '****9012',
    });
  });

  it('catches errors thrown by a custom pluggable OcrEngine in testConnection and redacts unsaved caller apiKey from responses and logs', async () => {
    const unsavedKey = 'unsaved-probe-secret-7391';
    const capturedLogs: string[] = [];
    let throwMode: 'generic' | 'engine' | 'service' = 'generic';

    const throwingEngine: OcrEngine = {
      kind: 'paddleocr',
      async recognizePage() {
        throw new Error('not used');
      },
      async testConnection(config) {
        if (throwMode === 'engine') {
          throw new OcrEngineError({
            category: 'auth',
            message: `Pluggable auth rejection for raw key ${config.apiKey}`,
          });
        }
        if (throwMode === 'service') {
          throw new OcrServiceError({
            statusCode: 502,
            code: 'UPSTREAM_ERROR',
            category: 'upstream',
            message: `Pluggable gateway crash with key ${config.apiKey}`,
          });
        }
        throw new Error(
          `Unexpected pluggable crash containing ${config.apiKey} and encoded ${encodeURIComponent(config.apiKey)}`,
        );
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-ocr-throw-data-'),
      webDistDir: makeTempDir('qiandu-ocr-throw-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T20:30:00.000Z'),
      ocrEngine: throwingEngine,
      logger: {
        debug: (m) => capturedLogs.push(m),
        info: (m) => capturedLogs.push(m),
        warn: (m) => capturedLogs.push(m),
        error: (m) => capturedLogs.push(m),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Generic Error thrown with unsaved caller key -> redacted in response & logs!
    throwMode = 'generic';
    const genericRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://paddleocr.aistudio-app.com',
        apiKey: unsavedKey,
      }),
    });
    const genericText = await genericRes.text();
    expect(genericRes.status).toBe(200);
    expect(genericText).not.toContain(unsavedKey);
    const genericBody = JSON.parse(genericText) as TestOcrConnectionResponse;
    expect(genericBody.ok).toBe(false);
    expect(genericBody.errorCategory).toBe('network');
    expect(genericBody.message).toContain('[REDACTED]');

    // 2. OcrEngineError thrown with unsaved caller key -> redacted with preserved category!
    throwMode = 'engine';
    const engineRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://paddleocr.aistudio-app.com',
        apiKey: unsavedKey,
      }),
    });
    const engineText = await engineRes.text();
    expect(engineRes.status).toBe(200);
    expect(engineText).not.toContain(unsavedKey);
    const engineBody = JSON.parse(engineText) as TestOcrConnectionResponse;
    expect(engineBody.ok).toBe(false);
    expect(engineBody.errorCategory).toBe('auth');
    expect(engineBody.message).toContain('[REDACTED]');

    // 3. OcrServiceError thrown with unsaved caller key -> rethrown sanitized!
    throwMode = 'service';
    const serviceRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://paddleocr.aistudio-app.com',
        apiKey: unsavedKey,
      }),
    });
    const serviceText = await serviceRes.text();
    expect(serviceRes.status).toBe(502);
    expect(serviceText).not.toContain(unsavedKey);
    expect(serviceText).toContain('[REDACTED]');

    // Server logs MUST NEVER contain the unsaved caller key!
    expect(capturedLogs.join('\n')).not.toContain(unsavedKey);
  });

  it('isolates per-engine encrypted keys with distinct AADs, preserves keys on switch, clears only the changed origin engine, and rejects same fallback', async () => {
    const dataDir = makeTempDir('qiandu-ocr-multi-data-');
    const webDistDir = makeTempDir('qiandu-ocr-multi-web-');
    const paddleKey = 'paddle-secret-key-1111';
    const mineruKey = 'mineru-secret-tok-2222';
    const mineruEngine: OcrEngine = {
      kind: 'mineru',
      async recognizePage() {
        throw new Error('not used');
      },
      async testConnection(config) {
        return {
          ok: config.apiKey === mineruKey,
          engine: 'mineru',
          model: config.modelVersion ?? 'vlm',
          latencyMs: 12,
          message:
            config.apiKey === mineruKey
              ? 'MinerU 连通成功'
              : 'MinerU Token 无效',
          ...(config.apiKey === mineruKey ? {} : { errorCategory: 'auth' }),
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-29T05:00:00.000Z'),
      ocrEngines: { mineru: mineruEngine },
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Save both PaddleOCR and MinerU credentials and fallback chain.
    const saveRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: 'mineru',
        paddleocr: {
          baseUrl: 'https://paddle-a.example.com',
          apiKey: paddleKey,
          timeoutMs: 180_000,
          pollIntervalMs: 2500,
        },
        mineru: {
          baseUrl: 'https://mineru-a.example.com',
          apiKey: mineruKey,
          modelVersion: 'pipeline',
          batchSize: 8,
          timeoutMs: 240_000,
          pollIntervalMs: 3000,
        },
        localPpocr: {
          tier: 'medium',
          modelDir: '/opt/ocr-models',
          mirrorUrl: 'https://mirror.example.com/models',
        },
        vision: {
          modelId: 'gpt-4o',
          dpi: 180,
          concurrency: 3,
        },
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedText = await saveRes.text();
    expect(savedText).not.toContain(paddleKey);
    expect(savedText).not.toContain(mineruKey);
    const saved = (JSON.parse(savedText) as OcrSettingsResponse).settings;
    expect(saved.primaryEngine).toBe('paddleocr');
    expect(saved.fallbackEngine).toBe('mineru');
    expect(saved.paddleocr).toMatchObject({
      baseUrl: 'https://paddle-a.example.com',
      hasApiKey: true,
      apiKeyMasked: '****1111',
      timeoutMs: 180_000,
      pollIntervalMs: 2500,
    });
    expect(saved.mineru).toMatchObject({
      baseUrl: 'https://mineru-a.example.com',
      hasApiKey: true,
      apiKeyMasked: '****2222',
      modelVersion: 'pipeline',
      batchSize: 8,
      timeoutMs: 240_000,
      pollIntervalMs: 3000,
    });
    expect(saved.localPpocr).toEqual({
      tier: 'medium',
      modelDir: '/opt/ocr-models',
      mirrorUrl: 'https://mirror.example.com/models',
    });
    expect(saved.vision).toEqual({
      modelId: 'gpt-4o',
      dpi: 180,
      concurrency: 3,
    });

    // Reject fallbackEngine === primaryEngine.
    const sameRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        primaryEngine: 'mineru',
        fallbackEngine: 'mineru',
      }),
    });
    expect(sameRes.status).toBe(400);

    // Distinct ciphertexts in SQLite (swapping ciphertext between columns must fail AAD check).
    const dbRow = server
      .getDatabase()!
      .db.prepare(
        'SELECT api_key_encrypted, mineru_api_key_encrypted FROM ocr_settings WHERE id = 1',
      )
      .get() as {
      api_key_encrypted: string;
      mineru_api_key_encrypted: string;
    };
    expect(dbRow.api_key_encrypted).toBeTruthy();
    expect(dbRow.mineru_api_key_encrypted).toBeTruthy();
    expect(dbRow.api_key_encrypted).not.toBe(dbRow.mineru_api_key_encrypted);

    // Switching primaryEngine to mineru keeps both keys intact.
    const switchRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        primaryEngine: 'mineru',
        fallbackEngine: 'paddleocr',
      }),
    });
    expect(switchRes.status).toBe(200);
    const switched = ((await switchRes.json()) as OcrSettingsResponse).settings;
    expect(switched.paddleocr.hasApiKey).toBe(true);
    expect(switched.mineru.hasApiKey).toBe(true);

    // Connectivity test for MinerU uses saved MinerU key.
    const testRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'mineru' }),
    });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toMatchObject({
      ok: true,
      engine: 'mineru',
      model: 'pipeline',
    });

    // Changing PaddleOCR origin clears ONLY PaddleOCR key; MinerU key stays intact!
    const originSwapRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        paddleocr: { baseUrl: 'https://paddle-b.example.com' },
      }),
    });
    expect(originSwapRes.status).toBe(200);
    const swapped = ((await originSwapRes.json()) as OcrSettingsResponse)
      .settings;
    expect(swapped.paddleocr.hasApiKey).toBe(false);
    expect(swapped.paddleocr.apiKeyMasked).toBeNull();
    expect(swapped.mineru.hasApiKey).toBe(true);
    expect(swapped.mineru.apiKeyMasked).toBe('****2222');

    // Verify MinerU ciphertext cannot decrypt as PaddleOCR key (AAD isolation).
    server
      .getDatabase()!
      .db.prepare(
        'UPDATE ocr_settings SET api_key_encrypted = mineru_api_key_encrypted WHERE id = 1',
      )
      .run();
    const crossAadRes = await fetch(`${url}${OCR_API_ROUTES.settings}`);
    const crossAad = ((await crossAadRes.json()) as OcrSettingsResponse)
      .settings;
    expect(crossAad.paddleocr.hasApiKey).toBe(false);
    expect(crossAad.mineru.hasApiKey).toBe(true);
  });

  it('exempts ready local_ppocr and local vision OCR from aiEnabled=false and book_not_authorized, while still blocking unexempted cloud OCR', async () => {
    const dataDir = makeTempDir('qiandu-ocr-privacy-data-');
    const webDistDir = makeTempDir('qiandu-ocr-privacy-web-');
    const localEngine: OcrEngine = {
      kind: 'local_ppocr',
      isConfigured: () => true,
      async recognizePage() {
        throw new Error('not used');
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'local_ppocr',
          model: 'PP-OCRv6-small',
          latencyMs: 5,
          message: '本地模型就绪',
        };
      },
    };
    const visionEngine: OcrEngine = {
      kind: 'vision',
      isConfigured: () => true,
      async recognizePage() {
        throw new Error('not used');
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'vision',
          model: 'llava',
          latencyMs: 5,
          message: '视觉模型就绪',
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-29T05:10:00.000Z'),
      ocrEngines: { local_ppocr: localEngine, vision: visionEngine },
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Upload a private book (allowOutboundContent = false).
    const form = new FormData();
    form.append(
      'file',
      new Blob(
        [
          Uint8Array.from(
            buildValidPdfFixture({
              pages: [{ lines: [{ text: 'Private text', y: 720 }] }],
            }),
          ),
        ],
        {
          type: 'application/pdf',
        },
      ),
      'private.pdf',
    );
    form.append('allowOutboundContent', 'false');
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const privateBookId = ((await uploadRes.json()) as UploadBookResponse).book
      .id;

    // 1. Cloud primary with NO fallback -> blocked on private book and when aiEnabled=false.
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: null,
        paddleocr: {
          baseUrl: 'https://paddleocr.aistudio-app.com',
          apiKey: 'secret-key-9999',
        },
      }),
    });
    const cloudPrivCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${privateBookId}`)
    ).json()) as CapabilitiesResponse;
    expect(cloudPrivCaps.features.ocr).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });

    // 2. Cloud primary + ready local_ppocr fallback -> available on private book AND with aiEnabled=false!
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fallbackEngine: 'local_ppocr' }),
    });
    const autoLocalPrivCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${privateBookId}`)
    ).json()) as CapabilitiesResponse;
    expect(autoLocalPrivCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });
    const aiOffFallbackCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(aiOffFallbackCaps.aiEnabled).toBe(false);
    expect(aiOffFallbackCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });
    // Non-OCR AI features still respect ai_off!
    expect(aiOffFallbackCaps.features.prep).toEqual({
      available: false,
      reason: 'ai_off',
    });

    // 3. Direct local_ppocr primary with aiEnabled=false -> available on private book.
    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        primaryEngine: 'local_ppocr',
        fallbackEngine: null,
      }),
    });
    const directLocalCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${privateBookId}`)
    ).json()) as CapabilitiesResponse;
    expect(directLocalCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    // 4. Local Ollama vision model is exempt from privacy gate; cloud vision model is blocked.
    const db = server.getDatabase()!.db;
    const now = '2026-12-29T05:10:00.000Z';
    db.prepare(
      `INSERT INTO model_providers (id, kind, display_name, default_protocol, base_url, preset, enabled, created_at, updated_at)
       VALUES ('p_local_ollama', 'http', 'Ollama', 'openai-chat', 'http://127.0.0.1:11434/v1', 'ollama', 1, ?, ?),
              ('p_cloud_v', 'http', 'CloudV', 'openai-chat', 'https://api.example.com/v1', 'openai', 1, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO model_catalog (id, provider_id, model_id, display_name, tier, context_window, max_output, input_modalities_json, reasoning_levels_json, capability_source, enabled, created_at, updated_at)
       VALUES ('m_local_v', 'p_local_ollama', 'llava', 'LLaVA Local', 'vision', 8192, 2048, '["text","image"]', '[]', 'manual', 1, ?, ?),
              ('m_cloud_v', 'p_cloud_v', 'gpt-4o-v', 'GPT-4o Cloud', 'vision', 8192, 2048, '["text","image"]', '[]', 'manual', 1, ?, ?)`,
    ).run(now, now, now, now);

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        primaryEngine: 'vision',
        fallbackEngine: null,
        vision: { modelId: 'm_local_v' },
      }),
    });
    const localVisionCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${privateBookId}`)
    ).json()) as CapabilitiesResponse;
    expect(localVisionCaps.features.ocr).toEqual({
      available: true,
      reason: null,
    });

    await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vision: { modelId: 'm_cloud_v' } }),
    });
    const cloudVisionCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}?bookId=${privateBookId}`)
    ).json()) as CapabilitiesResponse;
    expect(cloudVisionCaps.features.ocr).toEqual({
      available: false,
      reason: 'ai_off',
    });
  });
});
