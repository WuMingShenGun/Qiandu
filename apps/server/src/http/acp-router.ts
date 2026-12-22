import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ACP_API_ROUTES,
  ACP_DRIVERS,
  type AcpDriver,
  type AcpAccountResponse,
  type AcpAccountsListResponse,
  type AcpLoginCompleteRequest,
  type AcpLoginStartRequest,
  type AcpPresetsResponse,
  type AcpProviderResponse,
  type AcpProvidersListResponse,
  type AcpTestRequest,
  type AcpVerifyExistingRequest,
  type CreateAcpAccountRequest,
  type CreateAcpProviderRequest,
  type UpdateAcpAccountRequest,
  type UpdateAcpProviderRequest,
} from '@qiandu/shared';
import type { AcpAuthService } from '../acp/acp-auth-service.ts';
import { BUILTIN_ACP_DRIVER_PRESETS } from '../acp/acp-presets.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

interface AcpRouterDeps {
  readonly getAcpAuthService: () => AcpAuthService | null;
  readonly respond: ApiResponseHelpers;
}

const ACP_PROVIDERS_PREFIX = `${ACP_API_ROUTES.providers}/`;

function validationError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
    retryable: false,
  });
}

function decodeSegment(raw: string, label: string): string {
  if (raw.length === 0) {
    throw validationError(`Invalid ${label}.`);
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw validationError(`Invalid ${label} encoding.`);
  }
}

function sendMethodNotAllowed(
  respond: ApiResponseHelpers,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
): void {
  respond.sendError(
    res,
    405,
    {
      error: {
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: `Method ${method} is not allowed on ${pathname}.`,
        retryable: false,
      },
    },
    { headOnly },
  );
}

function readOptionalString(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const val = body[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string') {
    throw validationError(`Field "${field}" must be a string.`);
  }
  return val;
}

function readOptionalNullableString(
  body: Record<string, unknown>,
  field: string,
): string | null | undefined {
  const val = body[field];
  if (val === undefined || val === null) {
    return val;
  }
  if (typeof val !== 'string') {
    throw validationError(`Field "${field}" must be a string or null.`);
  }
  return val;
}

function readOptionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const val = body[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'boolean') {
    throw validationError(`Field "${field}" must be a boolean.`);
  }
  return val;
}

function readOptionalNumber(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const val = body[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw validationError(`Field "${field}" must be a finite number.`);
  }
  return val;
}

function readOptionalStringArray(
  body: Record<string, unknown>,
  field: string,
): readonly string[] | undefined {
  const val = body[field];
  if (val === undefined) {
    return undefined;
  }
  if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
    throw validationError(`Field "${field}" must be an array of strings.`);
  }
  return val as string[];
}

