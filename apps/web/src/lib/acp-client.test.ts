import { describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  API_ROUTES,
  buildAcpAccountActivateRoute,
  buildAcpAccountLoginCompleteRoute,
  buildAcpAccountLoginStartRoute,
  buildAcpAccountLoginVerifyExistingRoute,
  buildAcpAccountLogoutRoute,
  buildAcpAccountRoute,
  buildAcpAccountsRoute,
  buildAcpAccountTestRoute,
  buildAcpLoginCompleteRoute,
  buildAcpLoginStartRoute,
  buildAcpLogoutRoute,
  buildAcpRefreshModelsRoute,
  buildAcpAccountUsageRoute,
  buildAcpUsageRoute,
  createManualClock,
  type AcpAccountSummary,
  type AcpUsageResponse,
  type CapabilitiesResponse,
} from '@qiandu/shared';
import { createAcpClient } from './acp-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

function makeCapabilitiesPayload(generatedAt: string): CapabilitiesResponse {
  return {
    generatedAt,
    authMode: 'none',
    aiEnabled: true,
    features: {
      ocr: { available: false, reason: 'acp_auth_required' },
      prep: { available: false, reason: 'acp_auth_required' },
      checkpoint: { available: false, reason: 'acp_auth_required' },
      annotateClassify: { available: false, reason: 'acp_auth_required' },
      review: { available: false, reason: 'acp_auth_required' },
      freeChat: {
        available: false,
        reason: 'acp_auth_required',
        sub: {
          webSearch: { available: false, reason: 'acp_auth_required' },
          noteSearch: { available: false, reason: 'acp_auth_required' },
          semanticSearch: { available: false, reason: 'acp_auth_required' },
          pageControl: { available: false, reason: 'acp_auth_required' },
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
}

describe('frontend acpClient', () => {
  it('invalidates capabilities cache on ACP provider mutations, login completion, logout, and model refresh', async () => {
    const clock = createManualClock('2026-12-14T22:30:00.000Z');
    let capsCalls = 0;

    const fetchImpl: FetchLike = async (input) => {
      if (input === API_ROUTES.capabilities) {
        capsCalls += 1;
        return new Response(
          JSON.stringify(makeCapabilitiesPayload(clock.toIsoString())),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === ACP_API_ROUTES.presets) {
        return new Response(JSON.stringify({ presets: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (input === ACP_API_ROUTES.providers) {
        return new Response(
          JSON.stringify({
            provider: {
              id: 'agy-1',
              kind: 'acp',
              displayName: 'AGY',
              driver: 'agy',
              command: 'agy',
              args: ['acp', '--agent', 'qiandu-chat'],
              authHome: 'secrets/acp/agy-1',
              authHomeExternal: false,
              authStatus: 'logged_out',
              accountLabel: null,
              envKeys: ['HTTP_PROXY'],
              envHash: 'abc',
              pureChat: true,
              idleTimeoutMs: 900_000,
              allowFallback: false,
              maxConcurrency: 4,
              enabled: true,
              sortOrder: 0,
              running: false,
              createdAt: clock.toIsoString(),
              updatedAt: clock.toIsoString(),
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === buildAcpLoginStartRoute('agy-1')) {
        return new Response(
          JSON.stringify({
            sessionId: 's1',
            providerId: 'agy-1',
            authUrl: 'https://accounts.example.test/auth',
            status: 'logging_in',
            message: 'ok',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === buildAcpLoginCompleteRoute('agy-1')) {
        return new Response(
          JSON.stringify({
            ok: true,
            providerId: 'agy-1',
            authStatus: 'logged_in',
            accountLabel: 'reader@example.test',
            message: 'ok',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === buildAcpRefreshModelsRoute('agy-1')) {
        return new Response(
          JSON.stringify({
            providerId: 'agy-1',
            models: [],
            syncedCatalogModels: [],
            configOptionsSupported: true,
            modelOptionId: 'model',
            thoughtLevelOptionId: 'thought_level',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === buildAcpLogoutRoute('agy-1')) {
        return new Response(
          JSON.stringify({
            ok: true,
            providerId: 'agy-1',
            authStatus: 'logged_out',
            credentialsCleared: true,
            message: 'ok',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const acp = createAcpClient({ capabilities, fetchImpl });

    await capabilities.get();
    expect(capsCalls).toBe(1);

    // Read-only presets does not invalidate.
    await acp.listPresets();
    await capabilities.get();
    expect(capsCalls).toBe(1);

    // Creating ACP provider invalidates cache.
    await acp.createProvider({
      driver: 'agy',
      envRaw: 'HTTP_PROXY=http://127.0.0.1:7890',
    });
    await capabilities.get();
    expect(capsCalls).toBe(2);

    // Starting login invalidates cache (status -> logging_in).
    await acp.startLogin('agy-1');
    await capabilities.get();
    expect(capsCalls).toBe(3);

    // Completing login invalidates cache (status -> logged_in).
    await acp.completeLogin('agy-1', { sessionId: 's1', code: '1234' });
    await capabilities.get();
    expect(capsCalls).toBe(4);

    // Refreshing models invalidates cache.
    await acp.refreshModels('agy-1');
    await capabilities.get();
    expect(capsCalls).toBe(5);

    // Logging out invalidates cache.
    await acp.logout('agy-1');
    await capabilities.get();
    expect(capsCalls).toBe(6);
  });

  it('requests account pool routes with expected verbs, payloads, and capability invalidation', async () => {
    const clock = createManualClock('2026-12-19T10:00:00.000Z');
    const providerId = 'agy 1';
    const accountId = 'acct/1';
    const encodedProvider = encodeURIComponent(providerId);
    const encodedAccount = encodeURIComponent(accountId);
    const accountsUrl = `/v1/acp/providers/${encodedProvider}/accounts`;
    const accountUrl = `${accountsUrl}/${encodedAccount}`;
    let capsCalls = 0;
    const calls: Array<{
      readonly url: string;
      readonly method: string;
      readonly body: unknown;
      readonly contentType: string | null;
    }> = [];

    const account: AcpAccountSummary = {
      id: accountId,
      providerId,
      nickname: '主号',
      accountLabel: 'main@example.test',
      authHome: '/var/lib/qiandu/data/secrets/acp/agy-1/accounts/acct-1',
      isManagedAuthHome: true,
      authStatus: 'logged_in',
      isActive: true,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: clock.toIsoString(),
      updatedAt: clock.toIsoString(),
    };

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    const fetchImpl: FetchLike = async (input, init) => {
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: input,
        method,
        body:
          init?.body === undefined || init.body === null
            ? undefined
            : JSON.parse(String(init.body)),
        contentType: headers['content-type'] ?? null,
      });
      if (input === API_ROUTES.capabilities) {
        capsCalls += 1;
        return json(makeCapabilitiesPayload(clock.toIsoString()));
      }
      if (input === accountsUrl && method === 'GET') {
        return json({ providerId, accounts: [account] });
      }
      if (input === accountsUrl && method === 'POST') {
        return json({ account }, 201);
      }
      if (input === accountUrl && method === 'PATCH') {
        return json({ account: { ...account, nickname: '主号-改' } });
      }
      if (input === accountUrl && method === 'DELETE') {
        return json({
          ok: true,
          id: 'agy-1',
          providerId,
          accountId,
          credentialsCleared: true,
          activeAccountId: null,
          providerAuthStatus: 'logged_out',
          message: '已删除',
        });
      }
      if (input === `${accountUrl}/activate` && method === 'POST') {
        return json({ account });
      }
      if (input === `${accountUrl}/login/start` && method === 'POST') {
        return json({
          sessionId: 's-1',
          providerId,
          accountId,
          authUrl: 'https://accounts.example.test/oauth',
          status: 'logging_in',
          message: '已生成链接',
        });
      }
      if (input === `${accountUrl}/login/complete` && method === 'POST') {
        return json({
          ok: true,
          providerId,
          accountId,
          authStatus: 'logged_in',
          accountLabel: 'main@example.test',
          message: '登录成功',
        });
      }
      if (
        input === `${accountUrl}/login/verify-existing` &&
        method === 'POST'
      ) {
        return json({
          ok: true,
          providerId,
          accountId,
          authHome: account.authHome,
          authStatus: 'logged_in',
          accountLabel: 'main@example.test',
          latencyMs: 9,
          message: '校验通过',
        });
      }
      if (input === `${accountUrl}/test` && method === 'POST') {
        return json({
          ok: true,
          providerId,
          accountId,
          latencyMs: 11,
          authStatus: 'logged_in',
          toolCallCount: 0,
          permissionRequestCount: 1,
          blockedMethodCount: 2,
          message: 'pong',
        });
      }
      if (input === `${accountUrl}/logout` && method === 'POST') {
        return json({
          ok: true,
          providerId,
          accountId,
          authStatus: 'logged_out',
          credentialsCleared: true,
          message: '已登出',
        });
      }
      return json({ ok: true });
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const acp = createAcpClient({ capabilities, fetchImpl });

    await capabilities.get();
    expect(capsCalls).toBe(1);
    expect(buildAcpAccountsRoute(providerId)).toBe(accountsUrl);
    expect(buildAcpAccountRoute(providerId, accountId)).toBe(accountUrl);
    expect(buildAcpAccountActivateRoute(providerId, accountId)).toBe(
      `${accountUrl}/activate`,
    );
    expect(buildAcpAccountLoginStartRoute(providerId, accountId)).toBe(
      `${accountUrl}/login/start`,
    );
    expect(buildAcpAccountLoginCompleteRoute(providerId, accountId)).toBe(
      `${accountUrl}/login/complete`,
    );
    expect(buildAcpAccountLoginVerifyExistingRoute(providerId, accountId)).toBe(
      `${accountUrl}/login/verify-existing`,
    );
    expect(buildAcpAccountTestRoute(providerId, accountId)).toBe(
      `${accountUrl}/test`,
    );
    expect(buildAcpAccountLogoutRoute(providerId, accountId)).toBe(
      `${accountUrl}/logout`,
    );

    const listed = await acp.listAccounts(providerId);
    expect(listed.accounts).toHaveLength(1);
    await capabilities.get();
    expect(capsCalls).toBe(1);

    await acp.addAccount(providerId, {
      nickname: '备用号',
      authHome: '/tmp/external-agy',
    });
    await capabilities.get();
    expect(capsCalls).toBe(2);

    await acp.updateAccount(providerId, accountId, { nickname: '主号-改' });
    await capabilities.get();
    expect(capsCalls).toBe(3);

    await acp.activateAccount(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(4);

    await acp.startAccountLogin(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(5);

    await acp.completeAccountLogin(providerId, accountId, {
      sessionId: 's-1',
      code: '1234',
    });
    await capabilities.get();
    expect(capsCalls).toBe(6);

    await acp.verifyAccountExisting(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(7);

    await acp.testAccount(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(8);

    await acp.logoutAccount(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(9);

    await acp.deleteAccount(providerId, accountId);
    await capabilities.get();
    expect(capsCalls).toBe(10);

    const accountCalls = calls.filter(
      (call) => call.url !== API_ROUTES.capabilities,
    );
    expect(
      accountCalls.map(({ url, method, body }) => ({ url, method, body })),
    ).toEqual([
      { url: accountsUrl, method: 'GET', body: undefined },
      {
        url: accountsUrl,
        method: 'POST',
        body: { nickname: '备用号', authHome: '/tmp/external-agy' },
      },
      {
        url: accountUrl,
        method: 'PATCH',
        body: { nickname: '主号-改' },
      },
      { url: `${accountUrl}/activate`, method: 'POST', body: undefined },
      {
        url: `${accountUrl}/login/start`,
        method: 'POST',
        body: {},
      },
      {
        url: `${accountUrl}/login/complete`,
        method: 'POST',
        body: { sessionId: 's-1', code: '1234' },
      },
      {
        url: `${accountUrl}/login/verify-existing`,
        method: 'POST',
        body: {},
      },
      { url: `${accountUrl}/test`, method: 'POST', body: {} },
      { url: `${accountUrl}/logout`, method: 'POST', body: undefined },
      { url: accountUrl, method: 'DELETE', body: undefined },
    ]);
    expect(
      accountCalls
        .filter((call) => call.body !== undefined)
        .every((call) => call.contentType === 'application/json'),
    ).toBe(true);
    expect(
      accountCalls
        .filter((call) => call.body === undefined)
        .every((call) => call.contentType === null),
    ).toBe(true);
  });

  it('requests ACP usage with optional refresh query and forwards the AbortSignal', async () => {
    const clock = createManualClock('2026-12-19T10:00:00.000Z');
    const calls: Array<{
      readonly url: string;
      readonly signal: AbortSignal | null | undefined;
    }> = [];
    const payload: AcpUsageResponse = {
      providerId: 'agy-1',
      status: 'ok',
      message: '已获取账号额度。',
      fetchedAt: clock.toIsoString(),
      cached: true,
      groups: [],
    };
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ url: input, signal: init?.signal });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const acp = createAcpClient({ fetchImpl });
    const controller = new AbortController();

    const plain = await acp.getUsage('agy-1', { signal: controller.signal });
    expect(plain).toEqual(payload);
    const refreshed = await acp.getUsage('agy-1', { refresh: true });
    expect(refreshed).toEqual(payload);

    expect(calls).toEqual([
      {
        url: buildAcpUsageRoute('agy-1'),
        signal: controller.signal,
      },
      {
        url: `${buildAcpUsageRoute('agy-1')}?refresh=1`,
        signal: undefined,
      },
    ]);
  });

  it('requests per-account ACP usage only with explicit refresh and forwards AbortSignal', async () => {
    const calls: Array<{
      readonly url: string;
      readonly signal: AbortSignal | null | undefined;
    }> = [];
    const payload: AcpUsageResponse = {
      providerId: 'agy 1',
      accountId: 'acct/1',
      status: 'not_fetched',
      message: '尚未刷新额度，点击「刷新额度」获取最新数据。',
      fetchedAt: null,
      cached: true,
      groups: [],
    };
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ url: input, signal: init?.signal });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const acp = createAcpClient({ fetchImpl });
    const controller = new AbortController();
    const expectedBase = buildAcpAccountUsageRoute('agy 1', 'acct/1');

    const plain = await acp.getAccountUsage('agy 1', 'acct/1', {
      signal: controller.signal,
    });
    expect(plain).toEqual(payload);
    const explicitFalse = await acp.getAccountUsage('agy 1', 'acct/1', {
      refresh: false,
    });
    expect(explicitFalse).toEqual(payload);
    const refreshed = await acp.getAccountUsage('agy 1', 'acct/1', {
      refresh: true,
    });
    expect(refreshed).toEqual(payload);

    expect(calls).toEqual([
      { url: expectedBase, signal: controller.signal },
      { url: expectedBase, signal: undefined },
      { url: `${expectedBase}?refresh=1`, signal: undefined },
    ]);
    expect(expectedBase).toBe(
      '/v1/acp/providers/agy%201/accounts/acct%2F1/usage',
    );
  });
});
