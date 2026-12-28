import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  GATEWAY_TASK_TYPES,
  COGNITIVE_API_ROUTES,
  MODEL_API_ROUTES,
  USAGE_ANALYTICS_DIMENSIONS,
  USAGE_LOG_STATUSES,
  type GatewayStreamEvent,
  type GatewayTaskType,
  type ModelPresetsResponse,
  type ModelResponse,
  type ModelsListResponse,
  type ProviderResponse,
  type ProvidersListResponse,
  type UsageAnalyticsDimension,
  type UsageAnalyticsResponse,
  type UsageLogStatus,
  type UsageLogsResponse,
} from '@qiandu/shared';
import { CapabilityCatalogUpdateError } from '../models/capability-catalog-errors.ts';
import type { CapabilityCatalogService } from '../models/capability-catalog-service.ts';
import type { ModelCatalogService } from '../models/catalog-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import type { UsageAnalyticsService } from '../models/usage-analytics-service.ts';
import { BUILTIN_HTTP_PROVIDER_PRESETS } from '../models/presets.ts';
import type { ProtocolProbeService } from '../models/probe-service.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';
import {
  parseConfirmCapabilitiesBody,
  parseCreateModelBody,
  parseCreateProviderBody,
  parseModelInvokeBody,
  parseTierRoutingDefaults,
  parseProtocolProbeBody,
  parseProviderTestBody,
  parseReorderIdsBody,
  parseUpdateModelBody,
  parseUpdateProviderBody,
} from './models-request-parsers.ts';

interface ModelsRouterDeps {
  readonly getCatalogService: () => ModelCatalogService | null;
  readonly getCapabilityCatalogService?: () => CapabilityCatalogService | null;
  readonly getProbeService: () => ProtocolProbeService | null;
  readonly getGatewayService: () => ModelGatewayService | null;
  readonly getUsageAnalyticsService?: () => UsageAnalyticsService | null;
  readonly deleteAcpProvider?: (providerId: string) => Promise<boolean>;
  readonly redactor: SecretRedactor;
  readonly respond: ApiResponseHelpers;
}

const PROVIDERS_PREFIX = `${MODEL_API_ROUTES.providers}/`;
const MODELS_PREFIX = `${MODEL_API_ROUTES.models}/`;
const CONFIRM_CAPABILITIES_SUFFIX = '/confirm-capabilities';
const INVOKE_MAX_BODY_BYTES = 4 * 1024 * 1024;

function decodePathSegment(raw: string, label: string): string {
  if (raw.length === 0) {
    throw new ModelServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: `Invalid ${label}.`,
      retryable: false,
    });
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ModelServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: `Invalid ${label} encoding.`,
      retryable: false,
    });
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

function writeSseEvent(
  res: ServerResponse,
  event: GatewayStreamEvent,
  redactor: SecretRedactor,
): void {
  if (res.writableEnded) {
    return;
  }
  const safeData =
    event.type === 'error'
      ? redactor.redact(JSON.stringify(event))
      : redactor.redactKnownSecrets(JSON.stringify(event));
  res.write(`event: ${event.type}\ndata: ${safeData}\n\n`);
}

export function createRequestAbortScope(res: ServerResponse): {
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

function parseUsageFilterQuery(searchParams: URLSearchParams): {
  readonly from?: string;
  readonly to?: string;
  readonly providerId?: string;
  readonly bookId?: string;
  readonly taskType?: GatewayTaskType;
  readonly tzOffsetMinutes?: number;
} {
  const fromRaw = searchParams.get('from');
  const from =
    fromRaw !== null && fromRaw.trim().length > 0 ? fromRaw.trim() : undefined;
  const toRaw = searchParams.get('to');
  const to =
    toRaw !== null && toRaw.trim().length > 0 ? toRaw.trim() : undefined;
  const providerIdRaw = searchParams.get('providerId');
  const providerId =
    providerIdRaw !== null && providerIdRaw.length > 0
      ? providerIdRaw
      : undefined;
  const bookIdRaw = searchParams.get('bookId');
  const bookId =
    bookIdRaw !== null && bookIdRaw.length > 0 ? bookIdRaw : undefined;

  const rawTaskType = searchParams.get('taskType');
  let taskType: GatewayTaskType | undefined;
  if (rawTaskType !== null && rawTaskType.length > 0) {
    if (!GATEWAY_TASK_TYPES.includes(rawTaskType as GatewayTaskType)) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: `Invalid taskType filter "${rawTaskType}".`,
        retryable: false,
      });
    }
    taskType = rawTaskType as GatewayTaskType;
  }

  const rawTz = searchParams.get('tzOffsetMinutes');
  let tzOffsetMinutes: number | undefined;
  if (rawTz !== null && rawTz.trim().length > 0) {
    const trimmedTz = rawTz.trim();
    if (!/^-?\d+$/.test(trimmedTz)) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message:
          'Query parameter "tzOffsetMinutes" must be an integer in [-840, 840].',
        retryable: false,
      });
    }
    const parsedTz = Number(trimmedTz);
    if (!Number.isInteger(parsedTz) || Math.abs(parsedTz) > 840) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message:
          'Query parameter "tzOffsetMinutes" must be an integer in [-840, 840].',
        retryable: false,
      });
    }
    tzOffsetMinutes = parsedTz;
  }

  return {
    from,
    to,
    providerId,
    bookId,
    taskType,
    tzOffsetMinutes,
  };
}