function parseCreateAcpBody(
  body: Record<string, unknown>,
): CreateAcpProviderRequest {
  const driver = body.driver;
  if (
    typeof driver !== 'string' ||
    !ACP_DRIVERS.includes(driver as AcpDriver)
  ) {
    throw validationError(
      `Field "driver" must be one of: ${ACP_DRIVERS.join(', ')}.`,
    );
  }
  return {
    id: readOptionalString(body, 'id'),
    driver: driver as AcpDriver,
    displayName: readOptionalString(body, 'displayName'),
    command: readOptionalString(body, 'command'),
    args: readOptionalStringArray(body, 'args'),
    authHome: readOptionalString(body, 'authHome'),
    envRaw: readOptionalString(body, 'envRaw'),
    pureChat: readOptionalBoolean(body, 'pureChat'),
    idleTimeoutMs: readOptionalNumber(body, 'idleTimeoutMs'),
    allowFallback: readOptionalBoolean(body, 'allowFallback'),
    maxConcurrency: readOptionalNumber(body, 'maxConcurrency'),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

function parseUpdateAcpBody(
  body: Record<string, unknown>,
): UpdateAcpProviderRequest {
  return {
    displayName: readOptionalString(body, 'displayName'),
    command: readOptionalString(body, 'command'),
    args: readOptionalStringArray(body, 'args'),
    authHome: readOptionalNullableString(body, 'authHome'),
    accountLabel: readOptionalNullableString(body, 'accountLabel'),
    envRaw: readOptionalNullableString(body, 'envRaw'),
    pureChat: readOptionalBoolean(body, 'pureChat'),
    idleTimeoutMs: readOptionalNumber(body, 'idleTimeoutMs'),
    allowFallback: readOptionalBoolean(body, 'allowFallback'),
    maxConcurrency: readOptionalNumber(body, 'maxConcurrency'),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

function parseLoginStartBody(
  body: Record<string, unknown>,
): AcpLoginStartRequest {
  if (body.loginCommand !== undefined || body.loginArgs !== undefined) {
    throw validationError(
      'Fields "loginCommand" and "loginArgs" cannot be overridden in HTTP requests.',
    );
  }
  return {
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

function parseLoginCompleteBody(
  body: Record<string, unknown>,
): AcpLoginCompleteRequest {
  return {
    sessionId: readOptionalString(body, 'sessionId'),
    callbackUrl: readOptionalString(body, 'callbackUrl'),
    code: readOptionalString(body, 'code'),
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

function parseVerifyExistingBody(
  body: Record<string, unknown>,
): AcpVerifyExistingRequest {
  return {
    authHome: readOptionalString(body, 'authHome'),
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

function parseTestBody(body: Record<string, unknown>): AcpTestRequest {
  return {
    modelId: readOptionalString(body, 'modelId'),
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

function parseAcpAccountBody(
  body: Record<string, unknown>,
): CreateAcpAccountRequest & UpdateAcpAccountRequest {
  return {
    nickname: readOptionalNullableString(body, 'nickname'),
    authHome: readOptionalNullableString(body, 'authHome'),
  };
}

function parseUsageRefreshQuery(req: IncomingMessage): boolean {
  const parsed = new URL(req.url ?? '/', 'http://localhost');
  let refresh = false;
  let seen = 0;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (key !== 'refresh') {
      throw validationError(`Unknown query parameter "${key}".`);
    }
    seen += 1;
    if (seen > 1) {
      throw validationError('Query parameter "refresh" must not be repeated.');
    }
    if (value === '1' || value === 'true') {
      refresh = true;
    } else if (value === '0' || value === 'false') {
      refresh = false;
    } else {
      throw validationError(
        'Query parameter "refresh" must be 1, true, 0, or false.',
      );
    }
  }
  return refresh;
}

function createRequestAbortScope(res: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      controller.abort(new Error('Client disconnected.'));
    }
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup() {
      res.off('close', onClose);
    },
  };
}

export function createAcpRouter(deps: AcpRouterDeps) {
  const { respond } = deps;

  return async function handleAcpRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ): Promise<boolean> {
    const isAcpRoute =
      pathname === ACP_API_ROUTES.presets ||
      pathname === ACP_API_ROUTES.providers ||
      pathname.startsWith(ACP_PROVIDERS_PREFIX);

    if (!isAcpRoute) {
      return false;
    }

    const acp = deps.getAcpAuthService();
    if (!acp) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'ACP framework is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    // 1. GET /v1/acp/presets
    if (pathname === ACP_API_ROUTES.presets) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const payload: AcpPresetsResponse = {
        presets: BUILTIN_ACP_DRIVER_PRESETS,
      };
      respond.sendJson(res, 200, payload, { headOnly });
      return true;
    }

    // 2. GET / POST /v1/acp/providers
    if (pathname === ACP_API_ROUTES.providers) {
      if (method === 'GET' || method === 'HEAD') {
        const payload: AcpProvidersListResponse = {
          providers: acp.listProviders(),
        };
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }
      if (method === 'POST') {
        const body = parseCreateAcpBody(await readJsonBody(req));
        const provider = acp.createProvider(body);
        const payload: AcpProviderResponse = { provider };
        respond.sendJson(res, 201, payload);
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    // 2b. AGY account pool routes under /v1/acp/providers/:providerId/accounts
    const accountsRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts',
    );
    if (accountsRoute) {
      const [providerId] = accountsRoute as [string];
      if (method === 'GET' || method === 'HEAD') {
        const payload: AcpAccountsListResponse = acp.listAccounts(providerId);
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }
      if (method === 'POST') {
        const body = parseAcpAccountBody(await readJsonBody(req));
        const payload: AcpAccountResponse = await acp.addAccount(
          providerId,
          body,
        );
        respond.sendJson(res, 201, payload);
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    const accountUsageRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/usage',
    );
    if (accountUsageRoute) {
      const [providerId, accountId] = accountUsageRoute as [string, string];
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const refresh = parseUsageRefreshQuery(req);
      const abortScope = createRequestAbortScope(res);
      try {
        const result = await acp.getAccountUsage(providerId, accountId, {
          refresh,
          signal: abortScope.signal,
        });
        respond.sendJson(res, 200, result, { headOnly });
      } finally {
        abortScope.cleanup();
      }
      return true;
    }

    const accountRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId',
    );
    if (accountRoute) {
      const [providerId, accountId] = accountRoute as [string, string];
      if (method === 'PATCH') {
        const body = parseAcpAccountBody(await readJsonBody(req));
        const payload = await acp.updateAccount(providerId, accountId, body);
        respond.sendJson(res, 200, payload);
        return true;
      }
      if (method === 'DELETE') {
        const payload = await acp.deleteAccount(providerId, accountId);
        respond.sendJson(res, 200, payload);
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    const activateRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/activate',
    );
    if (activateRoute) {
      const [providerId, accountId] = activateRoute as [string, string];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const payload = await acp.activateAccount(providerId, accountId);
      respond.sendJson(res, 200, payload);
      return true;
    }

    const accountLoginStartRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/login/start',
    );
    if (accountLoginStartRoute) {
      const [providerId, accountId] = accountLoginStartRoute as [
        string,
        string,
      ];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseLoginStartBody(await readJsonBody(req));
      const result = await acp.startAccountLogin(providerId, accountId, body);
      respond.sendJson(res, 200, result, { redactMode: 'known-only' });
      return true;
    }

    const accountLoginCompleteRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/login/complete',
    );
    if (accountLoginCompleteRoute) {
      const [providerId, accountId] = accountLoginCompleteRoute as [
        string,
        string,
      ];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseLoginCompleteBody(await readJsonBody(req));
      const result = await acp.completeAccountLogin(
        providerId,
        accountId,
        body,
      );
      respond.sendJson(res, 200, result);
      return true;
    }

    const accountLoginVerifyRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/login/verify-existing',
    );
    if (accountLoginVerifyRoute) {
      const [providerId, accountId] = accountLoginVerifyRoute as [
        string,
        string,
      ];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseVerifyExistingBody(await readJsonBody(req));
      const abortScope = createRequestAbortScope(res);
      try {
        const result = await acp.verifyAccountExisting(
          providerId,
          accountId,
          body,
          abortScope.signal,
        );
        respond.sendJson(res, 200, result);
      } finally {
        abortScope.cleanup();
      }
      return true;
    }

    const accountTestRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/test',
    );
    if (accountTestRoute) {
      const [providerId, accountId] = accountTestRoute as [string, string];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseTestBody(await readJsonBody(req));
      const abortScope = createRequestAbortScope(res);
      try {
        const result = await acp.testAccount(
          providerId,
          accountId,
          body,
          abortScope.signal,
        );
        respond.sendJson(res, 200, result);
      } finally {
        abortScope.cleanup();
      }
      return true;
    }

    const accountLogoutRoute = matchRoute(
      pathname,
      '/v1/acp/providers/:providerId/accounts/:accountId/logout',
    );
    if (accountLogoutRoute) {
      const [providerId, accountId] = accountLogoutRoute as [string, string];
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const result = await acp.logoutAccount(providerId, accountId);
      respond.sendJson(res, 200, result);
      return true;
    }

    // 3. /v1/acp/providers/:providerId(...)
    const rest = pathname.slice(ACP_PROVIDERS_PREFIX.length);
    const parts = rest.split('/');
    const providerId = decodeSegment(parts[0] ?? '', 'providerId');

    if (parts.length === 1) {
      if (method === 'GET' || method === 'HEAD') {
        const provider = acp.getProviderById(providerId);
        if (!provider) {
          throw new ModelServiceError({
            statusCode: 404,
            code: 'NOT_FOUND',
            category: 'network',
            message: `ACP provider not found: ${providerId}`,
            retryable: false,
          });
        }
        respond.sendJson(res, 200, { provider }, { headOnly });
        return true;
      }
      if (method === 'PATCH') {
        const body = parseUpdateAcpBody(await readJsonBody(req));
        const provider = await acp.updateProvider(providerId, body);
        respond.sendJson(res, 200, { provider });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = await acp.deleteProvider(providerId);
        if (!deleted) {
          throw new ModelServiceError({
            statusCode: 404,
            code: 'NOT_FOUND',
            category: 'network',
            message: `ACP provider not found: ${providerId}`,
            retryable: false,
          });
        }
        respond.sendJson(res, 200, { ok: true, id: providerId });
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    if (parts.length === 3 && parts[1] === 'login') {
      const action = parts[2];
      if (
        action !== 'start' &&
        action !== 'complete' &&
        action !== 'verify-existing'
      ) {
        return false;
      }
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      if (action === 'start') {
        const body = parseLoginStartBody(await readJsonBody(req));
        const result = await acp.startLogin(providerId, body);
        respond.sendJson(res, 200, result, { redactMode: 'known-only' });
        return true;
      }
      if (action === 'complete') {
        const body = parseLoginCompleteBody(await readJsonBody(req));
        const result = await acp.completeLogin(providerId, body);
        respond.sendJson(res, 200, result);
        return true;
      }
      if (action === 'verify-existing') {
        const body = parseVerifyExistingBody(await readJsonBody(req));
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await acp.verifyExisting(
            providerId,
            body,
            abortScope.signal,
          );
          respond.sendJson(res, 200, result);
        } finally {
          abortScope.cleanup();
        }
        return true;
      }
      return false;
    }

    if (parts.length === 2) {
      const action = parts[1];
      if (action === 'usage') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        const refresh = parseUsageRefreshQuery(req);
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await acp.getUsage(providerId, {
            refresh,
            signal: abortScope.signal,
          });
          respond.sendJson(res, 200, result, { headOnly });
        } finally {
          abortScope.cleanup();
        }
        return true;
      }
      if (
        action !== 'logout' &&
        action !== 'test' &&
        action !== 'refresh-models'
      ) {
        return false;
      }
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      if (action === 'logout') {
        const result = await acp.logout(providerId);
        respond.sendJson(res, 200, result);
        return true;
      }
      if (action === 'test') {
        const body = parseTestBody(await readJsonBody(req));
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await acp.testProvider(
            providerId,
            body,
            abortScope.signal,
          );
          respond.sendJson(res, 200, result);
        } finally {
          abortScope.cleanup();
        }
        return true;
      }
      if (action === 'refresh-models') {
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await acp.refreshModels(providerId, abortScope.signal);
          respond.sendJson(res, 200, result);
        } finally {
          abortScope.cleanup();
        }
        return true;
      }
    }

    return false;
  };
}
