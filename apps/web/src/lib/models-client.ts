import {
  MODEL_API_ROUTES,
  COGNITIVE_API_ROUTES,
  type TierRoutingDefaultsResponse,
  type UpdateTierRoutingDefaultsRequest,
  type ApiErrorBody,
  type CapabilityCatalogRefreshResponse,
  type CapabilityCatalogResponse,
  type ConfirmModelCapabilitiesRequest,
  type CreateModelRequest,
  type CreateProviderRequest,
  type GatewayTaskType,
  type ModelInvokeRequest,
  type ModelInvokeResponse,
  type ModelPresetsResponse,
  type ModelResponse,
  type ModelsListResponse,
  type ProtocolProbeRequest,
  type ProtocolProbeResponse,
  type ProviderResponse,
  type ProviderTestRequest,
  type ProviderTestResponse,
  type ProvidersListResponse,
  type ReorderModelsRequest,
  type ReorderProvidersRequest,
  type SyncProviderCapabilitiesResponse,
  type UpdateModelRequest,
  type UpdateProviderRequest,
  type UpstreamModelsResponse,
  type UsageLogStatus,
  type UsageLogsResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

interface ModelsClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly capabilities?: CapabilitiesClient;
}

export function createModelsClient(options?: ModelsClientOptions) {
  const fetchImpl: FetchLike =
    options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const capabilities = options?.capabilities ?? capabilitiesClient;

  async function requestJson<T>(
    url: string,
    init?: {
      readonly method?: string;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    let serializedBody: string | undefined;
    if (init?.body !== undefined) {
      headers['content-type'] = 'application/json';
      serializedBody = JSON.stringify(init.body);
    }

    const response = await fetchImpl(url, {
      method: init?.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      body: serializedBody,
      signal: init?.signal,
    });

    if (!response.ok) {
      if (response.status === 401) {
        capabilities.invalidate();
      }

      let parsedError: ApiErrorBody | null;
      try {
        parsedError = (await response.json()) as ApiErrorBody;
      } catch {
        parsedError = null;
      }

      if (parsedError && parsedError.error) {
        throw new ApiClientError({
          status: response.status,
          code: parsedError.error.code,
          category: parsedError.error.category,
          message: parsedError.error.message,
          retryable: parsedError.error.retryable,
          retryAfterSeconds: parsedError.error.retryAfterSeconds,
          lockedUntil: parsedError.error.lockedUntil,
          requestId: parsedError.error.requestId,
          canSwitchModel: parsedError.error.canSwitchModel,
        });
      }

      throw new ApiClientError({
        status: response.status,
        message: `Request failed with HTTP ${response.status}`,
      });
    }

    return (await response.json()) as T;
  }

  return {
    getTierRoutingDefaults(signal?: AbortSignal) {
      return requestJson<TierRoutingDefaultsResponse>(
        COGNITIVE_API_ROUTES.routingDefaults,
        { signal },
      );
    },
    async updateTierRoutingDefaults(body: UpdateTierRoutingDefaultsRequest) {
      const result = await requestJson<TierRoutingDefaultsResponse>(
        COGNITIVE_API_ROUTES.routingDefaults,
        { method: 'PUT', body },
      );
      capabilities.invalidate();
      return result;
    },

    listPresets(signal?: AbortSignal): Promise<ModelPresetsResponse> {
      return requestJson<ModelPresetsResponse>(MODEL_API_ROUTES.presets, {
        signal,
      });
    },

    getCapabilityCatalog(
      signal?: AbortSignal,
    ): Promise<CapabilityCatalogResponse> {
      return requestJson<CapabilityCatalogResponse>(
        MODEL_API_ROUTES.capabilityCatalog,
        { signal },
      );
    },

    async refreshCapabilityCatalog(
      signal?: AbortSignal,
    ): Promise<CapabilityCatalogRefreshResponse> {
      const result = await requestJson<CapabilityCatalogRefreshResponse>(
        MODEL_API_ROUTES.capabilityCatalogRefresh,
        { method: 'POST', body: {}, signal },
      );
      capabilities.invalidate();
      return result;
    },

    listProviders(signal?: AbortSignal): Promise<ProvidersListResponse> {
      return requestJson<ProvidersListResponse>(MODEL_API_ROUTES.providers, {
        signal,
      });
    },

    async createProvider(
      payload: CreateProviderRequest,
    ): Promise<ProviderResponse> {
      const result = await requestJson<ProviderResponse>(
        MODEL_API_ROUTES.providers,
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async updateProvider(
      providerId: string,
      payload: UpdateProviderRequest,
    ): Promise<ProviderResponse> {
      const result = await requestJson<ProviderResponse>(
        `${MODEL_API_ROUTES.providers}/${encodeURIComponent(providerId)}`,
        { method: 'PATCH', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async reorderProviders(
      orderedIds: readonly string[],
    ): Promise<ProvidersListResponse> {
      const body: ReorderProvidersRequest = { orderedIds };
      const result = await requestJson<ProvidersListResponse>(
        MODEL_API_ROUTES.providersReorder,
        { method: 'POST', body },
      );
      capabilities.invalidate();
      return result;
    },

    async deleteProvider(
      providerId: string,
    ): Promise<{ readonly ok: true; readonly id: string }> {
      const result = await requestJson<{
        readonly ok: true;
        readonly id: string;
      }>(`${MODEL_API_ROUTES.providers}/${encodeURIComponent(providerId)}`, {
        method: 'DELETE',
      });
      capabilities.invalidate();
      return result;
    },

    testProvider(
      providerId: string,
      payload: ProviderTestRequest = {},
    ): Promise<ProviderTestResponse> {
      return requestJson<ProviderTestResponse>(
        `${MODEL_API_ROUTES.providers}/${encodeURIComponent(providerId)}/test`,
        { method: 'POST', body: payload },
      );
    },

    listUpstreamModels(
      providerId: string,
      opts?: { readonly signal?: AbortSignal },
    ): Promise<UpstreamModelsResponse> {
      return requestJson<UpstreamModelsResponse>(
        `${MODEL_API_ROUTES.providers}/${encodeURIComponent(providerId)}/upstream-models`,
        { signal: opts?.signal },
      );
    },

    async syncProviderCapabilities(
      providerId: string,
      opts?: { readonly signal?: AbortSignal },
    ): Promise<SyncProviderCapabilitiesResponse> {
      const result = await requestJson<SyncProviderCapabilitiesResponse>(
        `${MODEL_API_ROUTES.providers}/${encodeURIComponent(providerId)}/sync-capabilities`,
        { method: 'POST', body: {}, signal: opts?.signal },
      );
      capabilities.invalidate();
      return result;
    },

    listModels(opts?: {
      readonly providerId?: string;
      readonly signal?: AbortSignal;
    }): Promise<ModelsListResponse> {
      const query = opts?.providerId
        ? `?providerId=${encodeURIComponent(opts.providerId)}`
        : '';
      return requestJson<ModelsListResponse>(
        `${MODEL_API_ROUTES.models}${query}`,
        { signal: opts?.signal },
      );
    },

    async createModel(payload: CreateModelRequest): Promise<ModelResponse> {
      const result = await requestJson<ModelResponse>(MODEL_API_ROUTES.models, {
        method: 'POST',
        body: payload,
      });
      capabilities.invalidate();
      return result;
    },

    async updateModel(
      id: string,
      payload: UpdateModelRequest,
    ): Promise<ModelResponse> {
      const result = await requestJson<ModelResponse>(
        `${MODEL_API_ROUTES.models}/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async deleteModel(
      id: string,
    ): Promise<{ readonly ok: true; readonly id: string }> {
      const result = await requestJson<{
        readonly ok: true;
        readonly id: string;
      }>(`${MODEL_API_ROUTES.models}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      capabilities.invalidate();
      return result;
    },

    async confirmModelCapabilities(
      id: string,
      payload: ConfirmModelCapabilitiesRequest = {},
    ): Promise<ModelResponse> {
      const result = await requestJson<ModelResponse>(
        `${MODEL_API_ROUTES.models}/${encodeURIComponent(id)}/confirm-capabilities`,
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async reorderModels(
      orderedIds: readonly string[],
    ): Promise<ModelsListResponse> {
      const body: ReorderModelsRequest = { orderedIds };
      const result = await requestJson<ModelsListResponse>(
        MODEL_API_ROUTES.modelsReorder,
        { method: 'POST', body },
      );
      capabilities.invalidate();
      return result;
    },

    probeModel(payload: ProtocolProbeRequest): Promise<ProtocolProbeResponse> {
      return requestJson<ProtocolProbeResponse>(MODEL_API_ROUTES.modelsProbe, {
        method: 'POST',
        body: payload,
      });
    },

    invokeModel(
      payload: ModelInvokeRequest,
      signal?: AbortSignal,
    ): Promise<ModelInvokeResponse> {
      return requestJson<ModelInvokeResponse>(MODEL_API_ROUTES.modelsInvoke, {
        method: 'POST',
        body: { ...payload, stream: false },
        signal,
      });
    },

    listUsageLogs(
      params?: {
        readonly limit?: number;
        readonly providerId?: string;
        readonly modelId?: string;
        readonly taskType?: GatewayTaskType;
        readonly status?: UsageLogStatus;
      },
      signal?: AbortSignal,
    ): Promise<UsageLogsResponse> {
      const search = new URLSearchParams();
      if (params?.limit !== undefined) {
        search.set('limit', String(params.limit));
      }
      if (params?.providerId) {
        search.set('providerId', params.providerId);
      }
      if (params?.modelId) {
        search.set('modelId', params.modelId);
      }
      if (params?.taskType) {
        search.set('taskType', params.taskType);
      }
      if (params?.status) {
        search.set('status', params.status);
      }
      const query = search.toString();
      return requestJson<UsageLogsResponse>(
        `${MODEL_API_ROUTES.usageLogs}${query ? `?${query}` : ''}`,
        { signal },
      );
    },
  };
}

export const modelsClient = createModelsClient();
