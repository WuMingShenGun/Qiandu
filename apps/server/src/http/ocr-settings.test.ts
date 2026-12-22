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
      model: 'PP-OCRv6',
      baseUrl: stub.baseUrl,
      hasApiKey: true,
      apiKeyMasked: '****9876',
      dpi: 180,
      pollIntervalMs: 25,
      timeoutMs: 5000,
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
});