export function createModelsRouter(deps: ModelsRouterDeps) {
  const { respond, redactor } = deps;

  return async function handleModelsRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ): Promise<boolean> {
    const isModelRoute =
      pathname === MODEL_API_ROUTES.presets ||
      pathname === MODEL_API_ROUTES.providers ||
      pathname.startsWith(PROVIDERS_PREFIX) ||
      pathname === MODEL_API_ROUTES.models ||
      pathname.startsWith(MODELS_PREFIX) ||
      pathname === MODEL_API_ROUTES.usageLogs ||
      pathname === MODEL_API_ROUTES.usageAnalytics ||
      pathname === MODEL_API_ROUTES.usageExportCsv;

    if (!isModelRoute) {
      return false;
    }

    const catalog = deps.getCatalogService();
    const capabilityCatalog = deps.getCapabilityCatalogService?.() ?? null;
    const probe = deps.getProbeService();
    const gateway = deps.getGatewayService();
    if (!catalog || !probe || !gateway) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Model gateway is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    const parsedUrl = new URL(req.url ?? pathname, 'http://localhost');

    if (pathname === COGNITIVE_API_ROUTES.routingDefaults) {
      if (method === 'GET' || method === 'HEAD') {
        respond.sendJson(
          res,
          200,
          { slots: gateway.resolver.getTierRoutingDefaults() },
          { headOnly },
        );
      } else if (method === 'PUT') {
        const input = parseTierRoutingDefaults(await readJsonBody(req));
        respond.sendJson(res, 200, {
          slots: gateway.resolver.updateTierRoutingDefaults(input),
        });
      } else sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    // 1. GET /v1/models/presets
    if (pathname === MODEL_API_ROUTES.presets) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const payload: ModelPresetsResponse = {
        presets: BUILTIN_HTTP_PROVIDER_PRESETS,
      };
      respond.sendJson(res, 200, payload, { headOnly });
      return true;
    }

    // 2. GET / POST /v1/providers
    if (pathname === MODEL_API_ROUTES.providers) {
      if (method === 'GET' || method === 'HEAD') {
        const payload: ProvidersListResponse = {
          providers: catalog.listProviders(),
        };
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }
      if (method === 'POST') {
        const body = parseCreateProviderBody(await readJsonBody(req));
        const provider = catalog.createProvider(body);
        const payload: ProviderResponse = { provider };
        respond.sendJson(res, 201, payload);
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    // 2b. Static POST /v1/providers/reorder (checked BEFORE parameterized /v1/providers/:providerId).
    if (pathname === MODEL_API_ROUTES.providersReorder) {
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseReorderIdsBody(await readJsonBody(req));
      const providers = catalog.reorderProviders(body.orderedIds);
      const payload: ProvidersListResponse = { providers };
      respond.sendJson(res, 200, payload);
      return true;
    }

    // 3. /v1/providers/:providerId(/test | /upstream-models | /sync-capabilities)?
    if (pathname.startsWith(PROVIDERS_PREFIX)) {
      const rest = pathname.slice(PROVIDERS_PREFIX.length);
      const parts = rest.split('/');

      if (parts.length === 2 && parts[1] === 'test') {
        if (method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        const providerId = decodePathSegment(parts[0]!, 'providerId');
        const body = parseProviderTestBody(await readJsonBody(req));
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await probe.testProvider(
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

      if (parts.length === 2 && parts[1] === 'upstream-models') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        const providerId = decodePathSegment(parts[0]!, 'providerId');
        const abortScope = createRequestAbortScope(res);
        try {
          // Strictly read-only on GET/HEAD: never write to SQLite.
          const result = await probe.listUpstreamModels(providerId, {
            signal: abortScope.signal,
          });
          respond.sendJson(res, 200, result, { headOnly });
        } finally {
          abortScope.cleanup();
        }
        return true;
      }

      if (parts.length === 2 && parts[1] === 'sync-capabilities') {
        if (method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        const providerId = decodePathSegment(parts[0]!, 'providerId');
        const abortScope = createRequestAbortScope(res);
        try {
          const result = await probe.syncProviderCapabilities(providerId, {
            signal: abortScope.signal,
          });
          respond.sendJson(res, 200, result);
        } finally {
          abortScope.cleanup();
        }
        return true;
      }

      if (parts.length === 1) {
        const providerId = decodePathSegment(parts[0]!, 'providerId');
        if (method === 'GET' || method === 'HEAD') {
          const provider = catalog.getProviderById(providerId);
          if (!provider) {
            throw new ModelServiceError({
              statusCode: 404,
              code: 'NOT_FOUND',
              category: 'network',
              message: `Provider not found: ${providerId}`,
              retryable: false,
            });
          }
          respond.sendJson(res, 200, { provider }, { headOnly });
          return true;
        }
        if (method === 'PATCH') {
          const body = parseUpdateProviderBody(await readJsonBody(req));
          const provider = catalog.updateProvider(providerId, body);
          respond.sendJson(res, 200, { provider });
          return true;
        }
        if (method === 'DELETE') {
          const existing = catalog.getProviderById(providerId);
          if (!existing) {
            throw new ModelServiceError({
              statusCode: 404,
              code: 'NOT_FOUND',
              category: 'network',
              message: `Provider not found: ${providerId}`,
              retryable: false,
            });
          }
          const deleted =
            existing.kind === 'acp' && deps.deleteAcpProvider
              ? await deps.deleteAcpProvider(providerId)
              : catalog.deleteProvider(providerId);
          if (!deleted) {
            throw new ModelServiceError({
              statusCode: 404,
              code: 'NOT_FOUND',
              category: 'network',
              message: `Provider not found: ${providerId}`,
              retryable: false,
            });
          }
          respond.sendJson(res, 200, { ok: true, id: providerId });
          return true;
        }
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }

      return false;
    }

    // 4. Static /v1/models/* actions (checked BEFORE parameterized /v1/models/:id).
    if (pathname === MODEL_API_ROUTES.modelsReorder) {
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseReorderIdsBody(await readJsonBody(req));
      const models = catalog.reorderModels(body.orderedIds);
      const payload: ModelsListResponse = { models };
      respond.sendJson(res, 200, payload);
      return true;
    }

    if (pathname === MODEL_API_ROUTES.modelsProbe) {
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseProtocolProbeBody(await readJsonBody(req));
      const abortScope = createRequestAbortScope(res);
      try {
        const result = await probe.probeProtocols(body, abortScope.signal);
        respond.sendJson(res, 200, result);
      } finally {
        abortScope.cleanup();
      }
      return true;
    }

    if (pathname === MODEL_API_ROUTES.modelsInvoke) {
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = parseModelInvokeBody(
        await readJsonBody(req, INVOKE_MAX_BODY_BYTES),
      );
      const acceptHeader =
        typeof req.headers.accept === 'string'
          ? req.headers.accept.toLowerCase()
          : '';
      const wantsStream =
        body.stream === true ||
        (body.stream === undefined &&
          acceptHeader.includes('text/event-stream'));

      const abortScope = createRequestAbortScope(res);
      if (!wantsStream) {
        try {
          const result = await gateway.invoke(body, {
            signal: abortScope.signal,
          });
          respond.sendJson(res, 200, result, { redactMode: 'known-only' });
        } finally {
          abortScope.cleanup();
        }
        return true;
      }

      let sseStarted = false;
      const ensureSseStarted = (): void => {
        if (sseStarted || res.headersSent) {
          return;
        }
        sseStarted = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        });
      };

      try {
        const result = await gateway.invoke(body, {
          signal: abortScope.signal,
          onEvent: (event) => {
            ensureSseStarted();
            writeSseEvent(res, event, redactor);
          },
        });
        if (!sseStarted && !res.headersSent) {
          ensureSseStarted();
          writeSseEvent(
            res,
            {
              type: 'done',
              usage: result.usage,
              execution: result.execution,
            },
            redactor,
          );
        }
        if (!res.writableEnded) {
          res.end();
        }
      } catch (error) {
        if (sseStarted || res.headersSent) {
          const errorEvent: GatewayStreamEvent = {
            type: 'error',
            code:
              error instanceof ModelServiceError
                ? error.code
                : 'UPSTREAM_ERROR',
            category:
              error instanceof ModelServiceError ? error.category : 'upstream',
            message: redactor.redactError(error),
            retryable:
              error instanceof ModelServiceError ? error.retryable : false,
            ...(error instanceof ModelServiceError &&
            error.canSwitchModel !== undefined
              ? { canSwitchModel: error.canSwitchModel }
              : {}),
          };
          writeSseEvent(res, errorEvent, redactor);
          if (!res.writableEnded) {
            res.end();
          }
          return true;
        }
        throw error;
      } finally {
        abortScope.cleanup();
      }
      return true;
    }

    if (pathname === MODEL_API_ROUTES.capabilityCatalog) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      if (!capabilityCatalog) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'MODEL_UNAVAILABLE',
              category: 'model_unavailable',
              message: 'Model capability catalog is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }
      respond.sendJson(res, 200, capabilityCatalog.getStatus(), { headOnly });
      return true;
    }

    if (pathname === MODEL_API_ROUTES.capabilityCatalogRefresh) {
      if (method !== 'POST') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const body = await readJsonBody(req);
      if (Object.keys(body).length > 0) {
        throw new ModelServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          category: 'network',
          message:
            'Request body for capability catalog refresh must be an empty JSON object.',
          retryable: false,
        });
      }
      if (!capabilityCatalog) {
        throw new ModelServiceError({
          statusCode: 503,
          code: 'MODEL_UNAVAILABLE',
          category: 'model_unavailable',
          message: 'Model capability catalog is not initialized.',
          retryable: true,
        });
      }
      try {
        const result = await capabilityCatalog.refresh();
        respond.sendJson(res, 200, result);
      } catch (error) {
        if (error instanceof CapabilityCatalogUpdateError) {
          throw new ModelServiceError({
            statusCode: 502,
            code: 'UPSTREAM_ERROR',
            category: 'upstream',
            message: `Model capability catalog update failed: ${error.message}`,
            retryable: true,
          });
        }
        throw error;
      }
      return true;
    }

    // 5. GET / POST /v1/models
    if (pathname === MODEL_API_ROUTES.models) {
      if (method === 'GET' || method === 'HEAD') {
        const providerId =
          parsedUrl.searchParams.get('providerId') ?? undefined;
        const payload: ModelsListResponse = {
          models: catalog.listModels(providerId ? { providerId } : undefined),
        };
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }
      if (method === 'POST') {
        const body = parseCreateModelBody(await readJsonBody(req));
        const model = catalog.createModel(body);
        const payload: ModelResponse = { model };
        respond.sendJson(res, 201, payload);
        return true;
      }
      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    // 6. /v1/models/:id/confirm-capabilities and /v1/models/:id
    if (pathname.startsWith(MODELS_PREFIX)) {
      if (pathname.endsWith(CONFIRM_CAPABILITIES_SUFFIX)) {
        const rawId = pathname.slice(
          MODELS_PREFIX.length,
          pathname.length - CONFIRM_CAPABILITIES_SUFFIX.length,
        );
        if (rawId.includes('/')) {
          return false;
        }
        if (method !== 'POST') {
          sendMethodNotAllowed(respond, res, method, pathname, headOnly);
          return true;
        }
        const id = decodePathSegment(rawId, 'model id');
        const body = parseConfirmCapabilitiesBody(await readJsonBody(req));
        const model = catalog.confirmModelCapabilities(id, body);
        respond.sendJson(res, 200, { model });
        return true;
      }

      const rawId = pathname.slice(MODELS_PREFIX.length);
      if (rawId.includes('/')) {
        return false;
      }
      const id = decodePathSegment(rawId, 'model id');

      if (method === 'GET' || method === 'HEAD') {
        const model = catalog.getModelById(id);
        if (!model) {
          throw new ModelServiceError({
            statusCode: 404,
            code: 'NOT_FOUND',
            category: 'network',
            message: `Model not found: ${id}`,
            retryable: false,
          });
        }
        respond.sendJson(res, 200, { model }, { headOnly });
        return true;
      }
      if (method === 'PATCH') {
        const body = parseUpdateModelBody(await readJsonBody(req));
        const model = catalog.updateModel(id, body);
        respond.sendJson(res, 200, { model });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = catalog.deleteModel(id);
        if (!deleted) {
          throw new ModelServiceError({
            statusCode: 404,
            code: 'NOT_FOUND',
            category: 'network',
            message: `Model not found: ${id}`,
            retryable: false,
          });
        }
        respond.sendJson(res, 200, { ok: true, id });
        return true;
      }

      sendMethodNotAllowed(respond, res, method, pathname, headOnly);
      return true;
    }

    // 7. GET /v1/usage/logs
    if (pathname === MODEL_API_ROUTES.usageLogs) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const limitRaw = parsedUrl.searchParams.get('limit');
      let limit: number | undefined;
      if (limitRaw !== null && limitRaw.trim().length > 0) {
        const parsedLimit = Number(limitRaw);
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          throw new ModelServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: 'Query parameter "limit" must be a positive integer.',
            retryable: false,
          });
        }
        limit = parsedLimit;
      }

      const bookIdRaw = parsedUrl.searchParams.get('bookId');
      const bookId =
        bookIdRaw !== null && bookIdRaw.length > 0 ? bookIdRaw : undefined;
      const providerId = parsedUrl.searchParams.get('providerId') ?? undefined;
      const modelId = parsedUrl.searchParams.get('modelId') ?? undefined;
      const rawTaskType = parsedUrl.searchParams.get('taskType');
      let taskType: GatewayTaskType | undefined;
      if (rawTaskType !== null && rawTaskType.length > 0) {
        if (!GATEWAY_TASK_TYPES.includes(rawTaskType as GatewayTaskType)) {
          throw new ModelServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: `Invalid taskType filter "${rawTaskType}".`,
            retryable: false,
          });
        }
        taskType = rawTaskType as GatewayTaskType;
      }

      const rawStatus = parsedUrl.searchParams.get('status');
      let status: UsageLogStatus | undefined;
      if (rawStatus !== null && rawStatus.length > 0) {
        if (!USAGE_LOG_STATUSES.includes(rawStatus as UsageLogStatus)) {
          throw new ModelServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: `Invalid status filter "${rawStatus}".`,
            retryable: false,
          });
        }
        status = rawStatus as UsageLogStatus;
      }

      const payload: UsageLogsResponse = {
        logs: gateway.listUsageLogs({
          limit,
          bookId,
          providerId,
          modelId,
          taskType,
          status,
        }),
      };
      respond.sendJson(res, 200, payload, { headOnly });
      return true;
    }

    // 8. GET /v1/usage/analytics
    if (pathname === MODEL_API_ROUTES.usageAnalytics) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const usageAnalytics = deps.getUsageAnalyticsService?.() ?? null;
      if (!usageAnalytics) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'Usage analytics service is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }
      const rawDimension = parsedUrl.searchParams.get('dimension');
      const dimensionRaw =
        rawDimension !== null && rawDimension.trim().length > 0
          ? rawDimension.trim()
          : 'day';
      if (
        !USAGE_ANALYTICS_DIMENSIONS.includes(
          dimensionRaw as UsageAnalyticsDimension,
        )
      ) {
        throw new ModelServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: `Invalid dimension "${dimensionRaw}". Expected one of: ${USAGE_ANALYTICS_DIMENSIONS.join(', ')}.`,
          retryable: false,
        });
      }
      const filters = parseUsageFilterQuery(parsedUrl.searchParams);
      const payload: UsageAnalyticsResponse = usageAnalytics.getAnalytics({
        dimension: dimensionRaw as UsageAnalyticsDimension,
        ...filters,
      });
      respond.sendJson(res, 200, payload, { headOnly });
      return true;
    }

    // 9. GET /v1/usage/export.csv
    if (pathname === MODEL_API_ROUTES.usageExportCsv) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(respond, res, method, pathname, headOnly);
        return true;
      }
      const usageAnalytics = deps.getUsageAnalyticsService?.() ?? null;
      if (!usageAnalytics) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'Usage analytics service is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }
      const filters = parseUsageFilterQuery(parsedUrl.searchParams);
      const exported = usageAnalytics.exportCsv(filters);
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-length': exported.body.byteLength,
        'content-disposition': `attachment; filename="${exported.filename}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      if (headOnly) {
        res.end();
      } else {
        res.end(exported.body);
      }
      return true;
    }

    return false;
  };
}
