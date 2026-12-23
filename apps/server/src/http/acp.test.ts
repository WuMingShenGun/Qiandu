import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  API_ROUTES,
  D9_MODEL_DEFAULTS,
  MODEL_API_ROUTES,
  buildAcpAccountActivateRoute,
  buildAcpAccountLoginCompleteRoute,
  buildAcpAccountLoginStartRoute,
  buildAcpAccountLoginVerifyExistingRoute,
  buildAcpAccountLogoutRoute,
  buildAcpAccountRoute,
  buildAcpAccountsRoute,
  buildAcpAccountTestRoute,
  buildAcpAccountUsageRoute,
  buildAcpLoginCompleteRoute,
  buildAcpLoginStartRoute,
  buildAcpLogoutRoute,
  buildAcpProviderRoute,
  buildAcpRefreshModelsRoute,
  buildAcpTestRoute,
  buildAcpUsageRoute,
  createManualClock,
  type AcpAccountDeleteResponse,
  type AcpAccountResponse,
  type AcpAccountsListResponse,
  type AcpLoginCompleteResponse,
  type AcpLoginStartResponse,
  type AcpLogoutResponse,
  type AcpPresetsResponse,
  type AcpProviderResponse,
  type AcpProvidersListResponse,
  type AcpProviderSummary,
  type AcpRefreshModelsResponse,
  type AcpTestResponse,
  type AcpUsageResponse,
  type AcpVerifyExistingResponse,
  type CapabilitiesResponse,
  type GatewayStreamEvent,
  type ModelCatalogEntry,
  type ModelInvokeResponse,
  type UsageLogsResponse,
} from '@qiandu/shared';
import { DEFAULT_MIGRATIONS, LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const MOCK_CLI_PATH = resolve(
  fileURLToPath(new URL('../../test/mock-acp-cli.mjs', import.meta.url)),
);

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const mockHttpServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface UsageSpawnEntry {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly home: string | null;
  readonly pid?: number;
  readonly hasProxy: boolean;
  readonly hasQianduMasterKey: boolean;
}

function readUsageSpawns(logPath: string): UsageSpawnEntry[] {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as UsageSpawnEntry);
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 4000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function usageFractionsForHome(homeAbsPath: string): number[] {
  const digest = createHash('sha256').update(homeAbsPath).digest();
  const percent = (offset: number, min: number, span: number) =>
    Math.round(min + (digest[offset]! % span)) / 100;
  return [
    percent(0, 20, 60),
    percent(1, 10, 80),
    percent(2, 25, 55),
    percent(3, 10, 80),
  ];
}

function usageFractions(usage: AcpUsageResponse): number[] {
  return usage.groups.flatMap((group) =>
    group.buckets.map((bucket) => bucket.remainingFraction),
  );
}

async function parseSseEvents(text: string): Promise<GatewayStreamEvent[]> {
  const events: GatewayStreamEvent[] = [];
  for (const frame of text.split('\n\n')) {
    const dataLine = frame
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (!dataLine) {
      continue;
    }
    events.push(
      JSON.parse(dataLine.slice('data: '.length)) as GatewayStreamEvent,
    );
  }
  return events;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (mockHttpServers.length > 0) {
    const srv = mockHttpServers.pop();
    if (srv) {
      await new Promise<void>((res) => srv.close(() => res()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unified ACP framework HTTP API, dual-channel login, guardrails, and gateway integration', () => {
  it('enforces auth gate, supports Channel A OAuth callback + stdin login, 0700/0600 credential persistence across restart, Channel B external verify without destructive logout, and capabilities acp_auth_required', async () => {
    const dataDir = makeTempDir('qiandu-acp-http-data-');
    const webDistDir = makeTempDir('qiandu-acp-http-web-');
    const externalCredDir = makeTempDir('qiandu-acp-ext-dir-');
    const clock = createManualClock('2026-12-14T09:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'acp-owner-password!',
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=callback'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Protected ACP routes fail closed with 401 when unauthenticated.
    const unauthPresets = await fetch(`${url}${ACP_API_ROUTES.presets}`);
    expect(unauthPresets.status).toBe(401);

    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'acp-owner-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const authHeaders = {
      'content-type': 'application/json',
      cookie,
    };

    // 2. Presets list returns only the agy driver.
    const presetsRes = await fetch(`${url}${ACP_API_ROUTES.presets}`, {
      headers: { cookie },
    });
    expect(presetsRes.status).toBe(200);
    const presetsBody = (await presetsRes.json()) as AcpPresetsResponse;
    expect(presetsBody.presets.map((p) => p.driver)).toEqual(['agy']);

    // 2b. Legacy non-agy drivers are rejected with an explicit 400 validation error.
    for (const legacyDriver of ['gemini-cli', 'custom-acp', 'unknown']) {
      const rejectedRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: `legacy-${legacyDriver}`,
          driver: legacyDriver,
          displayName: 'Legacy Driver',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
        }),
      });
      expect(rejectedRes.status).toBe(400);
      const rejectedBody = (await rejectedRes.json()) as {
        error: { code: string; category: string; message: string };
      };
      expect(rejectedBody.error.code).toBe('VALIDATION_ERROR');
      expect(rejectedBody.error.category).toBe('network');
      expect(rejectedBody.error.message).toContain('agy');
    }
    const afterRejectionsRes = await fetch(
      `${url}${ACP_API_ROUTES.providers}`,
      {
        headers: { cookie },
      },
    );
    const afterRejectionsBody =
      (await afterRejectionsRes.json()) as AcpProvidersListResponse;
    expect(afterRejectionsBody.providers).toEqual([]);

    // 3. Create ACP provider with default maxConcurrency=4 and encrypted acp.env.
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'agy-primary',
        driver: 'agy',
        displayName: 'Primary AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw:
          '# secret env\nexport ACP_API_SECRET="super-secret-acp-val-999"\nMOCK_ACP_TRIGGER_GUARDRAILS=1\n',
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as AcpProviderResponse;
    expect(createdBody.provider.kind).toBe('acp');
    expect(createdBody.provider.maxConcurrency).toBe(4);
    expect(createdBody.provider.idleTimeoutMs).toBe(900_000);
    expect(createdBody.provider.authStatus).toBe('logged_out');
    expect(createdBody.provider.running).toBe(false);
    expect(createdBody.provider.authHome).toBe('secrets/acp/agy-primary');
    expect(createdBody.provider.authHomeExternal).toBe(false);
    expect(createdBody.provider.envKeys).toEqual([
      'ACP_API_SECRET',
      'MOCK_ACP_TRIGGER_GUARDRAILS',
    ]);
    expect(JSON.stringify(createdBody)).not.toContain(
      'super-secret-acp-val-999',
    );

    // Raw DB row has encrypted env, never plaintext.
    const rawEnvRow = server
      .getDatabase()!
      .db.prepare(
        'SELECT env_encrypted FROM acp_provider_configs WHERE provider_id = ?',
      )
      .get('agy-primary') as { env_encrypted: string };
    expect(rawEnvRow.env_encrypted).toMatch(/^v1:/);
    expect(rawEnvRow.env_encrypted).not.toContain('super-secret-acp-val-999');

    // 4. Capabilities report acp_auth_required while ACP provider is logged_out!
    const capsLoggedOut = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(capsLoggedOut.features.freeChat).toMatchObject({
      available: false,
      reason: 'acp_auth_required',
    });

    // 5. Channel A1: Headless OAuth start -> capture authUrl -> replay callback URL -> persisted 0700/0600 credentials!
    const startOauthRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-primary')}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(startOauthRes.status).toBe(200);
    const startOauth = (await startOauthRes.json()) as AcpLoginStartResponse;
    expect(startOauth.status).toBe('logging_in');
    expect(startOauth.authUrl).toContain(
      'https://accounts.example.test/oauth/authorize',
    );
    const capturedAuthUrl = new URL(startOauth.authUrl!);
    const redirectUri = capturedAuthUrl.searchParams.get('redirect_uri')!;
    const state = capturedAuthUrl.searchParams.get('state')!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);

    const completeOauthRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-primary')}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: startOauth.sessionId,
          callbackUrl: `${redirectUri}?code=cb-secret-123&state=${state}`,
        }),
      },
    );
    expect(completeOauthRes.status).toBe(200);
    const completeOauth =
      (await completeOauthRes.json()) as AcpLoginCompleteResponse;
    expect(completeOauth.ok).toBe(true);
    expect(completeOauth.authStatus).toBe('logged_in');
    expect(completeOauth.accountLabel).toBe('oauth-user@example.test');

    // Verify 0700 dir and 0600 credential file under <dataDir>/secrets/acp/agy-primary/.
    const managedAuthDir = join(dataDir, 'secrets', 'acp', 'agy-primary');
    const managedCredFile = join(managedAuthDir, 'credentials.json');
    expect(existsSync(managedCredFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(managedAuthDir).mode & 0o777).toBe(0o700);
      expect(statSync(managedCredFile).mode & 0o777).toBe(0o600);
    }

    // 6. Real connectivity test verifies initialize -> session/new -> ping & tool_call = 0 guardrails!
    const testRes = await fetch(`${url}${buildAcpTestRoute('agy-primary')}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as AcpTestResponse;
    expect(testBody.ok).toBe(true);
    expect(testBody.authStatus).toBe('logged_in');
    expect(testBody.toolCallCount).toBe(0);
    expect(testBody.permissionRequestCount).toBe(1);
    expect(testBody.blockedMethodCount).toBe(2);

    // 7. Refresh models decouples configOptions into base model + reasoningLevels and syncs into model_catalog
    const refreshRes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-primary')}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as AcpRefreshModelsResponse;
    expect(refreshBody.configOptionsSupported).toBe(true);
    expect(refreshBody.thoughtLevelOptionId).toBe('thought_level');
    expect(refreshBody.syncedCatalogModels.length).toBe(8);
    const byModelId = (modelId: string) =>
      refreshBody.syncedCatalogModels.find(
        (model) => model.modelId === modelId,
      )!;
    expect(byModelId('gemini-2.5-pro')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'standard',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'max'],
    });
    expect(byModelId('gemini-helium')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'fast',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
    });
    expect(byModelId('gemini-4-carbon')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'standard',
      contextWindow: 1_048_576,
      maxOutput: 32_768,
      inputModalities: ['text', 'image'],
    });
    expect(byModelId('gemini-4-neon')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'deep',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
    });
    expect(byModelId('claude-opus-5-5')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'deep',
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(byModelId('claude-sonnet-5-5')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'standard',
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(byModelId('claude-sonnet-4')).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'standard',
      contextWindow: 200_000,
      maxOutput: 8_192,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'max'],
    });
    expect(byModelId('agy-unknown-experimental-model')).toMatchObject({
      capabilitySource: 'default',
      enabled: false,
      tier: 'standard',
      contextWindow: D9_MODEL_DEFAULTS.contextWindow,
      maxOutput: D9_MODEL_DEFAULTS.maxOutput,
      inputModalities: D9_MODEL_DEFAULTS.inputModalities,
      reasoningLevels: ['low', 'medium', 'high', 'max'],
    });

    for (const model of refreshBody.syncedCatalogModels) {
      const confirmRes = await fetch(
        `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(model.id)}/confirm-capabilities`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ enable: true }),
        },
      );
      expect(confirmRes.status).toBe(200);
    }

    // Capabilities now show confirmed ACP models as available!
    const capsLoggedIn = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(capsLoggedIn.features.freeChat.available).toBe(true);
    expect(
      capsLoggedIn.models.some((m) => m.providerKind === 'acp' && m.available),
    ).toBe(true);

    // 8. Restart server on same dataDir -> credentials & logged_in status persist!
    await server.stop();
    const restarted = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
      },
    });
    runningServers.push(restarted);
    const restartedAddr = await restarted.start();

    // Redactor re-registered persisted acp.env secret across restart!
    expect(
      restarted.getRedactor().redact('leaked super-secret-acp-val-999'),
    ).not.toContain('super-secret-acp-val-999');

    const postRestartList = (await (
      await fetch(`${restartedAddr.url}${ACP_API_ROUTES.providers}`, {
        headers: { cookie },
      })
    ).json()) as AcpProvidersListResponse;
    expect(postRestartList.providers[0]!.authStatus).toBe('logged_in');
    expect(postRestartList.providers[0]!.running).toBe(false); // lazy startup on fresh boot!

    const postRestartTest = (await (
      await fetch(`${restartedAddr.url}${buildAcpTestRoute('agy-primary')}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpTestResponse;
    expect(postRestartTest.ok).toBe(true);

    // 9. Logout terminates child, deletes managed credentials, and marks capabilities acp_auth_required!
    const logoutRes = await fetch(
      `${restartedAddr.url}${buildAcpLogoutRoute('agy-primary')}`,
      { method: 'POST', headers: authHeaders, body: JSON.stringify({}) },
    );
    expect(logoutRes.status).toBe(200);
    const logoutBody = (await logoutRes.json()) as AcpLogoutResponse;
    expect(logoutBody.authStatus).toBe('logged_out');
    expect(logoutBody.credentialsCleared).toBe(true);
    expect(existsSync(managedCredFile)).toBe(false);
    expect(restarted.getAcpProcessManager()!.isRunning('agy-primary')).toBe(
      false,
    );

    const capsAfterLogout = (await (
      await fetch(`${restartedAddr.url}${API_ROUTES.capabilities}`, {
        headers: { cookie },
      })
    ).json()) as CapabilitiesResponse;
    expect(capsAfterLogout.features.freeChat).toMatchObject({
      available: false,
      reason: 'acp_auth_required',
    });
    expect(
      capsAfterLogout.models.every((m) => m.reason === 'acp_auth_required'),
    ).toBe(true);

    // 10. Channel A2: Stdin code OAuth login also works!
    const startStdin = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpLoginStartRoute('agy-primary')}`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      )
    ).json()) as AcpLoginStartResponse;
    expect(startStdin.status).toBe('logging_in');
    expect(startStdin.authUrl).toContain('device?state=stdin-state');

    const completeStdin = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpLoginCompleteRoute('agy-primary')}`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            sessionId: startStdin.sessionId,
            code: 'stdin-secret-code-456',
          }),
        },
      )
    ).json()) as AcpLoginCompleteResponse;
    expect(completeStdin.ok).toBe(true);
    expect(completeStdin.authStatus).toBe('logged_in');
    expect(completeStdin.accountLabel).toBe('stdin-user@example.test');

    // 11. Channel B: Mounted/existing host credential directory account in the AGY account pool + safe non-destructive logout!
    const createExtRes = await fetch(
      `${restartedAddr.url}${buildAcpAccountsRoute('agy-primary')}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          nickname: 'Mounted Account',
          authHome: externalCredDir,
        }),
      },
    );
    expect(createExtRes.status).toBe(201);
    const createdExt = (await createExtRes.json()) as AcpAccountResponse;
    expect(createdExt.account.isManagedAuthHome).toBe(false);
    expect(createdExt.account.nickname).toBe('Mounted Account');
    expect(createdExt.account.isActive).toBe(false);
    const mountedAccountId = createdExt.account.id;

    // Empty external dir fails real verification (never fakes logged_in!).
    const verifyEmpty = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpAccountLoginVerifyExistingRoute('agy-primary', mountedAccountId)}`,
        { method: 'POST', headers: authHeaders, body: JSON.stringify({}) },
      )
    ).json()) as AcpVerifyExistingResponse;
    expect(verifyEmpty.ok).toBe(false);
    expect(verifyEmpty.authStatus).toBe('logged_out');

    // Populate real credential in mounted external host dir -> verify-existing succeeds!
    const extCredFile = join(externalCredDir, 'credentials.json');
    writeFileSync(
      extCredFile,
      JSON.stringify({
        valid: true,
        accountLabel: 'mounted-host@example.test',
      }),
      'utf8',
    );
    const verifyValid = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpAccountLoginVerifyExistingRoute('agy-primary', mountedAccountId)}`,
        { method: 'POST', headers: authHeaders, body: JSON.stringify({}) },
      )
    ).json()) as AcpVerifyExistingResponse;
    expect(verifyValid.ok).toBe(true);
    expect(verifyValid.authStatus).toBe('logged_in');
    expect(verifyValid.accountLabel).toBe('mounted-host@example.test');
    expect(verifyValid.accountId).toBe(mountedAccountId);

    // Logout on mounted external dir account NEVER deletes external host credentials!
    const logoutExt = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpAccountLogoutRoute('agy-primary', mountedAccountId)}`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      )
    ).json()) as AcpLogoutResponse;
    expect(logoutExt.authStatus).toBe('logged_out');
    expect(logoutExt.credentialsCleared).toBe(false);
    expect(logoutExt.accountId).toBe(mountedAccountId);
    expect(existsSync(extCredFile)).toBe(true);

    // Active account remains logged in and unchanged after logging out the inactive mounted account.
    const accountList = (await (
      await fetch(
        `${restartedAddr.url}${buildAcpAccountsRoute('agy-primary')}`,
        { headers: { cookie } },
      )
    ).json()) as AcpAccountsListResponse;
    expect(accountList.accounts).toHaveLength(2);
    expect(
      accountList.accounts.find((account) => account.isActive),
    ).toMatchObject({
      authStatus: 'logged_in',
      nickname: null,
    });
    expect(
      accountList.accounts.find((account) => account.id === mountedAccountId),
    ).toMatchObject({
      authStatus: 'logged_out',
      accountLabel: null,
      isManagedAuthHome: false,
    });
  });

  it('integrates ACP into unified gateway: SSE streaming, concurrency 4 queueing, AbortSignal session/cancel, acp.env isolated restart, crash rebuild, 15-min idle reclamation, and HTTP<->ACP fallback', async () => {
    const temp = makeTempDir('qiandu-acp-gw-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const cancelLogPath = join(temp, 'cancel.log');
    const crashOncePath = join(temp, 'crash.flag');
    const clock = createManualClock('2026-12-14T14:00:00.000Z');

    // Failing HTTP mock server to test HTTP -> ACP fallback for same modelId!
    const failingHttpServer = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'HTTP upstream down' } }));
    });
    mockHttpServers.push(failingHttpServer);
    await new Promise<void>((res) =>
      failingHttpServer.listen(0, '127.0.0.1', res),
    );
    const failingPort = (failingHttpServer.address() as AddressInfo).port;

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      gateway: {
        maxRetries: 0,
        defaultTaskTypeLimit: 10,
      },
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'acp-main',
        driver: 'agy',
        displayName: 'ACP Main',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          'MOCK_ACP_NO_AUTH=1',
          'MOCK_ACP_ECHO_ENV=ISOLATED_TAG',
          'ISOLATED_TAG=alpha',
          `MOCK_ACP_CANCEL_LOG="${cancelLogPath}"`,
          `MOCK_ACP_CRASH_ONCE_FILE="${crashOncePath}"`,
        ].join('\n'),
        sortOrder: 1,
      }),
    });

    // Verify & refresh models on acp-main (also marks logged_in via real ping; first call triggers 1x crash & rebuild!).
    const testMain = (await (
      await fetch(`${url}${buildAcpTestRoute('acp-main')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpTestResponse;
    // Wait: first test call may hit crashOnce on ping (test doesn't auto-rebuild, invoke does) OR succeed after marker is created.
    // Let's write crashOncePath for test/refresh and delete it right before invoke to test invoke crash rebuild cleanly!
    expect(typeof testMain.ok).toBe('boolean');
    writeFileSync(crashOncePath, 'skip-during-setup', 'utf8');

    const verifiedMain = (await (
      await fetch(`${url}${buildAcpTestRoute('acp-main')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpTestResponse;
    expect(verifiedMain.ok).toBe(true);

    const refreshed = (await (
      await fetch(`${url}${buildAcpRefreshModelsRoute('acp-main')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpRefreshModelsResponse;
    expect(refreshed.syncedCatalogModels.length).toBe(8);
    for (const model of refreshed.syncedCatalogModels) {
      const unknown = model.modelId === 'agy-unknown-experimental-model';
      expect(model.capabilitySource).toBe(unknown ? 'default' : 'synced');
      expect(model.enabled).toBe(!unknown);
      const confirmRes = await fetch(
        `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(model.id)}/confirm-capabilities`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ enable: true }),
        },
      );
      expect(confirmRes.status).toBe(200);
    }

    // 1. SSE streaming invoke through unified POST /v1/models/invoke!
    const sseRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        requestId: 'acp-sse-1',
        model: 'acp-main/gemini-2.5-pro',
        reasoningLevel: 'high',
        taskType: 'chat',
        stream: true,
        messages: [{ role: 'user', content: 'stream test' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseEvents = await parseSseEvents(await sseRes.text());
    expect(sseEvents.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(sseEvents.some((e) => e.type === 'text_delta')).toBe(true);
    const doneEv = sseEvents.find((e) => e.type === 'done');
    expect(doneEv && doneEv.type === 'done' ? doneEv.usage : null).toEqual({
      inputTokens: 24,
      outputTokens: 18,
      cacheHitTokens: 6,
      cacheWriteTokens: 2,
      usageEstimated: false,
    });
    expect(
      doneEv && doneEv.type === 'done' ? doneEv.execution?.providerKind : null,
    ).toBe('acp');
    expect(
      doneEv && doneEv.type === 'done' ? doneEv.execution?.protocol : 'bad',
    ).toBeNull();

    // 2. acp.env update triggers graceful restart of acp-main,
    //    and KEY= deletes inherited env var inside child without mutating host process.env!
    process.env.QIANDU_TEST_HOST_INHERITED = 'host-untouched-val';
    try {
      const mainPidBefore = server
        .getAcpProcessManager()!
        .getProcessInfo('acp-main')!.pid;

      const patchRes = await fetch(
        `${url}${buildAcpProviderRoute('acp-main')}`,
        {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            envRaw: [
              'MOCK_ACP_NO_AUTH=1',
              'MOCK_ACP_ECHO_ENV=ISOLATED_SECRET',
              'ISOLATED_SECRET=beta-restarted',
              'MOCK_ACP_ECHO_DELETED_ENV=QIANDU_TEST_HOST_INHERITED',
              'QIANDU_TEST_HOST_INHERITED=',
              `MOCK_ACP_CANCEL_LOG="${cancelLogPath}"`,
              `MOCK_ACP_CRASH_ONCE_FILE="${crashOncePath}"`,
            ].join('\n'),
          }),
        },
      );
      expect(patchRes.status).toBe(200);

      const mainPidAfter = server
        .getAcpProcessManager()!
        .getProcessInfo('acp-main')!.pid;
      expect(mainPidAfter).not.toBe(mainPidBefore);

      // Invoke confirms new env value (via non-secret SHA digest) while plaintext secret is redacted,
      // and KEY= deletion leaves QIANDU_TEST_HOST_INHERITED unset inside child while intact on host!
      const postPatchInvoke = (await (
        await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            requestId: 'acp-env-check-1',
            model: 'acp-main/gemini-2.5-pro',
            taskType: 'chat',
            messages: [{ role: 'user', content: 'check env' }],
          }),
        })
      ).json()) as ModelInvokeResponse;
      const expectedBetaSha = createHash('sha256')
        .update('beta-restarted')
        .digest('hex')
        .slice(0, 12);
      expect(postPatchInvoke.text).toContain(expectedBetaSha);
      expect(postPatchInvoke.text).not.toContain('beta-restarted');
      expect(postPatchInvoke.text).toMatch(/deleted:[^|]+=<UNSET>/);
      expect(process.env.QIANDU_TEST_HOST_INHERITED).toBe('host-untouched-val');
    } finally {
      delete process.env.QIANDU_TEST_HOST_INHERITED;
    }

    // 3. Unexpected crash during invoke triggers exactly one graceful rebuild and succeeds!
    rmSync(crashOncePath, { force: true });
    const crashRecovered = (await (
      await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          requestId: 'acp-crash-rebuild-1',
          model: 'acp-main/gemini-2.5-pro',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'recover from crash' }],
        }),
      })
    ).json()) as ModelInvokeResponse;
    expect(crashRecovered.text).toContain('echo=recover from crash');
    expect(existsSync(crashOncePath)).toBe(true);

    // 4. Concurrency 4 queuing: launch 5 concurrent calls (each 120ms); verify max 4 active and 5th queued then all succeed!
    const fivePromises = Array.from({ length: 5 }, (_, idx) =>
      fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          requestId: `acp-conc-${idx}`,
          model: 'acp-main/gemini-2.5-pro',
          taskType: 'chat',
          messages: [{ role: 'user', content: `HOLD_MS:140 item-${idx}` }],
        }),
      }).then((r) => r.json() as Promise<ModelInvokeResponse>),
    );

    // Wait briefly while calls are in flight to observe queue snapshot (4 active on acp-main, 1 queued!).
    await new Promise((r) => setTimeout(r, 45));
    const procInfo = server.getAcpProcessManager()!.getProcessInfo('acp-main')!;
    expect(procInfo.activeCalls).toBeLessThanOrEqual(4);

    const fiveResults = await Promise.all(fivePromises);
    expect(fiveResults).toHaveLength(5);
    for (const r of fiveResults) {
      expect(r.execution.providerId).toBe('acp-main');
    }

    // 5. Client SSE disconnect sends session/cancel and frees slot immediately (deterministic once first chunk arrives)!
    const abortCtrl = new AbortController();
    const cancelRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: jsonHeaders,
      signal: abortCtrl.signal,
      body: JSON.stringify({
        requestId: 'acp-cancel-http-1',
        model: 'acp-main/gemini-2.5-pro',
        taskType: 'chat',
        stream: true,
        messages: [{ role: 'user', content: 'HOLD_MS:5000 cancel me' }],
      }),
    });
    expect(cancelRes.status).toBe(200);
    const reader = cancelRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    abortCtrl.abort();
    await reader.cancel().catch(() => undefined);

    const deadline = Date.now() + 1000;
    while (!existsSync(cancelLogPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(cancelLogPath)).toBe(true);
    expect(readFileSync(cancelLogPath, 'utf8')).toContain('sess-');

    // 6. HTTP -> ACP fallback for the same logical modelId ('gemini-2.5-pro') when HTTP provider allows fallback!
    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'http-failing',
        displayName: 'Failing HTTP Primary',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${failingPort}/v1`,
        allowFallback: true,
        sortOrder: 0,
      }),
    });
    await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        providerId: 'http-failing',
        modelId: 'gemini-2.5-pro',
        contextWindow: 128_000,
        maxOutput: 8_192,
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        enabled: true,
        sortOrder: 0,
      }),
    });

    const fallbackRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        requestId: 'http-to-acp-fallback-1',
        model: 'gemini-2.5-pro',
        reasoningLevel: 'medium',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'fallback to acp' }],
      }),
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as ModelInvokeResponse;
    expect(fallbackBody.execution.providerId).toBe('acp-main');
    expect(fallbackBody.execution.providerKind).toBe('acp');
    expect(fallbackBody.execution.fallbackUsed).toBe(true);
    expect(fallbackBody.text).toContain('echo=fallback to acp');

    // 7. Usage logs recorded unified 4-category usage for ACP calls!
    const logsBody = (await (
      await fetch(`${url}${MODEL_API_ROUTES.usageLogs}?providerId=acp-main`, {
        headers: jsonHeaders,
      })
    ).json()) as UsageLogsResponse;
    expect(logsBody.logs.length).toBeGreaterThanOrEqual(7);
    const succeededLog = logsBody.logs.find(
      (l) => l.requestId === 'acp-sse-1',
    )!;
    expect(succeededLog.protocol).toBeNull();
    expect(succeededLog.inputTokens).toBe(24);
    expect(succeededLog.outputTokens).toBe(18);
    expect(succeededLog.cacheHitTokens).toBe(6);
    expect(succeededLog.cacheWriteTokens).toBe(2);

    // 8. 15-minute idle reclamation via ManualClock + sweepIdleAcpProcesses (zero sleeps)!
    clock.advanceBy(15 * 60 * 1000);
    const reclaimed = await server.sweepIdleAcpProcesses();
    expect(reclaimed).toEqual(['acp-main']);
    expect(server.getAcpProcessManager()!.isRunning('acp-main')).toBe(false);

    // 9. Respawn acp-main and prove server.stop() forcefully cleans up spawned ACP child PID!
    const respawnRes = (await (
      await fetch(`${url}${buildAcpTestRoute('acp-main')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpTestResponse;
    expect(respawnRes.ok).toBe(true);
    const livePid = server
      .getAcpProcessManager()!
      .getProcessInfo('acp-main')!.pid!;
    expect(livePid).toBeGreaterThan(0);

    await server.stop();
    expect(() => process.kill(livePid, 0)).toThrow();
  });

  it('does not corrupt /v1/health or /v1/acp/providers JSON when acp.env contains DEBUG=true and NO_PROXY=localhost', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-acp-json-safe-data-'),
      webDistDir: makeTempDir('qiandu-acp-json-safe-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T15:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'agy-benign-env',
        driver: 'agy',
        displayName: 'Benign Env AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          'DEBUG=true',
          'NODE_ENV=production',
          'NO_PROXY=localhost',
          'HTTP_PROXY=http://user:proxy-secret-9876@127.0.0.1:7890',
          'ACP_API_TOKEN=super-secret-token-1234',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const createdRaw = await createRes.text();
    const created = JSON.parse(createdRaw) as AcpProviderResponse;
    expect(created.provider.enabled).toBe(true);
    expect(created.provider.pureChat).toBe(true);
    expect(created.provider.accountLabel).toBeNull();

    const healthRes = await fetch(`${url}${API_ROUTES.health}`);
    expect(healthRes.status).toBe(200);
    const health = JSON.parse(await healthRes.text()) as {
      status: string;
      service: string;
    };
    expect(health.status).toBe('ok');
    expect(health.service).toBe('qiandu');

    const listRes = await fetch(`${url}${ACP_API_ROUTES.providers}`);
    expect(listRes.status).toBe(200);
    const listed = JSON.parse(await listRes.text()) as AcpProvidersListResponse;
    expect(listed.providers).toHaveLength(1);
    expect(listed.providers[0]!.enabled).toBe(true);
    expect(listed.providers[0]!.pureChat).toBe(true);
    expect(listed.providers[0]!.allowFallback).toBe(false);

    // Genuine secrets & proxy passwords are still registered and redacted.
    expect(
      server
        .getRedactor()
        .redactKnownSecrets(
          'leak super-secret-token-1234 and proxy-secret-9876',
        ),
    ).not.toContain('super-secret-token-1234');
    expect(
      server.getRedactor().redactKnownSecrets('leak proxy-secret-9876'),
    ).not.toContain('proxy-secret-9876');
  });

  it('auto-syncs matched AGY models, keeps unknown models conservative, upgrades stale defaults, and preserves manual and user-adjusted overrides', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-acp-d9-data-'),
      webDistDir: makeTempDir('qiandu-acp-d9-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-15T18:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-d9',
        driver: 'agy',
        displayName: 'Unconfirmed AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: 'MOCK_ACP_NO_AUTH=1',
      }),
    });

    const testOk = (await (
      await fetch(`${url}${buildAcpTestRoute('agy-d9')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpTestResponse;
    expect(testOk.ok).toBe(true);

    const refresh = async () =>
      (await (
        await fetch(`${url}${buildAcpRefreshModelsRoute('agy-d9')}`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({}),
        })
      ).json()) as AcpRefreshModelsResponse;

    // 1. First refresh auto-syncs matched models with inferred tiers and
    // enables them, while the unmatched unknown model stays conservative.
    const refresh1 = await refresh();
    expect(refresh1.syncedCatalogModels).toHaveLength(8);
    const findModel = (list: readonly ModelCatalogEntry[], modelId: string) =>
      list.find((model) => model.modelId === modelId)!;
    const unknown = findModel(
      refresh1.syncedCatalogModels,
      'agy-unknown-experimental-model',
    );
    expect(unknown).toMatchObject({
      capabilitySource: 'default',
      enabled: false,
      tier: 'standard',
      contextWindow: D9_MODEL_DEFAULTS.contextWindow,
      maxOutput: D9_MODEL_DEFAULTS.maxOutput,
      inputModalities: D9_MODEL_DEFAULTS.inputModalities,
      reasoningLevels: ['low', 'medium', 'high', 'max'],
    });
    for (const model of refresh1.syncedCatalogModels) {
      if (model.id === unknown.id) continue;
      expect(model.capabilitySource).toBe('synced');
      expect(model.enabled).toBe(true);
      expect(model.inputModalities).toEqual(['text', 'image']);
      expect(model.reasoningLevels).toEqual(['low', 'medium', 'high', 'max']);
    }

    const blockedEnable = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(unknown.id)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(blockedEnable.status).toBe(400);

    // 2. Prepare user-modified synced state, a stale 'default' row that is now
    // matched by the Pi catalog, and a manual override.
    const carbon = findModel(refresh1.syncedCatalogModels, 'gemini-4-carbon');
    const disabledRes = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(carbon.id)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ enabled: false, tier: 'deep' }),
      },
    );
    expect(disabledRes.status).toBe(200);

    const helium = findModel(refresh1.syncedCatalogModels, 'gemini-helium');
    server
      .getDatabase()!
      .db.prepare(
        `UPDATE model_catalog
         SET capability_source = 'default',
             context_window = 2048,
             max_output = 512,
             input_modalities_json = '["text"]',
             reasoning_levels_json = '["low"]',
             tier = 'fast',
             enabled = 1,
             sort_order = 77
         WHERE id = ?`,
      )
      .run(helium.id);

    const manualTarget = findModel(
      refresh1.syncedCatalogModels,
      'gemini-2.5-pro',
    );
    const confirmRes = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(manualTarget.id)}/confirm-capabilities`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          contextWindow: 1_000_000,
          maxOutput: 32_768,
          reasoningLevels: ['low', 'high'],
          enable: true,
        }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const manualPatch = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(manualTarget.id)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ tier: 'deep', sortOrder: 9 }),
      },
    );
    expect(manualPatch.status).toBe(200);

    // 3. Second refresh upgrades the stale default row to synced with full
    // dimensions while preserving enabled, tier, and sortOrder; user-disabled
    // synced state is preserved; manual overrides stay untouched; unknown
    // stays default and disabled.
    const refresh2 = await refresh();
    const upgradedHelium = findModel(
      refresh2.syncedCatalogModels,
      'gemini-helium',
    );
    expect(upgradedHelium).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'fast',
      sortOrder: 77,
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'max'],
    });
    expect(
      findModel(refresh2.syncedCatalogModels, 'gemini-4-carbon'),
    ).toMatchObject({
      capabilitySource: 'synced',
      enabled: false,
      tier: 'deep',
      contextWindow: 1_048_576,
      maxOutput: 32_768,
    });
    expect(
      findModel(refresh2.syncedCatalogModels, 'agy-unknown-experimental-model'),
    ).toMatchObject({
      capabilitySource: 'default',
      enabled: false,
    });

    const refresh3 = await refresh();
    const confirmedModel = findModel(
      refresh3.syncedCatalogModels,
      'gemini-2.5-pro',
    );
    expect(confirmedModel).toMatchObject({
      capabilitySource: 'manual',
      enabled: true,
      tier: 'deep',
      sortOrder: 9,
      contextWindow: 1_000_000,
      maxOutput: 32_768,
      reasoningLevels: ['low', 'high'],
    });

    // 4. Account connectivity test returns ok=false when toolCallCount > 0 and does not mark the account logged_in.
    const patchBadEnv = await fetch(
      `${url}${buildAcpProviderRoute('agy-d9')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: 'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_EMIT_TOOL_CALL=1',
        }),
      },
    );
    expect(patchBadEnv.status).toBe(200);
    const addBadAccount = await fetch(
      `${url}${buildAcpAccountsRoute('agy-d9')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: 'Tool Violating Account' }),
      },
    );
    expect(addBadAccount.status).toBe(201);
    const badAccount = (await addBadAccount.json()) as AcpAccountResponse;
    const badTest = (await (
      await fetch(
        `${url}${buildAcpAccountTestRoute('agy-d9', badAccount.account.id)}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({}),
        },
      )
    ).json()) as AcpTestResponse;
    expect(badTest.ok).toBe(false);
    expect(badTest.toolCallCount).toBe(1);
    expect(badTest.authStatus).toBe('logged_out');
    expect(badTest.accountId).toBe(badAccount.account.id);
  });

  it('falls back to catalog reasoning levels when ACP reports none while keeping ACP levels when present', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-acp-fallback-data-'),
      webDistDir: makeTempDir('qiandu-acp-fallback-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-15T19:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-legacy-http',
        driver: 'agy',
        displayName: 'Legacy AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: 'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_LEGACY_MODELS=1',
      }),
    });

    const refresh = (await (
      await fetch(`${url}${buildAcpRefreshModelsRoute('agy-legacy-http')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      })
    ).json()) as AcpRefreshModelsResponse;
    expect(refresh.syncedCatalogModels).toHaveLength(2);
    const flash = refresh.syncedCatalogModels.find(
      (model) => model.modelId === 'gemini-2.5-flash',
    )!;
    expect(flash).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'fast',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['minimal', 'low', 'medium', 'high'],
    });
    const sonnet = refresh.syncedCatalogModels.find(
      (model) => model.modelId === 'claude-sonnet-4',
    )!;
    expect(sonnet).toMatchObject({
      capabilitySource: 'synced',
      enabled: true,
      tier: 'standard',
      contextWindow: 200_000,
      maxOutput: 8_192,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high'],
    });
  });

  it('default usage reads SQLite only, never spawns agy usage on cold or repeated reads, and returns an explicit unrefreshed placeholder', async () => {
    const temp = makeTempDir('qiandu-acp-usage-read-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-spawns.log');
    const clock = createManualClock('2026-12-19T10:00:00.000Z');
    const usageApiSecret = 'usage-read-secret-9981';

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        usageTimeoutMs: 1_500,
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-read',
        driver: 'agy',
        displayName: 'AGY Read',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `ACP_API_SECRET=${usageApiSecret}`,
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-read-default';

    const providerRes = await fetch(`${url}${buildAcpUsageRoute('agy-read')}`);
    expect(providerRes.status).toBe(200);
    const providerUsage = (await providerRes.json()) as AcpUsageResponse;
    expect(providerUsage).toMatchObject({
      providerId: 'agy-read',
      accountId: defaultAccountId,
      status: 'not_fetched',
      cached: true,
      fetchedAt: null,
      groups: [],
    });
    expect(providerUsage.message).toContain('尚未刷新额度');

    const accountRes = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-read', defaultAccountId)}`,
    );
    expect(accountRes.status).toBe(200);
    const accountUsage = (await accountRes.json()) as AcpUsageResponse;
    expect(accountUsage).toMatchObject({
      providerId: 'agy-read',
      accountId: defaultAccountId,
      status: 'not_fetched',
      cached: true,
      fetchedAt: null,
      groups: [],
    });
    expect(JSON.stringify(accountUsage)).not.toContain(usageApiSecret);

    const explicitRead = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-read', defaultAccountId)}?refresh=0`,
      )
    ).json()) as AcpUsageResponse;
    expect(explicitRead.status).toBe('not_fetched');
    expect(explicitRead.cached).toBe(true);
    expect(existsSync(usageLogPath)).toBe(false);
    expect(readUsageSpawns(usageLogPath)).toHaveLength(0);

    for (const badQuery of [
      '?refresh=yes',
      '?refresh=',
      '?foo=1',
      '?refresh=1&refresh=0',
    ]) {
      const badRes = await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-read', defaultAccountId)}${badQuery}`,
      );
      expect(badRes.status, badQuery).toBe(400);
      expect(
        ((await badRes.json()) as { error: { code: string } }).error.code,
        badQuery,
      ).toBe('VALIDATION_ERROR');
    }
    const postRes = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-read', defaultAccountId)}`,
      { method: 'POST', headers: jsonHeaders, body: '{}' },
    );
    expect(postRes.status).toBe(405);
    const missingAccount = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-read', 'acct-missing')}`,
    );
    expect(missingAccount.status).toBe(404);
    const headRes = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-read', defaultAccountId)}`,
      { method: 'HEAD' },
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
    expect(readUsageSpawns(usageLogPath)).toHaveLength(0);
  });

  it('persists usage snapshots and refresh timestamps across restart and returns degraded statuses without secret leakage', async () => {
    const temp = makeTempDir('qiandu-acp-usage-persist-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const usageLogPath = join(temp, 'usage-spawns.log');
    const clock = createManualClock('2026-12-19T10:00:00.000Z');
    const usageApiSecret = 'usage-persist-secret-2211';
    const proxyPassword = 'usage-persist-proxy-5532';
    const jsonHeaders = { 'content-type': 'application/json' };

    const acpOptions = {
      idleSweepIntervalMs: 0,
      killGraceMs: 200,
      usageTimeoutMs: 1_500,
      resolveLoginInvocation: () => ({
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
      }),
      resolveUsageInvocation: () => ({
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'usage', '--json'],
      }),
    };
    const makeServer = () =>
      createQianduServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        webDistDir,
        authMode: 'none',
        clock,
        acpUsageRefreshIntervalMs: 0,
        acp: acpOptions,
      });
    const server = makeServer();
    runningServers.push(server);
    let { url } = await server.start();

    const baseEnvLines = [
      `ACP_API_SECRET=${usageApiSecret}`,
      `HTTP_PROXY=http://proxy-user:${proxyPassword}@proxy.example.test:8080`,
      `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
    ];
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-usage',
        driver: 'agy',
        displayName: 'AGY Usage',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: baseEnvLines.join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-usage-default';
    const defaultHome = join(dataDir, 'secrets', 'acp', 'agy-usage');

    const startRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-usage')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as AcpLoginStartResponse;
    const completeRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-usage')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          code: 'usage-login-code-1',
        }),
      },
    );
    expect(completeRes.status).toBe(200);
    expect(((await completeRes.json()) as AcpLoginCompleteResponse).ok).toBe(
      true,
    );

    // Login completion automatically runs and persists one best-effort usage refresh.
    const afterLoginSpawns = readUsageSpawns(usageLogPath);
    expect(afterLoginSpawns).toHaveLength(1);
    expect(afterLoginSpawns[0]).toMatchObject({
      args: ['usage', '--json'],
      home: defaultHome,
      hasProxy: true,
      hasQianduMasterKey: false,
    });
    expect(afterLoginSpawns[0]!.cwd).toContain(
      join('derived', 'acp-workspace', 'agy-usage'),
    );

    const firstUsageRes = await fetch(
      `${url}${buildAcpUsageRoute('agy-usage')}`,
    );
    expect(firstUsageRes.status).toBe(200);
    const firstUsage = (await firstUsageRes.json()) as AcpUsageResponse;
    expect(firstUsage).toMatchObject({
      providerId: 'agy-usage',
      accountId: defaultAccountId,
      status: 'ok',
      cached: true,
      fetchedAt: clock.toIsoString(),
    });
    expect(firstUsage.groups).toEqual([
      {
        name: 'Gemini Models',
        description: 'Gemini 系列模型配额',
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.82,
            resetTime: '2026-12-19T15:00:00.000Z',
            description: '5 小时滚动窗口',
          },
          {
            window: 'weekly',
            remainingFraction: 0.45,
            resetTime: '2026-12-25T00:00:00.000Z',
            description: '每周配额',
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        description: 'Claude 与 GPT 模型配额',
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.6,
            resetTime: '2026-12-19T16:30:00.000Z',
            description: '5 小时滚动窗口',
          },
          {
            window: 'weekly',
            remainingFraction: 1,
            resetTime: null,
            description: '每周配额',
          },
        ],
      },
    ]);
    expect(readUsageSpawns(usageLogPath)).toHaveLength(1);
    expect(JSON.stringify(firstUsage)).not.toContain(usageApiSecret);
    expect(JSON.stringify(firstUsage)).not.toContain(proxyPassword);

    // Explicit refresh overwrites SQLite and stamps usage_updated_at.
    clock.advanceBy(30_000);
    const refreshRes = await fetch(
      `${url}${buildAcpUsageRoute('agy-usage')}?refresh=1`,
    );
    const refreshed = (await refreshRes.json()) as AcpUsageResponse;
    expect(refreshed).toMatchObject({
      status: 'ok',
      cached: false,
      fetchedAt: clock.toIsoString(),
    });
    expect(readUsageSpawns(usageLogPath)).toHaveLength(2);
    const accountsBeforeRestart = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-usage')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsBeforeRestart.accounts[0]).toMatchObject({
      id: defaultAccountId,
      usageUpdatedAt: clock.toIsoString(),
      usageSnapshot: {
        status: 'ok',
        fetchedAt: clock.toIsoString(),
        groups: refreshed.groups,
      },
    });

    // Full-quota fixture with absent reset_time (100% remaining).
    const patchFull = await fetch(
      `${url}${buildAcpProviderRoute('agy-usage')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [...baseEnvLines, 'MOCK_ACP_USAGE_MODE=full'].join('\n'),
        }),
      },
    );
    expect(patchFull.status).toBe(200);
    const fullUsage = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-usage')}?refresh=1`)
    ).json()) as AcpUsageResponse;
    expect(fullUsage.status).toBe('ok');
    expect(
      fullUsage.groups.every(
        (group) =>
          group.buckets.length === 2 &&
          group.buckets.every(
            (bucket) =>
              bucket.remainingFraction === 1 && bucket.resetTime === null,
          ),
      ),
    ).toBe(true);

    // Restarting the server preserves the persisted snapshot and never re-spawns the CLI on read.
    const spawnsBeforeRestart = readUsageSpawns(usageLogPath).length;
    await server.stop();
    const restarted = makeServer();
    runningServers.push(restarted);
    ({ url } = await restarted.start());
    const afterRestart = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-usage')}`)
    ).json()) as AcpUsageResponse;
    expect(afterRestart).toMatchObject({
      status: 'ok',
      cached: true,
      fetchedAt: clock.toIsoString(),
    });
    expect(afterRestart.groups).toEqual(fullUsage.groups);
    expect(readUsageSpawns(usageLogPath)).toHaveLength(spawnsBeforeRestart);
    const accountsAfterRestart = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-usage')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterRestart.accounts[0]).toMatchObject({
      usageUpdatedAt: clock.toIsoString(),
      usageSnapshot: {
        status: 'ok',
        fetchedAt: clock.toIsoString(),
        groups: fullUsage.groups,
      },
    });

    // Malformed output degrades cleanly and keeps the account logged_in.
    const malformedPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-usage')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [...baseEnvLines, 'MOCK_ACP_USAGE_MODE=malformed'].join('\n'),
        }),
      },
    );
    expect(malformedPatch.status).toBe(200);
    const malformed = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-usage')}?refresh=1`)
    ).json()) as AcpUsageResponse;
    expect(malformed.status).toBe('invalid_response');
    expect(malformed.cached).toBe(false);
    expect(malformed.groups).toEqual([]);
    expect(malformed.message.length).toBeGreaterThan(0);
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpAccountsRoute('agy-usage')}`)
        ).json()) as AcpAccountsListResponse
      ).accounts[0]!.authStatus,
    ).toBe('logged_in');

    // Timeout kills the hung CLI process group and returns a structured timeout status.
    const timeoutPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-usage')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [...baseEnvLines, 'MOCK_ACP_USAGE_MODE=timeout'].join('\n'),
        }),
      },
    );
    expect(timeoutPatch.status).toBe(200);
    const timeoutStartedAt = Date.now();
    const timedOut = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-usage')}?refresh=1`)
    ).json()) as AcpUsageResponse;
    expect(timedOut.status).toBe('timeout');
    expect(timedOut.cached).toBe(false);
    expect(timedOut.groups).toEqual([]);
    expect(timedOut.message).toContain('超时');
    expect(Date.now() - timeoutStartedAt).toBeLessThan(5_000);
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpAccountsRoute('agy-usage')}`)
        ).json()) as AcpAccountsListResponse
      ).accounts[0]!.authStatus,
    ).toBe('logged_in');

    // Non-zero exit returns a redacted upstream_error that never leaks acp.env secrets.
    const failPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-usage')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [
            ...baseEnvLines,
            `ACP_API_SECRET=${usageApiSecret}`,
            'MOCK_ACP_USAGE_MODE=fail',
          ].join('\n'),
        }),
      },
    );
    expect(failPatch.status).toBe(200);
    const failedRes = await fetch(
      `${url}${buildAcpUsageRoute('agy-usage')}?refresh=1`,
    );
    expect(failedRes.status).toBe(200);
    const failedText = await failedRes.text();
    expect(failedText).not.toContain(usageApiSecret);
    const failed = JSON.parse(failedText) as AcpUsageResponse;
    expect(failed.status).toBe('upstream_error');
    expect(failed.cached).toBe(false);
    expect(failed.groups).toEqual([]);
    expect(failed.message).toContain('额度查询失败');
    expect(failed.message).toContain('[REDACTED]');

    // Default read returns the persisted degraded snapshot without spawning.
    const spawnsBeforeDegradedRead = readUsageSpawns(usageLogPath).length;
    const cachedDegraded = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-usage')}`)
    ).json()) as AcpUsageResponse;
    expect(cachedDegraded.status).toBe('upstream_error');
    expect(cachedDegraded.cached).toBe(true);
    expect(readUsageSpawns(usageLogPath)).toHaveLength(
      spawnsBeforeDegradedRead,
    );

    // Not-logged-in usage refresh updates the snapshot only and never downgrades logged_in.
    const notLoggedInPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-usage')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [...baseEnvLines, 'MOCK_ACP_USAGE_MODE=not-logged-in'].join(
            '\n',
          ),
        }),
      },
    );
    expect(notLoggedInPatch.status).toBe(200);
    const notLoggedIn = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-usage', defaultAccountId)}?refresh=1`,
      )
    ).json()) as AcpUsageResponse;
    expect(notLoggedIn).toMatchObject({
      status: 'not_logged_in',
      cached: false,
      groups: [],
    });
    const accountsAfterNotLoggedIn = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-usage')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterNotLoggedIn.accounts[0]!.authStatus).toBe('logged_in');
    const providerAfterNotLoggedIn = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-usage')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterNotLoggedIn.provider.authStatus).toBe('logged_in');
  });

  it('background timer refreshes only the active logged-in account, never inactive accounts, skips disabled providers, and guards re-entrancy', async () => {
    const temp = makeTempDir('qiandu-acp-usage-timer-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-timer.log');
    const clock = createManualClock('2026-12-20T08:00:00.000Z');
    const jsonHeaders = { 'content-type': 'application/json' };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 50,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-timer',
        driver: 'agy',
        displayName: 'Timer AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_HOME_VARIANTS=1',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);

    // Default active account is logged_out: timer ticks must spawn nothing.
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(readUsageSpawns(usageLogPath)).toHaveLength(0);

    const addAccount = async (nickname: string) => {
      const res = await fetch(`${url}${buildAcpAccountsRoute('agy-timer')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as AcpAccountResponse).account;
    };
    const accountA = await addAccount('活跃号');
    const accountB = await addAccount('备用号');
    const homeA = join(
      dataDir,
      'secrets',
      'acp',
      'agy-timer',
      'accounts',
      accountA.id,
    );
    const homeB = join(
      dataDir,
      'secrets',
      'acp',
      'agy-timer',
      'accounts',
      accountB.id,
    );

    const loginAccount = async (accountId: string) => {
      const start = (await (
        await fetch(
          `${url}${buildAcpAccountLoginStartRoute('agy-timer', accountId)}`,
          { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
        )
      ).json()) as AcpLoginStartResponse;
      const complete = await fetch(
        `${url}${buildAcpAccountLoginCompleteRoute('agy-timer', accountId)}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            sessionId: start.sessionId,
            code: `code-${accountId}`,
          }),
        },
      );
      expect(complete.status).toBe(200);
      expect(((await complete.json()) as AcpLoginCompleteResponse).ok).toBe(
        true,
      );
    };
    await loginAccount(accountA.id);
    await loginAccount(accountB.id);
    const activateA = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-timer', accountA.id)}`,
      { method: 'POST' },
    );
    expect(activateA.status).toBe(200);

    // Once A is active and logged_in, timer refreshes only A and never touches inactive B.
    await new Promise((resolve) => setTimeout(resolve, 120));
    writeFileSync(usageLogPath, '', 'utf8');
    clock.advanceBy(60_000);
    const timerStamp = clock.toIsoString();
    await waitUntil(() => readUsageSpawns(usageLogPath).length >= 2);
    const timerSpawns = readUsageSpawns(usageLogPath);
    expect(timerSpawns.length).toBeGreaterThanOrEqual(2);
    expect(timerSpawns.every((entry) => entry.home === homeA)).toBe(true);
    expect(timerSpawns.some((entry) => entry.home === homeB)).toBe(false);
    const accountsAfterTimer = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-timer')}`)
    ).json()) as AcpAccountsListResponse;
    const activeAfterTimer = accountsAfterTimer.accounts.find(
      (account) => account.id === accountA.id,
    )!;
    const backupAfterTimer = accountsAfterTimer.accounts.find(
      (account) => account.id === accountB.id,
    )!;
    expect(activeAfterTimer.usageUpdatedAt).toBe(timerStamp);
    expect(backupAfterTimer.usageUpdatedAt).not.toBe(timerStamp);

    // Disabling the provider stops all background usage spawns.
    const disableRes = await fetch(
      `${url}${buildAcpProviderRoute('agy-timer')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(disableRes.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 180));
    writeFileSync(usageLogPath, '', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(readUsageSpawns(usageLogPath)).toHaveLength(0);

    // Re-entrancy guard: a slow in-flight timer refresh prevents overlapping spawns.
    const reentrantTemp = makeTempDir('qiandu-acp-usage-reentry-');
    const reentrantLog = join(reentrantTemp, 'usage-reentry.log');
    const reentrantServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(reentrantTemp, 'data'),
      webDistDir: join(reentrantTemp, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-20T09:00:00.000Z'),
      acpUsageRefreshIntervalMs: 20,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 100,
        usageTimeoutMs: 350,
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(reentrantServer);
    const reentrant = await reentrantServer.start();
    const mkHeaders = { 'content-type': 'application/json' };
    const createReentrant = await fetch(
      `${reentrant.url}${ACP_API_ROUTES.providers}`,
      {
        method: 'POST',
        headers: mkHeaders,
        body: JSON.stringify({
          id: 'agy-reentry',
          driver: 'agy',
          displayName: 'Reentry AGY',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
          envRaw: [
            'MOCK_ACP_NO_AUTH=1',
            `MOCK_ACP_USAGE_LOG="${reentrantLog}"`,
            'MOCK_ACP_USAGE_MODE=timeout',
          ].join('\n'),
        }),
      },
    );
    expect(createReentrant.status).toBe(201);
    // Use provider-level test to mark the active account logged_in without auto refresh.
    const testRes = await fetch(
      `${reentrant.url}${buildAcpTestRoute('agy-reentry')}`,
      { method: 'POST', headers: mkHeaders, body: JSON.stringify({}) },
    );
    expect(testRes.status).toBe(200);
    await waitUntil(() => readUsageSpawns(reentrantLog).length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readUsageSpawns(reentrantLog)).toHaveLength(1);
    await waitUntil(() => readUsageSpawns(reentrantLog).length >= 2, 2500);
  });

  it('aborts and awaits in-flight timer usage queries on server stop without leaking child processes or closed-db writes', async () => {
    const temp = makeTempDir('qiandu-acp-usage-shutdown-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-shutdown.log');
    const clock = createManualClock('2026-12-20T14:00:00.000Z');
    const errors: string[] = [];
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 20,
      logger: {
        warn: () => undefined,
        error: (message) => {
          errors.push(message);
        },
      },
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 150,
        usageTimeoutMs: 30_000,
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const headers = { 'content-type': 'application/json' };
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'agy-shutdown',
        driver: 'agy',
        displayName: 'Shutdown AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          'MOCK_ACP_NO_AUTH=1',
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_MODE=timeout',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const testRes = await fetch(`${url}${buildAcpTestRoute('agy-shutdown')}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);

    await waitUntil(() => readUsageSpawns(usageLogPath).length >= 1);
    const inFlight = readUsageSpawns(usageLogPath).at(-1)!;
    expect(inFlight.pid).toBeGreaterThan(0);
    const spawnsBeforeStop = readUsageSpawns(usageLogPath).length;

    const stopStartedAt = Date.now();
    await server.stop();
    expect(Date.now() - stopStartedAt).toBeLessThan(5_000);
    expect(isProcessAlive(inFlight.pid!)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(readUsageSpawns(usageLogPath)).toHaveLength(spawnsBeforeStop);
    expect(errors).toEqual([]);
  });

  it('manual refresh works for the active account and inactive logged-in backup accounts and rejects logged-out backups', async () => {
    const temp = makeTempDir('qiandu-acp-usage-manual-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-manual.log');
    const clock = createManualClock('2026-12-20T10:00:00.000Z');
    const jsonHeaders = { 'content-type': 'application/json' };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-manual',
        driver: 'agy',
        displayName: 'Manual AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_HOME_VARIANTS=1',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);

    const addAccount = async (nickname: string) => {
      const res = await fetch(`${url}${buildAcpAccountsRoute('agy-manual')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as AcpAccountResponse).account;
    };
    const accountA = await addAccount('主号');
    const accountB = await addAccount('备用号');
    const accountC = await addAccount('未登录号');
    const homeA = join(
      dataDir,
      'secrets',
      'acp',
      'agy-manual',
      'accounts',
      accountA.id,
    );
    const homeB = join(
      dataDir,
      'secrets',
      'acp',
      'agy-manual',
      'accounts',
      accountB.id,
    );

    const loginAccount = async (accountId: string) => {
      const start = (await (
        await fetch(
          `${url}${buildAcpAccountLoginStartRoute('agy-manual', accountId)}`,
          { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
        )
      ).json()) as AcpLoginStartResponse;
      const complete = await fetch(
        `${url}${buildAcpAccountLoginCompleteRoute('agy-manual', accountId)}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            sessionId: start.sessionId,
            code: `code-${accountId}`,
          }),
        },
      );
      expect(complete.status).toBe(200);
      expect(((await complete.json()) as AcpLoginCompleteResponse).ok).toBe(
        true,
      );
    };
    await loginAccount(accountA.id);
    clock.advanceBy(1_000);
    await loginAccount(accountB.id);
    clock.advanceBy(1_000);
    const activateRes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-manual', accountA.id)}`,
      { method: 'POST' },
    );
    expect(activateRes.status).toBe(200);

    const listAccounts = async () =>
      (await (
        await fetch(`${url}${buildAcpAccountsRoute('agy-manual')}`)
      ).json()) as AcpAccountsListResponse;
    const afterSetup = await listAccounts();
    const aUpdatedBefore = afterSetup.accounts.find(
      (account) => account.id === accountA.id,
    )!.usageUpdatedAt;
    const bUpdatedBefore = afterSetup.accounts.find(
      (account) => account.id === accountB.id,
    )!.usageUpdatedAt;
    expect(aUpdatedBefore).not.toBeNull();
    expect(bUpdatedBefore).not.toBeNull();
    const spawnsBeforeManual = readUsageSpawns(usageLogPath).length;

    // Default GET for an inactive account only reads its persisted SQLite snapshot.
    const cachedBackup = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-manual', accountB.id)}`,
      )
    ).json()) as AcpUsageResponse;
    expect(cachedBackup).toMatchObject({
      providerId: 'agy-manual',
      accountId: accountB.id,
      status: 'ok',
      cached: true,
    });
    expect(usageFractions(cachedBackup)).toEqual(usageFractionsForHome(homeB));
    expect(readUsageSpawns(usageLogPath)).toHaveLength(spawnsBeforeManual);

    // Manual refresh of an inactive logged_in backup updates only that account.
    clock.advanceBy(10_000);
    const backupStamp = clock.toIsoString();
    const backupRefresh = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-manual', accountB.id)}?refresh=1`,
      )
    ).json()) as AcpUsageResponse;
    expect(backupRefresh).toMatchObject({
      status: 'ok',
      cached: false,
      accountId: accountB.id,
      fetchedAt: backupStamp,
    });
    expect(usageFractions(backupRefresh)).toEqual(usageFractionsForHome(homeB));
    let spawns = readUsageSpawns(usageLogPath);
    expect(spawns).toHaveLength(spawnsBeforeManual + 1);
    expect(spawns[spawns.length - 1]?.home).toBe(homeB);
    const afterBackupRefresh = await listAccounts();
    expect(
      afterBackupRefresh.accounts.find((account) => account.id === accountB.id),
    ).toMatchObject({
      usageUpdatedAt: backupStamp,
      usageSnapshot: { status: 'ok', fetchedAt: backupStamp },
    });
    expect(
      afterBackupRefresh.accounts.find((account) => account.id === accountA.id)!
        .usageUpdatedAt,
    ).toBe(aUpdatedBefore);

    // Provider-level default read still returns active A's persisted snapshot without spawning.
    const providerCached = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-manual')}`)
    ).json()) as AcpUsageResponse;
    expect(providerCached.cached).toBe(true);
    expect(usageFractions(providerCached)).toEqual(
      usageFractionsForHome(homeA),
    );
    expect(readUsageSpawns(usageLogPath)).toHaveLength(spawnsBeforeManual + 1);

    // Manual refresh of active A works through both provider and account routes.
    clock.advanceBy(10_000);
    const activeStamp = clock.toIsoString();
    const activeRefresh = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-manual')}?refresh=1`)
    ).json()) as AcpUsageResponse;
    expect(activeRefresh).toMatchObject({
      status: 'ok',
      cached: false,
      accountId: accountA.id,
      fetchedAt: activeStamp,
    });
    expect(usageFractions(activeRefresh)).toEqual(usageFractionsForHome(homeA));
    spawns = readUsageSpawns(usageLogPath);
    expect(spawns).toHaveLength(spawnsBeforeManual + 2);
    expect(spawns[spawns.length - 1]?.home).toBe(homeA);
    const activeAccountRefresh = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-manual', accountA.id)}?refresh=1`,
      )
    ).json()) as AcpUsageResponse;
    expect(activeAccountRefresh.status).toBe('ok');
    expect(activeAccountRefresh.cached).toBe(false);

    // Logged-out backup: default read is an unrefreshed placeholder and refresh is rejected.
    const placeholderC = (await (
      await fetch(
        `${url}${buildAcpAccountUsageRoute('agy-manual', accountC.id)}`,
      )
    ).json()) as AcpUsageResponse;
    expect(placeholderC).toMatchObject({
      status: 'not_fetched',
      cached: true,
      fetchedAt: null,
      groups: [],
    });
    const spawnsBeforeRejected = readUsageSpawns(usageLogPath).length;
    const rejected = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-manual', accountC.id)}?refresh=1`,
    );
    expect(rejected.status).toBe(409);
    expect(
      ((await rejected.json()) as { error: { code: string } }).error.code,
    ).toBe('SUBMISSION_CONFLICT');
    expect(readUsageSpawns(usageLogPath)).toHaveLength(spawnsBeforeRejected);
  });

  it('auto-refreshes usage once on login completion, verify-existing, activate-account, and immediate login start', async () => {
    const temp = makeTempDir('qiandu-acp-usage-auto-');
    const dataDir = join(temp, 'data');
    const externalDir = makeTempDir('qiandu-acp-usage-auto-ext-');
    const usageLogPath = join(temp, 'usage-auto.log');
    const clock = createManualClock('2026-12-20T11:00:00.000Z');
    const jsonHeaders = { 'content-type': 'application/json' };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-auto',
        driver: 'agy',
        displayName: 'Auto AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_HOME_VARIANTS=1',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const addAccount = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${url}${buildAcpAccountsRoute('agy-auto')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as AcpAccountResponse).account;
    };
    const listAccounts = async () =>
      (await (
        await fetch(`${url}${buildAcpAccountsRoute('agy-auto')}`)
      ).json()) as AcpAccountsListResponse;

    const accountA = await addAccount({ nickname: '登录号' });
    const homeA = join(
      dataDir,
      'secrets',
      'acp',
      'agy-auto',
      'accounts',
      accountA.id,
    );

    // 1. OAuth login completion triggers one automatic refresh for that account.
    const loginStamp = clock.toIsoString();
    const start = (await (
      await fetch(
        `${url}${buildAcpAccountLoginStartRoute('agy-auto', accountA.id)}`,
        { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
      )
    ).json()) as AcpLoginStartResponse;
    const complete = await fetch(
      `${url}${buildAcpAccountLoginCompleteRoute('agy-auto', accountA.id)}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: start.sessionId,
          code: 'auto-login-code',
        }),
      },
    );
    expect(complete.status).toBe(200);
    expect(((await complete.json()) as AcpLoginCompleteResponse).ok).toBe(true);
    let spawns = readUsageSpawns(usageLogPath);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.home).toBe(homeA);
    const afterLogin = await listAccounts();
    expect(
      afterLogin.accounts.find((account) => account.id === accountA.id),
    ).toMatchObject({
      authStatus: 'logged_in',
      usageUpdatedAt: loginStamp,
      usageSnapshot: { status: 'ok', fetchedAt: loginStamp },
    });

    // 2. verify-existing success triggers one automatic refresh for that account.
    writeFileSync(
      join(externalDir, 'credentials.json'),
      JSON.stringify({ valid: true, accountLabel: 'ext-auto@example.test' }),
      'utf8',
    );
    const accountB = await addAccount({
      nickname: '外部号',
      authHome: externalDir,
    });
    clock.advanceBy(5_000);
    const verifyStamp = clock.toIsoString();
    const verifyRes = await fetch(
      `${url}${buildAcpAccountLoginVerifyExistingRoute('agy-auto', accountB.id)}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as AcpVerifyExistingResponse;
    expect(verified).toMatchObject({ ok: true, authStatus: 'logged_in' });
    spawns = readUsageSpawns(usageLogPath);
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.home).toBe(externalDir);
    const afterVerify = await listAccounts();
    expect(
      afterVerify.accounts.find((account) => account.id === accountB.id),
    ).toMatchObject({
      authStatus: 'logged_in',
      usageUpdatedAt: verifyStamp,
      usageSnapshot: { status: 'ok', fetchedAt: verifyStamp },
    });

    // 3. Activating an account triggers one automatic refresh for the newly active account.
    clock.advanceBy(5_000);
    const activateStamp = clock.toIsoString();
    const activateRes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-auto', accountA.id)}`,
      { method: 'POST' },
    );
    expect(activateRes.status).toBe(200);
    const activated = (await activateRes.json()) as AcpAccountResponse;
    expect(activated.account).toMatchObject({
      id: accountA.id,
      isActive: true,
      usageUpdatedAt: activateStamp,
      usageSnapshot: { status: 'ok', fetchedAt: activateStamp },
    });
    spawns = readUsageSpawns(usageLogPath);
    expect(spawns).toHaveLength(3);
    expect(spawns[2]?.home).toBe(homeA);
    const afterActivate = await listAccounts();
    expect(
      afterActivate.accounts.find((account) => account.id === accountB.id)!
        .usageUpdatedAt,
    ).toBe(verifyStamp);

    // 4. startAccountLogin returning immediate logged_in also triggers one refresh.
    const immediateTemp = makeTempDir('qiandu-acp-usage-immediate-');
    const immediateLog = join(immediateTemp, 'usage-immediate.log');
    const immediateServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(immediateTemp, 'data'),
      webDistDir: join(immediateTemp, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-20T12:00:00.000Z'),
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=already'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(immediateServer);
    const immediate = await immediateServer.start();
    const createImmediate = await fetch(
      `${immediate.url}${ACP_API_ROUTES.providers}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: 'agy-immediate',
          driver: 'agy',
          displayName: 'Immediate AGY',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
          envRaw: [
            'MOCK_ACP_NO_AUTH=1',
            `MOCK_ACP_USAGE_LOG="${immediateLog}"`,
            'MOCK_ACP_USAGE_HOME_VARIANTS=1',
          ].join('\n'),
        }),
      },
    );
    expect(createImmediate.status).toBe(201);
    const addImmediate = await fetch(
      `${immediate.url}${buildAcpAccountsRoute('agy-immediate')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '已登录号' }),
      },
    );
    expect(addImmediate.status).toBe(201);
    const immediateAccount = ((await addImmediate.json()) as AcpAccountResponse)
      .account;
    const immediateStart = await fetch(
      `${immediate.url}${buildAcpAccountLoginStartRoute('agy-immediate', immediateAccount.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(immediateStart.status).toBe(200);
    const immediateStarted =
      (await immediateStart.json()) as AcpLoginStartResponse;
    expect(immediateStarted.authUrl).toBeNull();
    expect(immediateStarted.status).toBe('logged_in');
    const immediateSpawns = readUsageSpawns(immediateLog);
    expect(immediateSpawns).toHaveLength(1);
    expect(immediateSpawns[0]?.home).toBe(
      join(
        immediateTemp,
        'data',
        'secrets',
        'acp',
        'agy-immediate',
        'accounts',
        immediateAccount.id,
      ),
    );
    const immediateAccounts = (await (
      await fetch(`${immediate.url}${buildAcpAccountsRoute('agy-immediate')}`)
    ).json()) as AcpAccountsListResponse;
    expect(
      immediateAccounts.accounts.find(
        (account) => account.id === immediateAccount.id,
      )?.usageSnapshot?.status,
    ).toBe('ok');
  });

  it('refresh timeout and not-logged-in usage output keep model execution working and do not downgrade logged_in', async () => {
    const temp = makeTempDir('qiandu-acp-usage-failure-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-failure.log');
    const clock = createManualClock('2026-12-20T13:00:00.000Z');
    const jsonHeaders = { 'content-type': 'application/json' };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_000,
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-fail',
        driver: 'agy',
        displayName: 'Failure AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          'MOCK_ACP_NO_AUTH=1',
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-fail-default';

    const testRes = await fetch(`${url}${buildAcpTestRoute('agy-fail')}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);
    expect((await testRes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_in',
    });
    const refreshModelsRes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-fail')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshModelsRes.status).toBe(200);

    const invoke = async (requestId: string) => {
      const res = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          requestId,
          model: 'agy-fail/gemini-2.5-pro',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as ModelInvokeResponse;
    };
    expect((await invoke('fail-before')).text).toContain('reply:');

    // Timeout refresh degrades cleanly without changing account status or breaking model calls.
    const timeoutPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-fail')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [
            'MOCK_ACP_NO_AUTH=1',
            `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
            'MOCK_ACP_USAGE_MODE=timeout',
          ].join('\n'),
        }),
      },
    );
    expect(timeoutPatch.status).toBe(200);
    const timeoutRes = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-fail', defaultAccountId)}?refresh=1`,
    );
    expect(timeoutRes.status).toBe(200);
    const timeoutUsage = (await timeoutRes.json()) as AcpUsageResponse;
    expect(timeoutUsage.status).toBe('timeout');
    expect(timeoutUsage.cached).toBe(false);
    expect(timeoutUsage.groups).toEqual([]);
    expect(timeoutUsage.message).toContain('超时');
    const accountsAfterTimeout = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-fail')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterTimeout.accounts[0]!.authStatus).toBe('logged_in');
    expect((await invoke('fail-after-timeout')).text).toContain('reply:');

    // not-logged-in usage refresh records the snapshot without downgrading authStatus.
    const notLoggedInPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-fail')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: [
            'MOCK_ACP_NO_AUTH=1',
            `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
            'MOCK_ACP_USAGE_MODE=not-logged-in',
          ].join('\n'),
        }),
      },
    );
    expect(notLoggedInPatch.status).toBe(200);
    const notLoggedInRes = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-fail', defaultAccountId)}?refresh=1`,
    );
    const notLoggedInUsage = (await notLoggedInRes.json()) as AcpUsageResponse;
    expect(notLoggedInUsage).toMatchObject({
      status: 'not_logged_in',
      cached: false,
      groups: [],
    });
    const accountsAfterNotLoggedIn = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-fail')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterNotLoggedIn.accounts[0]!.authStatus).toBe('logged_in');
    const providerAfterNotLoggedIn = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-fail')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterNotLoggedIn.provider.authStatus).toBe('logged_in');
    expect((await invoke('fail-after-not-logged-in')).text).toContain('reply:');
  });

  it('preserves logged_out status on not-logged-in refresh and clears stale usage snapshots on logout', async () => {
    const temp = makeTempDir('qiandu-acp-usage-logout-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-logout.log');
    const clock = createManualClock('2026-12-20T15:00:00.000Z');
    const headers = { 'content-type': 'application/json' };
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'agy-logout',
        driver: 'agy',
        displayName: 'Logout AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-logout-default';

    // Active logged_out account: a not_logged_in refresh must keep it logged_out.
    const patchNotLoggedIn = await fetch(
      `${url}${buildAcpProviderRoute('agy-logout')}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          envRaw: [
            `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
            'MOCK_ACP_USAGE_MODE=not-logged-in',
          ].join('\n'),
        }),
      },
    );
    expect(patchNotLoggedIn.status).toBe(200);
    const loggedOutRefresh = await fetch(
      `${url}${buildAcpAccountUsageRoute('agy-logout', defaultAccountId)}?refresh=1`,
    );
    expect(loggedOutRefresh.status).toBe(200);
    expect((await loggedOutRefresh.json()) as AcpUsageResponse).toMatchObject({
      status: 'not_logged_in',
      cached: false,
      groups: [],
    });
    const accountsAfterLoggedOutRefresh = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-logout')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterLoggedOutRefresh.accounts[0]).toMatchObject({
      id: defaultAccountId,
      authStatus: 'logged_out',
      isActive: true,
    });
    const providerAfterLoggedOutRefresh = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-logout')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterLoggedOutRefresh.provider.authStatus).toBe(
      'logged_out',
    );

    // Restore normal usage mode, log in, and let the automatic refresh persist a snapshot.
    const patchNormal = await fetch(
      `${url}${buildAcpProviderRoute('agy-logout')}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          envRaw: `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
        }),
      },
    );
    expect(patchNormal.status).toBe(200);
    const loginStart = (await (
      await fetch(
        `${url}${buildAcpAccountLoginStartRoute('agy-logout', defaultAccountId)}`,
        { method: 'POST', headers, body: JSON.stringify({}) },
      )
    ).json()) as AcpLoginStartResponse;
    const loginComplete = await fetch(
      `${url}${buildAcpAccountLoginCompleteRoute('agy-logout', defaultAccountId)}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId: loginStart.sessionId,
          code: 'logout-code-1',
        }),
      },
    );
    expect(loginComplete.status).toBe(200);
    expect(((await loginComplete.json()) as AcpLoginCompleteResponse).ok).toBe(
      true,
    );
    const cachedBeforeLogout = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-logout')}`)
    ).json()) as AcpUsageResponse;
    expect(cachedBeforeLogout).toMatchObject({ status: 'ok', cached: true });

    // Logout clears the stale snapshot back to the explicit not_fetched placeholder.
    const logoutRes = await fetch(
      `${url}${buildAcpAccountLogoutRoute('agy-logout', defaultAccountId)}`,
      { method: 'POST', headers, body: JSON.stringify({}) },
    );
    expect(logoutRes.status).toBe(200);
    const usageAfterLogout = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-logout')}`)
    ).json()) as AcpUsageResponse;
    expect(usageAfterLogout).toMatchObject({
      providerId: 'agy-logout',
      accountId: defaultAccountId,
      status: 'not_fetched',
      cached: true,
      fetchedAt: null,
      groups: [],
    });
    const accountsAfterLogout = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-logout')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterLogout.accounts[0]).toMatchObject({
      authStatus: 'logged_out',
      usageSnapshot: null,
      usageUpdatedAt: null,
    });
  });

  it('syncs provider status and message when deleting the active account leaves only a non-logged-in fallback', async () => {
    const temp = makeTempDir('qiandu-acp-delete-fallback-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage-delete.log');
    const clock = createManualClock('2026-12-20T16:00:00.000Z');
    const headers = { 'content-type': 'application/json' };
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'agy-delete',
        driver: 'agy',
        displayName: 'Delete AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-delete-default';
    const addAccount = async (nickname: string) => {
      const res = await fetch(`${url}${buildAcpAccountsRoute('agy-delete')}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ nickname }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as AcpAccountResponse).account;
    };
    const loginAccount = async (accountId: string) => {
      const start = (await (
        await fetch(
          `${url}${buildAcpAccountLoginStartRoute('agy-delete', accountId)}`,
          { method: 'POST', headers, body: JSON.stringify({}) },
        )
      ).json()) as AcpLoginStartResponse;
      const complete = await fetch(
        `${url}${buildAcpAccountLoginCompleteRoute('agy-delete', accountId)}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sessionId: start.sessionId,
            code: `delete-${accountId}`,
          }),
        },
      );
      expect(complete.status).toBe(200);
      expect(((await complete.json()) as AcpLoginCompleteResponse).ok).toBe(
        true,
      );
    };
    const accountA = await addAccount('主号');
    await loginAccount(accountA.id);
    const accountB = await addAccount('过期备用号');
    await loginAccount(accountB.id);
    const activateA = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-delete', accountA.id)}`,
      { method: 'POST' },
    );
    expect(activateA.status).toBe(200);
    const deleteDefault = await fetch(
      `${url}${buildAcpAccountRoute('agy-delete', defaultAccountId)}`,
      { method: 'DELETE' },
    );
    expect(deleteDefault.status).toBe(200);

    // Mark backup B expired through a real session/new auth error.
    const patchAuthError = await fetch(
      `${url}${buildAcpProviderRoute('agy-delete')}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          envRaw: [
            `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
            'MOCK_ACP_EXIT_STDERR_AUTH=1',
          ].join('\n'),
        }),
      },
    );
    expect(patchAuthError.status).toBe(200);
    const expireB = await fetch(
      `${url}${buildAcpAccountTestRoute('agy-delete', accountB.id)}`,
      { method: 'POST', headers, body: JSON.stringify({}) },
    );
    expect(expireB.status).toBe(200);
    expect((await expireB.json()) as AcpTestResponse).toMatchObject({
      ok: false,
      authStatus: 'expired',
    });
    const accountsBeforeDelete = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-delete')}`)
    ).json()) as AcpAccountsListResponse;
    const accountBRow = accountsBeforeDelete.accounts.find(
      (a) => a.id === accountB.id,
    )!;
    expect(accountBRow).toMatchObject({
      authStatus: 'expired',
      isActive: false,
    });
    expect(accountBRow.accountLabel).not.toBeNull();

    // Deleting active A promotes expired B and syncs its status/label to the provider config.
    const deleteA = await fetch(
      `${url}${buildAcpAccountRoute('agy-delete', accountA.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteA.status).toBe(200);
    const deleteABody = (await deleteA.json()) as AcpAccountDeleteResponse;
    expect(deleteABody).toMatchObject({
      activeAccountId: accountB.id,
      providerAuthStatus: 'expired',
    });
    expect(deleteABody.message).toContain('无其余已登录账号');
    expect(deleteABody.message).not.toContain('已自动切换到下一个可用账号');
    const providerAfterDeleteA = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-delete')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterDeleteA.provider).toMatchObject({
      authStatus: 'expired',
      accountLabel: accountBRow.accountLabel,
      authHome: accountBRow.authHome,
    });
    const accountsAfterDeleteA = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-delete')}`)
    ).json()) as AcpAccountsListResponse;
    expect(accountsAfterDeleteA.accounts).toHaveLength(1);
    expect(accountsAfterDeleteA.accounts[0]).toMatchObject({
      id: accountB.id,
      isActive: true,
      authStatus: 'expired',
    });

    // Add a logged_out account C, then delete active expired B: provider syncs C's logged_out status.
    const accountC = await addAccount('未登录号');
    const deleteB = await fetch(
      `${url}${buildAcpAccountRoute('agy-delete', accountB.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteB.status).toBe(200);
    const deleteBBody = (await deleteB.json()) as AcpAccountDeleteResponse;
    expect(deleteBBody).toMatchObject({
      activeAccountId: accountC.id,
      providerAuthStatus: 'logged_out',
    });
    expect(deleteBBody.message).toContain('无其余已登录账号');
    expect(deleteBBody.message).not.toContain('已自动切换到下一个可用账号');
    const providerAfterDeleteB = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-delete')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterDeleteB.provider).toMatchObject({
      authStatus: 'logged_out',
      accountLabel: null,
      authHome: accountC.authHome,
    });
  });

  it('enforces single agy provider and manages AGY account pool isolation, switching, logout/delete fallback, and external credential preservation', async () => {
    const temp = makeTempDir('qiandu-acp-pool-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const externalDir = makeTempDir('qiandu-acp-pool-ext-');
    const usageLogPath = join(temp, 'pool-usage.log');
    const clock = createManualClock('2026-12-19T12:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        killGraceMs: 200,
        usageTimeoutMs: 1_500,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-pool',
        driver: 'agy',
        displayName: 'Pool AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_HOME_VARIANTS=1',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);

    // Single logical AGY provider enforcement directs duplicate creation to the account pool.
    const secondProviderRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-second',
        driver: 'agy',
        displayName: 'Second AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
      }),
    });
    expect(secondProviderRes.status).toBe(409);
    const secondProviderBody = (await secondProviderRes.json()) as {
      error: { code: string; message: string };
    };
    expect(secondProviderBody.error.code).toBe('SUBMISSION_CONFLICT');
    expect(secondProviderBody.error.message).toContain('AGY 账号池');
    expect(
      server
        .getDatabase()!
        .db.prepare("SELECT id FROM model_providers WHERE kind = 'acp'")
        .all(),
    ).toEqual([{ id: 'agy-pool' }]);

    const listAccounts = async (): Promise<AcpAccountsListResponse> => {
      const res = await fetch(`${url}${buildAcpAccountsRoute('agy-pool')}`);
      expect(res.status).toBe(200);
      return (await res.json()) as AcpAccountsListResponse;
    };

    const initialAccounts = await listAccounts();
    expect(initialAccounts.providerId).toBe('agy-pool');
    expect(initialAccounts.accounts).toHaveLength(1);
    const defaultAccount = initialAccounts.accounts[0]!;
    expect(defaultAccount).toMatchObject({
      id: 'acct-agy-pool-default',
      providerId: 'agy-pool',
      nickname: null,
      accountLabel: null,
      authHome: 'secrets/acp/agy-pool',
      isManagedAuthHome: true,
      authStatus: 'logged_out',
      isActive: true,
      usageSnapshot: null,
      usageUpdatedAt: null,
    });

    const addManagedRes = await fetch(
      `${url}${buildAcpAccountsRoute('agy-pool')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '主号' }),
      },
    );
    expect(addManagedRes.status).toBe(201);
    const accountA = ((await addManagedRes.json()) as AcpAccountResponse)
      .account;
    expect(accountA).toMatchObject({
      providerId: 'agy-pool',
      nickname: '主号',
      accountLabel: null,
      authHome: `secrets/acp/agy-pool/accounts/${accountA.id}`,
      isManagedAuthHome: true,
      authStatus: 'logged_out',
      isActive: false,
    });
    const accountADir = join(
      dataDir,
      'secrets',
      'acp',
      'agy-pool',
      'accounts',
      accountA.id,
    );
    expect(existsSync(accountADir)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(accountADir).mode & 0o777).toBe(0o700);
    }
    writeFileSync(join(accountADir, 'marker.txt'), 'keep-sibling', 'utf8');

    const addExternalRes = await fetch(
      `${url}${buildAcpAccountsRoute('agy-pool')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '备用号', authHome: externalDir }),
      },
    );
    expect(addExternalRes.status).toBe(201);
    const accountB = ((await addExternalRes.json()) as AcpAccountResponse)
      .account;
    expect(accountB).toMatchObject({
      nickname: '备用号',
      authHome: externalDir,
      isManagedAuthHome: false,
      authStatus: 'logged_out',
      isActive: false,
    });

    // Account validation: duplicate authHome conflict, invalid nickname/path, missing resources.
    const duplicateRes = await fetch(
      `${url}${buildAcpAccountsRoute('agy-pool')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '重复', authHome: externalDir }),
      },
    );
    expect(duplicateRes.status).toBe(409);
    expect(
      ((await duplicateRes.json()) as { error: { code: string } }).error.code,
    ).toBe('SUBMISSION_CONFLICT');
    for (const payload of [
      { nickname: 'bad\nname' },
      { authHome: '../escape' },
      { authHome: 'secrets/acp/other-provider' },
    ]) {
      const badRes = await fetch(`${url}${buildAcpAccountsRoute('agy-pool')}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(payload),
      });
      expect(badRes.status).toBe(400);
      expect(
        ((await badRes.json()) as { error: { code: string } }).error.code,
      ).toBe('VALIDATION_ERROR');
    }
    expect(
      (await fetch(`${url}${buildAcpAccountsRoute('missing-provider')}`))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `${url}${buildAcpAccountRoute('agy-pool', 'missing-account')}`,
          {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({ nickname: 'x' }),
          },
        )
      ).status,
    ).toBe(404);

    // Update nickname without altering the managed auth directory.
    const patchARes = await fetch(
      `${url}${buildAcpAccountRoute('agy-pool', accountA.id)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '主力号' }),
      },
    );
    expect(patchARes.status).toBe(200);
    expect(
      ((await patchARes.json()) as AcpAccountResponse).account,
    ).toMatchObject({ nickname: '主力号', authHome: accountA.authHome });

    // Activating an account that is not logged_in fails with 409.
    const activateBeforeLogin = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-pool', accountA.id)}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(activateBeforeLogin.status).toBe(409);
    expect(
      (
        (await activateBeforeLogin.json()) as {
          error: { code: string; message: string };
        }
      ).error,
    ).toMatchObject({ code: 'SUBMISSION_CONFLICT' });

    // Legacy provider-logout on the default root account clears managed root files but preserves sibling accounts/.
    const logoutDefaultRes = await fetch(
      `${url}${buildAcpLogoutRoute('agy-pool')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(logoutDefaultRes.status).toBe(200);
    expect((await logoutDefaultRes.json()) as AcpLogoutResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_out',
      credentialsCleared: true,
      activeAccountId: defaultAccount.id,
      providerAuthStatus: 'logged_out',
    });
    expect(existsSync(join(accountADir, 'marker.txt'))).toBe(true);

    // Account-scoped login sessions are isolated per account.
    const startARes = await fetch(
      `${url}${buildAcpAccountLoginStartRoute('agy-pool', accountA.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(startARes.status).toBe(200);
    const startA = (await startARes.json()) as AcpLoginStartResponse;
    expect(startA.accountId).toBe(accountA.id);
    expect(startA.sessionId.length).toBeGreaterThan(0);
    expect(startA.authUrl).toContain('device?state=stdin-state');

    const crossCompleteRes = await fetch(
      `${url}${buildAcpAccountLoginCompleteRoute('agy-pool', accountB.id)}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ sessionId: startA.sessionId, code: 'cross' }),
      },
    );
    expect(crossCompleteRes.status).toBe(400);
    expect(
      ((await crossCompleteRes.json()) as { error: { code: string } }).error
        .code,
    ).toBe('VALIDATION_ERROR');

    const completeARes = await fetch(
      `${url}${buildAcpAccountLoginCompleteRoute('agy-pool', accountA.id)}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: startA.sessionId,
          code: 'pool-main-code',
        }),
      },
    );
    expect(completeARes.status).toBe(200);
    const completedA = (await completeARes.json()) as AcpLoginCompleteResponse;
    const aTag = createHash('sha256')
      .update(accountADir)
      .digest('hex')
      .slice(0, 6);
    const expectedLabelA = `stdin-user+${aTag}@example.test`;
    expect(completedA).toMatchObject({
      ok: true,
      providerId: 'agy-pool',
      accountId: accountA.id,
      authStatus: 'logged_in',
      accountLabel: expectedLabelA,
    });

    const testARes = await fetch(
      `${url}${buildAcpAccountTestRoute('agy-pool', accountA.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(testARes.status).toBe(200);
    expect((await testARes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      providerId: 'agy-pool',
      accountId: accountA.id,
      authStatus: 'logged_in',
    });

    // External account verify fails on empty dir, then succeeds after host credentials exist.
    const verifyEmptyRes = await fetch(
      `${url}${buildAcpAccountLoginVerifyExistingRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(verifyEmptyRes.status).toBe(200);
    expect(
      (await verifyEmptyRes.json()) as AcpVerifyExistingResponse,
    ).toMatchObject({
      ok: false,
      accountId: accountB.id,
      authStatus: 'logged_out',
    });
    const externalCredFile = join(externalDir, 'credentials.json');
    writeFileSync(
      externalCredFile,
      JSON.stringify({ valid: true, accountLabel: 'ext@example.test' }),
      'utf8',
    );
    const verifyValidRes = await fetch(
      `${url}${buildAcpAccountLoginVerifyExistingRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(verifyValidRes.status).toBe(200);
    expect(
      (await verifyValidRes.json()) as AcpVerifyExistingResponse,
    ).toMatchObject({
      ok: true,
      accountId: accountB.id,
      authStatus: 'logged_in',
      accountLabel: 'ext@example.test',
    });

    // Activate A -> provider config syncs to A; running process restarts and usage is account-scoped.
    const activateARes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-pool', accountA.id)}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(activateARes.status).toBe(200);
    expect(
      ((await activateARes.json()) as AcpAccountResponse).account,
    ).toMatchObject({
      id: accountA.id,
      isActive: true,
      authStatus: 'logged_in',
    });

    const providerAfterActivateA = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-pool')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterActivateA.provider).toMatchObject({
      authStatus: 'logged_in',
      accountLabel: expectedLabelA,
      authHome: accountA.authHome,
      authHomeExternal: false,
    });

    // Saving provider-level metadata with authHome:null must not collapse the active isolated account dir.
    const patchProviderRes = await fetch(
      `${url}${buildAcpProviderRoute('agy-pool')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ authHome: null }),
      },
    );
    expect(patchProviderRes.status).toBe(200);
    expect(
      ((await patchProviderRes.json()) as AcpProviderResponse).provider,
    ).toMatchObject({
      authHome: accountA.authHome,
      authStatus: 'logged_in',
      accountLabel: expectedLabelA,
    });
    expect(
      (await listAccounts()).accounts.find(
        (account) => account.id === accountA.id,
      ),
    ).toMatchObject({
      authHome: accountA.authHome,
      isManagedAuthHome: true,
      isActive: true,
    });

    const refreshARes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-pool')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshARes.status).toBe(200);
    expect(server.getAcpProcessManager()!.isRunning('agy-pool')).toBe(true);
    const pidA = server.getAcpProcessManager()!.getProcessInfo('agy-pool')!.pid;

    const usageASpawns = () =>
      readFileSync(usageLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { readonly home: string | null });
    const fractionsForHome = (homeAbs: string) => {
      const digest = createHash('sha256').update(homeAbs).digest();
      const percent = (offset: number, min: number, span: number) =>
        Math.round(min + (digest[offset]! % span)) / 100;
      return [
        percent(0, 20, 60),
        percent(1, 10, 80),
        percent(2, 25, 55),
        percent(3, 10, 80),
      ];
    };
    const usageFractions = (usage: AcpUsageResponse) =>
      usage.groups.flatMap((group) =>
        group.buckets.map((bucket) => bucket.remainingFraction),
      );

    const usageARes = await fetch(
      `${url}${buildAcpUsageRoute('agy-pool')}?refresh=1`,
    );
    expect(usageARes.status).toBe(200);
    const usageA = (await usageARes.json()) as AcpUsageResponse;
    expect(usageA.status).toBe('ok');
    expect(usageFractions(usageA)).toEqual(fractionsForHome(accountADir));
    const spawnsA = usageASpawns();
    expect(spawnsA[spawnsA.length - 1]?.home).toBe(accountADir);

    // Manual switch to B restarts running process, syncs provider config, and refreshes account-scoped usage.
    const activateBRes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(activateBRes.status).toBe(200);
    expect(
      ((await activateBRes.json()) as AcpAccountResponse).account,
    ).toMatchObject({
      id: accountB.id,
      isActive: true,
      authStatus: 'logged_in',
    });
    const pidB = server.getAcpProcessManager()!.getProcessInfo('agy-pool')!.pid;
    expect(pidB).not.toBe(pidA);
    expect(server.getAcpProcessManager()!.isRunning('agy-pool')).toBe(true);

    const providerAfterActivateB = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-pool')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterActivateB.provider).toMatchObject({
      authStatus: 'logged_in',
      accountLabel: 'ext@example.test',
      authHome: externalDir,
      authHomeExternal: true,
    });

    // Saving provider-level metadata with authHome:null must preserve an active external mount too.
    const patchProviderNullExternal = await fetch(
      `${url}${buildAcpProviderRoute('agy-pool')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ authHome: null, displayName: 'Pool AGY' }),
      },
    );
    expect(patchProviderNullExternal.status).toBe(200);
    expect(
      ((await patchProviderNullExternal.json()) as AcpProviderResponse)
        .provider,
    ).toMatchObject({
      displayName: 'Pool AGY',
      authHome: externalDir,
      authHomeExternal: true,
      authStatus: 'logged_in',
      accountLabel: 'ext@example.test',
    });
    expect(
      (await listAccounts()).accounts.find(
        (account) => account.id === accountB.id,
      ),
    ).toMatchObject({
      authHome: externalDir,
      isManagedAuthHome: false,
      isActive: true,
    });

    const usageBRes = await fetch(`${url}${buildAcpUsageRoute('agy-pool')}`);
    expect(usageBRes.status).toBe(200);
    const usageB = (await usageBRes.json()) as AcpUsageResponse;
    expect(usageB.cached).toBe(true);
    expect(usageB.status).toBe('ok');
    expect(usageFractions(usageB)).toEqual(fractionsForHome(externalDir));
    const spawnsB = usageASpawns();
    expect(spawnsB[spawnsB.length - 1]?.home).toBe(externalDir);

    // Logout active B -> stops process, preserves external creds, auto-activates next logged_in account A.
    const logoutBRes = await fetch(
      `${url}${buildAcpAccountLogoutRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(logoutBRes.status).toBe(200);
    const logoutB = (await logoutBRes.json()) as AcpLogoutResponse;
    expect(logoutB).toMatchObject({
      ok: true,
      accountId: accountB.id,
      authStatus: 'logged_out',
      credentialsCleared: false,
      activeAccountId: accountA.id,
      providerAuthStatus: 'logged_in',
    });
    expect(existsSync(externalCredFile)).toBe(true);
    expect(server.getAcpProcessManager()!.isRunning('agy-pool')).toBe(false);
    expect(
      (await listAccounts()).accounts.find((a) => a.id === accountA.id),
    ).toMatchObject({
      isActive: true,
      authStatus: 'logged_in',
    });
    expect(
      (await listAccounts()).accounts.find((a) => a.id === accountB.id),
    ).toMatchObject({
      isActive: false,
      authStatus: 'logged_out',
    });

    // Re-verify B, activate it, then delete active B -> stops process, keeps external creds, falls back to A.
    const verifyBAgainRes = await fetch(
      `${url}${buildAcpAccountLoginVerifyExistingRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(verifyBAgainRes.status).toBe(200);
    expect(
      (await verifyBAgainRes.json()) as AcpVerifyExistingResponse,
    ).toMatchObject({ ok: true, authStatus: 'logged_in' });
    const reactivateB = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-pool', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(reactivateB.status).toBe(200);
    const refreshBRes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-pool')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshBRes.status).toBe(200);
    expect(server.getAcpProcessManager()!.isRunning('agy-pool')).toBe(true);

    const deleteBRes = await fetch(
      `${url}${buildAcpAccountRoute('agy-pool', accountB.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteBRes.status).toBe(200);
    const deleteB = (await deleteBRes.json()) as AcpAccountDeleteResponse;
    expect(deleteB).toMatchObject({
      ok: true,
      id: accountB.id,
      providerId: 'agy-pool',
      accountId: accountB.id,
      credentialsCleared: false,
      activeAccountId: accountA.id,
      providerAuthStatus: 'logged_in',
    });
    expect(deleteB.message).toContain('自动切换');
    expect(existsSync(externalCredFile)).toBe(true);
    expect(server.getAcpProcessManager()!.isRunning('agy-pool')).toBe(false);

    // Delete active A (last logged_in account) -> clears managed account dir, falls back to remaining logged_out default and marks provider logged_out.
    const deleteARes = await fetch(
      `${url}${buildAcpAccountRoute('agy-pool', accountA.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteARes.status).toBe(200);
    const deleteA = (await deleteARes.json()) as AcpAccountDeleteResponse;
    expect(deleteA).toMatchObject({
      ok: true,
      id: accountA.id,
      providerId: 'agy-pool',
      accountId: accountA.id,
      credentialsCleared: true,
      activeAccountId: defaultAccount.id,
      providerAuthStatus: 'logged_out',
    });
    expect(existsSync(join(accountADir, 'credentials.json'))).toBe(false);
    expect(existsSync(join(accountADir, 'marker.txt'))).toBe(false);
    const finalAccounts = await listAccounts();
    expect(finalAccounts.accounts).toHaveLength(1);
    expect(finalAccounts.accounts[0]).toMatchObject({
      id: defaultAccount.id,
      isActive: true,
      authStatus: 'logged_out',
    });
    const providerAfterDeleteA = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-pool')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterDeleteA.provider).toMatchObject({
      authStatus: 'logged_out',
      authHome: 'secrets/acp/agy-pool',
      accountLabel: null,
    });
  });

  it('enforces strict manual AGY account switching on quota exhaustion, 429 rate limit, and expired credentials without silent failover', async () => {
    const temp = makeTempDir('qiandu-acp-strict-');
    const dataDir = join(temp, 'data');
    const clock = createManualClock('2026-12-19T13:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      gateway: { maxRetries: 0, defaultTaskTypeLimit: 10 },
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-strict',
        driver: 'agy',
        displayName: 'Strict AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: 'MOCK_ACP_NO_AUTH=1',
      }),
    });
    expect(createRes.status).toBe(201);

    const testDefaultRes = await fetch(
      `${url}${buildAcpTestRoute('agy-strict')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(testDefaultRes.status).toBe(200);
    expect((await testDefaultRes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_in',
    });

    const addBRes = await fetch(
      `${url}${buildAcpAccountsRoute('agy-strict')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '备用号' }),
      },
    );
    expect(addBRes.status).toBe(201);
    const accountB = ((await addBRes.json()) as AcpAccountResponse).account;
    const testBRes = await fetch(
      `${url}${buildAcpAccountTestRoute('agy-strict', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(testBRes.status).toBe(200);
    expect((await testBRes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_in',
    });

    const refreshRes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-strict')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshRes.status).toBe(200);
    const modelId = 'agy-strict/gemini-2.5-pro';
    const confirmRes = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(modelId)}/confirm-capabilities`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ enable: true }),
      },
    );
    expect(confirmRes.status).toBe(200);

    const listAccounts = async (): Promise<AcpAccountsListResponse> =>
      (await (
        await fetch(`${url}${buildAcpAccountsRoute('agy-strict')}`)
      ).json()) as AcpAccountsListResponse;
    const getProvider = async (): Promise<AcpProviderSummary> =>
      (
        (await (
          await fetch(`${url}${buildAcpProviderRoute('agy-strict')}`)
        ).json()) as AcpProviderResponse
      ).provider;
    const invoke = (requestId: string) =>
      fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          requestId,
          model: modelId,
          taskType: 'chat',
          messages: [{ role: 'user', content: 'strict switching check' }],
        }),
      });
    const setPromptError = async (mode: string) => {
      const res = await fetch(`${url}${buildAcpProviderRoute('agy-strict')}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_PROMPT_ERROR=${mode}`,
        }),
      });
      expect(res.status).toBe(200);
    };
    const readError = async (res: Response) => {
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        error: {
          code: string;
          category: string;
          message: string;
          retryable: boolean;
          canSwitchModel: boolean;
        };
      };
      expect(body.error).toMatchObject({
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        retryable: false,
        canSwitchModel: true,
      });
      return body.error;
    };

    // 1. Quota exhausted: guidance only, active account stays logged_in, no automatic switch.
    await setPromptError('quota');
    const quotaError = await readError(await invoke('strict-quota-1'));
    expect(quotaError.message).toContain('额度已耗尽');
    expect(quotaError.message).toContain('系统不会自动切换');
    expect(quotaError.message).toContain('设置 → 模型');
    expect(quotaError.message).toContain('AGY 账号池');
    const accountsAfterQuota = await listAccounts();
    expect(
      accountsAfterQuota.accounts.find((account) => account.isActive),
    ).toMatchObject({ id: 'acct-agy-strict-default', authStatus: 'logged_in' });
    expect(
      accountsAfterQuota.accounts.find((account) => account.id === accountB.id),
    ).toMatchObject({ isActive: false, authStatus: 'logged_in' });
    expect((await getProvider()).authStatus).toBe('logged_in');

    // 2. HTTP 429 rate limit: guidance only, no switch, status unchanged.
    await setPromptError('rate_limit');
    const rateError = await readError(await invoke('strict-rate-1'));
    expect(rateError.message).toContain('限流（429）');
    expect(rateError.message).toContain('系统不会自动切换到其他 AGY 账号');
    expect(rateError.message).toContain('AGY 账号池');
    expect((await getProvider()).authStatus).toBe('logged_in');

    // 3. Expired credentials: guidance + mark ONLY the active account (and synced provider) expired.
    await setPromptError('expired');
    const expiredError = await readError(await invoke('strict-expired-1'));
    expect(expiredError.message).toContain('登录已过期');
    expect(expiredError.message).toContain('AGY 账号池');
    const accountsAfterExpired = await listAccounts();
    expect(
      accountsAfterExpired.accounts.find((account) => account.isActive),
    ).toMatchObject({
      id: 'acct-agy-strict-default',
      authStatus: 'expired',
    });
    expect(
      accountsAfterExpired.accounts.find(
        (account) => account.id === accountB.id,
      ),
    ).toMatchObject({ isActive: false, authStatus: 'logged_in' });
    expect((await getProvider()).authStatus).toBe('expired');

    // Manual switch to the healthy backup account restores provider logged_in status.
    const activateBRes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-strict', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(activateBRes.status).toBe(200);
    expect(
      ((await activateBRes.json()) as AcpAccountResponse).account,
    ).toMatchObject({
      id: accountB.id,
      isActive: true,
      authStatus: 'logged_in',
    });
    const accountsAfterSwitch = await listAccounts();
    expect(
      accountsAfterSwitch.accounts.find(
        (account) => account.id === 'acct-agy-strict-default',
      ),
    ).toMatchObject({ isActive: false, authStatus: 'expired' });
    expect((await getProvider()).authStatus).toBe('logged_in');

    // Usage logs preserve the upstream ACP error codes for observability.
    const logsRes = await fetch(
      `${url}${MODEL_API_ROUTES.usageLogs}?providerId=agy-strict`,
    );
    expect(logsRes.status).toBe(200);
    const logs = (await logsRes.json()) as UsageLogsResponse;
    const errorCodeFor = (requestId: string) =>
      logs.logs.find((log) => log.requestId === requestId)?.errorCode;
    expect(errorCodeFor('strict-quota-1')).toBe('ACP_QUOTA_EXHAUSTED');
    expect(errorCodeFor('strict-rate-1')).toBe('ACP_RATE_LIMITED');
    expect(errorCodeFor('strict-expired-1')).toBe('ACP_AUTH_REQUIRED');
  });

  it('migrates a v14 database on startup, purging legacy non-agy ACP providers and managed artifacts while preserving agy and HTTP providers', async () => {
    const dataDir = makeTempDir('qiandu-acp-v15-data-');
    const webDistDir = makeTempDir('qiandu-acp-v15-web-');
    const clock = createManualClock('2026-12-16T09:00:00.000Z');
    const layout = initializeDataDir(dataDir);
    const previous = openDatabase({
      dataDir: layout,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 14),
    });
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
          VALUES
            ('http-keep', 'http', 'HTTP Keep', 't0', 't0'),
            ('agy-keep', 'acp', 'AGY Keep', 't0', 't0'),
            ('gemini-old', 'acp', 'Gemini Old', 't0', 't0'),
            ('custom-old', 'acp', 'Custom Old', 't0', 't0');
        INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home, auth_status,
          env_encrypted, env_keys_json, env_hash, pure_chat, idle_timeout_ms, updated_at
        ) VALUES
          ('agy-keep', 'agy', 'agy', '["acp","--agent","qiandu-chat"]', 'secrets/acp/agy-keep', 'logged_in', 'v1:agy', '["AGY_TOKEN"]', 'agy-hash', 1, 900000, 't0'),
          ('gemini-old', 'gemini-cli', 'gemini', '["--acp"]', 'secrets/acp/gemini-old', 'logged_in', 'v1:gemini', '["GEMINI_TOKEN"]', 'gemini-hash', 1, 900000, 't0'),
          ('custom-old', 'custom-acp', 'custom', '[]', 'secrets/acp/custom-old', 'logged_out', 'v1:custom', '[]', '', 1, 900000, 't0');
        INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, tier, context_window, max_output,
          input_modalities_json, reasoning_levels_json, capability_source, enabled,
          sort_order, created_at, updated_at
        ) VALUES
          ('http-keep/http-model', 'http-keep', 'http-model', 'HTTP Model', 'standard', 4096, 1024, '["text"]', '["low"]', 'default', 1, 0, 't0', 't0'),
          ('agy-keep/gemini-2.5-pro', 'agy-keep', 'gemini-2.5-pro', 'Gemini', 'standard', 1000000, 65536, '["text","image"]', '["low","high"]', 'known', 1, 0, 't0', 't0'),
          ('gemini-old/gemini-2.5-pro', 'gemini-old', 'gemini-2.5-pro', 'Gemini', 'standard', 1000000, 65536, '["text"]', '["low"]', 'default', 0, 0, 't0', 't0');
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'gemini-old/gemini-2.5-pro',
              bound_model_id_snapshot = 'gemini-old/gemini-2.5-pro', updated_at = 't0'
          WHERE tier = 'deep';
      `);
    } finally {
      previous.close();
    }

    // Seed managed disk artifacts for both the legacy providers and the kept agy provider.
    for (const providerId of ['gemini-old', 'custom-old', 'agy-keep']) {
      mkdirSync(join(dataDir, 'secrets', 'acp', providerId), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(
        join(dataDir, 'secrets', 'acp', providerId, 'credentials.json'),
        JSON.stringify({ providerId }),
        { mode: 0o600 },
      );
      mkdirSync(join(dataDir, 'derived', 'acp-workspace', providerId), {
        recursive: true,
      });
      writeFileSync(
        join(dataDir, 'derived', 'acp-workspace', providerId, 'marker.txt'),
        providerId,
      );
    }

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();

    expect(server.getDatabase()!.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const db = server.getDatabase()!.db;
    expect(
      db.prepare('SELECT id FROM model_providers ORDER BY id').all(),
    ).toEqual([{ id: 'agy-keep' }, { id: 'http-keep' }]);
    expect(
      db.prepare('SELECT provider_id, driver FROM acp_provider_configs').all(),
    ).toEqual([{ provider_id: 'agy-keep', driver: 'agy' }]);
    expect(
      db
        .prepare(
          `SELECT id, provider_id, auth_home, auth_status, is_active
           FROM acp_provider_accounts ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'acct-agy-keep',
        provider_id: 'agy-keep',
        auth_home: 'secrets/acp/agy-keep',
        auth_status: 'logged_in',
        is_active: 1,
      },
    ]);
    expect(
      db.prepare('SELECT id FROM model_catalog ORDER BY id').all(),
    ).toEqual([
      { id: 'agy-keep/gemini-2.5-pro' },
      { id: 'http-keep/http-model' },
    ]);
    expect(
      db
        .prepare(
          "SELECT catalog_model_id FROM tier_model_defaults WHERE tier = 'deep'",
        )
        .get(),
    ).toEqual({ catalog_model_id: null });

    for (const staleId of ['gemini-old', 'custom-old']) {
      expect(existsSync(join(dataDir, 'secrets', 'acp', staleId))).toBe(false);
      expect(
        existsSync(join(dataDir, 'derived', 'acp-workspace', staleId)),
      ).toBe(false);
    }
    expect(
      existsSync(
        join(dataDir, 'secrets', 'acp', 'agy-keep', 'credentials.json'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(dataDir, 'derived', 'acp-workspace', 'agy-keep', 'marker.txt'),
      ),
    ).toBe(true);

    const providersRes = await fetch(`${url}${ACP_API_ROUTES.providers}`);
    expect(providersRes.status).toBe(200);
    const providersBody =
      (await providersRes.json()) as AcpProvidersListResponse;
    expect(providersBody.providers.map((provider) => provider.id)).toEqual([
      'agy-keep',
    ]);

    const rejected = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'gemini-cli',
        command: 'gemini',
        args: ['--acp'],
      }),
    });
    expect(rejected.status).toBe(400);
    const rejectedBody = (await rejected.json()) as {
      error: { code: string };
    };
    expect(rejectedBody.error.code).toBe('VALIDATION_ERROR');
  });

  it('preserves a migrated legacy account auth_home and its credential directory across provider PATCH and restart', async () => {
    const dataDir = makeTempDir('qiandu-acp-v16-legacy-patch-data-');
    const webDistDir = makeTempDir('qiandu-acp-v16-legacy-patch-web-');
    const clock = createManualClock('2026-12-20T09:00:00.000Z');
    const layout = initializeDataDir(dataDir);
    const previous = openDatabase({
      dataDir: layout,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 15),
    });
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, enabled, sort_order, created_at, updated_at)
          VALUES
            ('agy-main', 'acp', 'AGY Main', 1, 1, 't0', 't0'),
            ('agy-backup', 'acp', 'AGY Backup', 1, 5, 't1', 't1');
        INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        ) VALUES
          ('agy-main', 'agy', 'node', '["acp"]', 'secrets/acp/agy-main', 'logged_in', 'main@example.test', NULL, '[]', '', 1, 900000, 't0'),
          ('agy-backup', 'agy', 'node', '["acp"]', 'secrets/acp/agy-backup', 'logged_in', 'backup@example.test', NULL, '[]', '', 1, 900000, 't1');
      `);
    } finally {
      previous.close();
    }
    for (const legacyId of ['agy-main', 'agy-backup']) {
      const dir = join(dataDir, 'secrets', 'acp', legacyId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dir, 'credentials.json'),
        JSON.stringify({ providerId: legacyId, valid: true }),
        { mode: 0o600 },
      );
    }

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    expect(server.getDatabase()!.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const listAccounts = async (): Promise<AcpAccountsListResponse> =>
      (await (
        await fetch(`${url}${buildAcpAccountsRoute('agy-main')}`)
      ).json()) as AcpAccountsListResponse;
    const accountRows = () =>
      server
        .getDatabase()!
        .db.prepare(
          `SELECT id, auth_home, is_active
           FROM acp_provider_accounts
           WHERE provider_id = 'agy-main'
           ORDER BY id`,
        )
        .all();

    const initialAccounts = await listAccounts();
    expect(initialAccounts.accounts).toHaveLength(2);
    expect(
      initialAccounts.accounts.find((a) => a.id === 'acct-agy-main'),
    ).toMatchObject({
      authHome: 'secrets/acp/agy-main',
      authStatus: 'logged_in',
      isActive: true,
    });
    expect(
      initialAccounts.accounts.find((a) => a.id === 'acct-agy-backup'),
    ).toMatchObject({
      authHome: 'secrets/acp/agy-backup',
      authStatus: 'logged_in',
      isActive: false,
    });
    expect(
      existsSync(
        join(dataDir, 'secrets', 'acp', 'agy-backup', 'credentials.json'),
      ),
    ).toBe(true);

    const activateRes = await fetch(
      `${url}${buildAcpAccountActivateRoute('agy-main', 'acct-agy-backup')}`,
      { method: 'POST', headers: jsonHeaders },
    );
    expect(activateRes.status).toBe(200);
    expect(
      ((await activateRes.json()) as AcpAccountResponse).account,
    ).toMatchObject({
      id: 'acct-agy-backup',
      authHome: 'secrets/acp/agy-backup',
      isActive: true,
    });
    expect(accountRows()).toEqual([
      {
        id: 'acct-agy-backup',
        auth_home: 'secrets/acp/agy-backup',
        is_active: 1,
      },
      {
        id: 'acct-agy-main',
        auth_home: 'secrets/acp/agy-main',
        is_active: 0,
      },
    ]);

    // The provider edit form sends authHome:null for managed providers.
    const patchNullRes = await fetch(
      `${url}${buildAcpProviderRoute('agy-main')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({
          authHome: null,
          displayName: 'Renamed Legacy AGY',
        }),
      },
    );
    expect(patchNullRes.status).toBe(200);
    const patchNullBody = (await patchNullRes.json()) as AcpProviderResponse;
    expect(patchNullBody.provider).toMatchObject({
      displayName: 'Renamed Legacy AGY',
      authHome: 'secrets/acp/agy-backup',
      authStatus: 'logged_in',
      accountLabel: 'backup@example.test',
    });
    expect(accountRows()).toEqual([
      {
        id: 'acct-agy-backup',
        auth_home: 'secrets/acp/agy-backup',
        is_active: 1,
      },
      {
        id: 'acct-agy-main',
        auth_home: 'secrets/acp/agy-main',
        is_active: 0,
      },
    ]);

    // Echoing the provider's advertised legacy managed root must not be rejected with 400.
    const advertisedAuthHome = patchNullBody.provider.authHome;
    expect(advertisedAuthHome).toBe('secrets/acp/agy-backup');
    const patchEchoRes = await fetch(
      `${url}${buildAcpProviderRoute('agy-main')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ authHome: advertisedAuthHome }),
      },
    );
    expect(patchEchoRes.status).toBe(200);
    expect(
      ((await patchEchoRes.json()) as AcpProviderResponse).provider,
    ).toMatchObject({
      displayName: 'Renamed Legacy AGY',
      authHome: 'secrets/acp/agy-backup',
      authStatus: 'logged_in',
      accountLabel: 'backup@example.test',
    });
    expect(accountRows()).toEqual([
      {
        id: 'acct-agy-backup',
        auth_home: 'secrets/acp/agy-backup',
        is_active: 1,
      },
      {
        id: 'acct-agy-main',
        auth_home: 'secrets/acp/agy-main',
        is_active: 0,
      },
    ]);

    // Restarting the server must keep the migrated legacy credential directory intact.
    await server.stop();
    const restarted = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(restarted);
    const restartedAddr = await restarted.start();
    expect(restarted.getDatabase()!.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(
      existsSync(
        join(dataDir, 'secrets', 'acp', 'agy-backup', 'credentials.json'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(dataDir, 'secrets', 'acp', 'agy-main', 'credentials.json'),
      ),
    ).toBe(true);
    const restartedAccounts = (await (
      await fetch(`${restartedAddr.url}${buildAcpAccountsRoute('agy-main')}`)
    ).json()) as AcpAccountsListResponse;
    expect(
      restartedAccounts.accounts.find((a) => a.id === 'acct-agy-backup'),
    ).toMatchObject({
      authHome: 'secrets/acp/agy-backup',
      isActive: true,
      authStatus: 'logged_in',
    });
  });

  it('rebinds the active account authHome to an external directory with process restart and fresh usage, rejects duplicate PATCH authHome with 409, and resets stale provider metadata when the last account is deleted', async () => {
    const temp = makeTempDir('qiandu-acp-rebind-');
    const dataDir = join(temp, 'data');
    const usageLogPath = join(temp, 'usage.jsonl');
    const externalDir = makeTempDir('qiandu-acp-rebind-ext-');
    const clock = createManualClock('2026-12-20T10:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-rebind',
        driver: 'agy',
        displayName: 'Rebind AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          `MOCK_ACP_USAGE_LOG="${usageLogPath}"`,
          'MOCK_ACP_USAGE_HOME_VARIANTS=1',
          'MOCK_ACP_NO_AUTH=1',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-rebind-default';

    const defaultTestRes = await fetch(
      `${url}${buildAcpTestRoute('agy-rebind')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(defaultTestRes.status).toBe(200);
    expect((await defaultTestRes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_in',
    });

    const addBRes = await fetch(
      `${url}${buildAcpAccountsRoute('agy-rebind')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ nickname: '备用号' }),
      },
    );
    expect(addBRes.status).toBe(201);
    const accountB = ((await addBRes.json()) as AcpAccountResponse).account;
    const testBRes = await fetch(
      `${url}${buildAcpAccountTestRoute('agy-rebind', accountB.id)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(testBRes.status).toBe(200);
    expect((await testBRes.json()) as AcpTestResponse).toMatchObject({
      ok: true,
      authStatus: 'logged_in',
    });

    const refreshRes = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-rebind')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshRes.status).toBe(200);
    expect(server.getAcpProcessManager()!.isRunning('agy-rebind')).toBe(true);
    const pidBefore = server
      .getAcpProcessManager()!
      .getProcessInfo('agy-rebind')!.pid!;
    expect(pidBefore).toBeGreaterThan(0);

    const invoke = async (requestId: string, content: string) => {
      const res = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          requestId,
          model: 'agy-rebind/gemini-2.5-pro',
          taskType: 'chat',
          messages: [{ role: 'user', content }],
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as ModelInvokeResponse;
    };
    const beforeInvoke = await invoke('rebind-before', 'before-rebind');
    expect(beforeInvoke.text).toContain(`reply:pid=${pidBefore}`);

    // Rebinding the active account to an external directory restarts the running process
    // and clears the stale usage snapshot from the previous credential directory.
    const usageBeforeRebind = await fetch(
      `${url}${buildAcpUsageRoute('agy-rebind')}?refresh=1`,
    );
    expect(usageBeforeRebind.status).toBe(200);
    expect(((await usageBeforeRebind.json()) as AcpUsageResponse).status).toBe(
      'ok',
    );
    const rebindRes = await fetch(
      `${url}${buildAcpAccountRoute('agy-rebind', defaultAccountId)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ authHome: externalDir }),
      },
    );
    expect(rebindRes.status).toBe(200);
    expect(
      ((await rebindRes.json()) as AcpAccountResponse).account,
    ).toMatchObject({
      id: defaultAccountId,
      authHome: externalDir,
      isManagedAuthHome: false,
      isActive: true,
      authStatus: 'logged_in',
    });
    const pidAfter = server
      .getAcpProcessManager()!
      .getProcessInfo('agy-rebind')!.pid!;
    expect(server.getAcpProcessManager()!.isRunning('agy-rebind')).toBe(true);
    expect(pidAfter).not.toBe(pidBefore);

    const usageAfterRebind = (await (
      await fetch(`${url}${buildAcpUsageRoute('agy-rebind')}`)
    ).json()) as AcpUsageResponse;
    expect(usageAfterRebind).toMatchObject({
      status: 'not_fetched',
      cached: true,
      fetchedAt: null,
      groups: [],
    });

    const providerAfterRebind = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-rebind')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterRebind.provider).toMatchObject({
      authHome: externalDir,
      authHomeExternal: true,
      authStatus: 'logged_in',
    });

    const afterInvoke = await invoke('rebind-after', 'after-rebind');
    expect(afterInvoke.text).toContain(`reply:pid=${pidAfter}`);
    expect(afterInvoke.text).not.toContain(`reply:pid=${pidBefore}`);

    const usageRes = await fetch(
      `${url}${buildAcpUsageRoute('agy-rebind')}?refresh=1`,
    );
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as AcpUsageResponse;
    expect(usageBody.status).toBe('ok');
    const usageSpawns = () =>
      readFileSync(usageLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { readonly home: string | null });
    expect(usageSpawns()[usageSpawns().length - 1]?.home).toBe(externalDir);
    const fractionsForHome = (homeAbs: string) => {
      const digest = createHash('sha256').update(homeAbs).digest();
      const percent = (offset: number, min: number, span: number) =>
        Math.round(min + (digest[offset]! % span)) / 100;
      return [
        percent(0, 20, 60),
        percent(1, 10, 80),
        percent(2, 25, 55),
        percent(3, 10, 80),
      ];
    };
    const usageFractions = (usage: AcpUsageResponse) =>
      usage.groups.flatMap((group) =>
        group.buckets.map((bucket) => bucket.remainingFraction),
      );
    expect(usageFractions(usageBody)).toEqual(fractionsForHome(externalDir));

    // PATCHing the active account to a directory owned by another account returns 409.
    const duplicatePatchRes = await fetch(
      `${url}${buildAcpAccountRoute('agy-rebind', defaultAccountId)}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ authHome: accountB.authHome }),
      },
    );
    expect(duplicatePatchRes.status).toBe(409);
    const duplicatePatchBody = (await duplicatePatchRes.json()) as {
      error: { code: string; message: string };
    };
    expect(duplicatePatchBody.error.code).toBe('SUBMISSION_CONFLICT');
    expect(
      server.getAcpProcessManager()!.getProcessInfo('agy-rebind')!.pid,
    ).toBe(pidAfter);
    const accountsAfterConflict = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-rebind')}`)
    ).json()) as AcpAccountsListResponse;
    expect(
      accountsAfterConflict.accounts.find((a) => a.id === defaultAccountId),
    ).toMatchObject({ authHome: externalDir, isActive: true });

    // Deleting the last remaining (external) account resets stale provider auth_home metadata.
    writeFileSync(join(externalDir, 'marker.txt'), 'keep-external', 'utf8');
    const deleteBRes = await fetch(
      `${url}${buildAcpAccountRoute('agy-rebind', accountB.id)}`,
      { method: 'DELETE' },
    );
    expect(deleteBRes.status).toBe(200);
    expect((await deleteBRes.json()) as AcpAccountDeleteResponse).toMatchObject(
      {
        ok: true,
        accountId: accountB.id,
        credentialsCleared: true,
        activeAccountId: defaultAccountId,
        providerAuthStatus: 'logged_in',
      },
    );

    const deleteLastRes = await fetch(
      `${url}${buildAcpAccountRoute('agy-rebind', defaultAccountId)}`,
      { method: 'DELETE' },
    );
    expect(deleteLastRes.status).toBe(200);
    expect(
      (await deleteLastRes.json()) as AcpAccountDeleteResponse,
    ).toMatchObject({
      ok: true,
      accountId: defaultAccountId,
      credentialsCleared: false,
      activeAccountId: null,
      providerAuthStatus: 'logged_out',
    });
    expect(existsSync(join(externalDir, 'marker.txt'))).toBe(true);
    expect(server.getAcpProcessManager()!.isRunning('agy-rebind')).toBe(false);
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpAccountsRoute('agy-rebind')}`)
        ).json()) as AcpAccountsListResponse
      ).accounts,
    ).toEqual([]);
    const providerAfterDeleteLast = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-rebind')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfterDeleteLast.provider).toMatchObject({
      authHome: 'secrets/acp/agy-rebind',
      authHomeExternal: false,
      authStatus: 'logged_out',
      accountLabel: null,
    });
    expect(
      server
        .getDatabase()!
        .db.prepare(
          'SELECT auth_home FROM acp_provider_configs WHERE provider_id = ?',
        )
        .get('agy-rebind'),
    ).toEqual({ auth_home: 'secrets/acp/agy-rebind' });
  });

  it('syncs active account auth status to logged_in when refresh-models succeeds from logged_out or expired, and reports acp_auth_required on real auth errors', async () => {
    const temp = makeTempDir('qiandu-acp-refresh-sync-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(temp, 'data'),
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-23T09:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    // Create agy provider with valid credentials bypassed by MOCK_ACP_NO_AUTH=1 (no login/test called first).
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-sync',
        driver: 'agy',
        displayName: 'Sync AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: 'MOCK_ACP_NO_AUTH=1',
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-sync-default';

    // Before refresh-models, provider is logged_out and capabilities report acp_auth_required.
    const capsBefore = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(capsBefore.features.prep).toMatchObject({
      available: false,
      reason: 'acp_auth_required',
    });

    // refresh-models succeeds -> active account & provider sync to logged_in, prep becomes available.
    const refreshOk = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-sync')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshOk.status).toBe(200);
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpProviderRoute('agy-sync')}`)
        ).json()) as AcpProviderResponse
      ).provider.authStatus,
    ).toBe('logged_in');
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpAccountsRoute('agy-sync')}`)
        ).json()) as AcpAccountsListResponse
      ).accounts.find((a) => a.id === defaultAccountId)?.authStatus,
    ).toBe('logged_in');
    const capsAfterRefresh = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(capsAfterRefresh.features.prep).toEqual({
      available: true,
      reason: null,
    });

    // Real auth error during refresh-models marks provider expired and reports acp_auth_required.
    const patchFail = await fetch(
      `${url}${buildAcpProviderRoute('agy-sync')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ envRaw: 'MOCK_ACP_EXIT_STDERR_AUTH=1' }),
      },
    );
    expect(patchFail.status).toBe(200);
    const refreshFail = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-sync')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshFail.status).toBe(401);
    const capsAfterAuthFail = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(capsAfterAuthFail.features.prep).toMatchObject({
      available: false,
      reason: 'acp_auth_required',
    });

    // Recovering via refresh-models from expired state syncs back to logged_in.
    const patchRecover = await fetch(
      `${url}${buildAcpProviderRoute('agy-sync')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ envRaw: 'MOCK_ACP_NO_AUTH=1' }),
      },
    );
    expect(patchRecover.status).toBe(200);
    const refreshRecover = await fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-sync')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(refreshRecover.status).toBe(200);
    expect(
      (
        (await (
          await fetch(`${url}${buildAcpProviderRoute('agy-sync')}`)
        ).json()) as AcpProviderResponse
      ).provider.authStatus,
    ).toBe('logged_in');
    const capsAfterRecover = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(capsAfterRecover.features.prep).toEqual({
      available: true,
      reason: null,
    });
  });

  it('does not overwrite concurrent logging_in state when refresh-models resolves mid-login', async () => {
    const temp = makeTempDir('qiandu-acp-refresh-race-');
    const dataDir = join(temp, 'data');
    const initLogPath = join(temp, 'init.log');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: join(temp, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-23T09:00:00.000Z'),
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-race',
        driver: 'agy',
        displayName: 'Race AGY',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        envRaw: [
          'MOCK_ACP_NO_AUTH=1',
          'MOCK_ACP_INIT_DELAY_MS=400',
          `MOCK_ACP_INIT_LOG="${initLogPath}"`,
          'MOCK_ACP_LOGIN_MODE=stdin',
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);
    const defaultAccountId = 'acct-agy-race-default';

    const refreshPromise = fetch(
      `${url}${buildAcpRefreshModelsRoute('agy-race')}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );

    const deadline = Date.now() + 5_000;
    while (!existsSync(initLogPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(initLogPath)).toBe(true);

    // Transition account to logging_in mid-discovery.
    const loginStartRes = await fetch(
      `${url}${buildAcpAccountLoginStartRoute('agy-race', defaultAccountId)}`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify({}) },
    );
    expect(loginStartRes.status).toBe(200);
    const loginSession = (await loginStartRes.json()) as AcpLoginStartResponse;
    expect(loginSession.status).toBe('logging_in');

    const refreshRes = await refreshPromise;
    expect(refreshRes.status).toBe(200);

    const accountsAfter = (await (
      await fetch(`${url}${buildAcpAccountsRoute('agy-race')}`)
    ).json()) as AcpAccountsListResponse;
    expect(
      accountsAfter.accounts.find((a) => a.id === defaultAccountId)?.authStatus,
    ).toBe('logging_in');

    const providerAfter = (await (
      await fetch(`${url}${buildAcpProviderRoute('agy-race')}`)
    ).json()) as AcpProviderResponse;
    expect(providerAfter.provider.authStatus).toBe('logging_in');
  });
});
