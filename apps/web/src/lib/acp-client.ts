import {
  ACP_API_ROUTES,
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
  buildAcpLoginVerifyExistingRoute,
  buildAcpLogoutRoute,
  buildAcpProviderRoute,
  buildAcpRefreshModelsRoute,
  buildAcpTestRoute,
  buildAcpUsageRoute,
  type AcpAccountDeleteResponse,
  type AcpAccountResponse,
  type AcpAccountsListResponse,
  type AcpLoginCompleteRequest,
  type AcpLoginCompleteResponse,
  type AcpLoginStartRequest,
  type AcpLoginStartResponse,
  type AcpLogoutResponse,
  type AcpPresetsResponse,
  type AcpProviderResponse,
  type AcpProvidersListResponse,
  type AcpRefreshModelsResponse,
  type AcpTestRequest,
  type AcpTestResponse,
  type AcpUsageResponse,
  type AcpVerifyExistingRequest,
  type AcpVerifyExistingResponse,
  type ApiErrorBody,
  type CreateAcpAccountRequest,
  type CreateAcpProviderRequest,
  type UpdateAcpAccountRequest,
  type UpdateAcpProviderRequest,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

interface AcpClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly capabilities?: CapabilitiesClient;
}

export function createAcpClient(options?: AcpClientOptions) {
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
    listPresets(signal?: AbortSignal): Promise<AcpPresetsResponse> {
      return requestJson<AcpPresetsResponse>(ACP_API_ROUTES.presets, {
        signal,
      });
    },

    listProviders(signal?: AbortSignal): Promise<AcpProvidersListResponse> {
      return requestJson<AcpProvidersListResponse>(ACP_API_ROUTES.providers, {
        signal,
      });
    },

    getProvider(
      providerId: string,
      signal?: AbortSignal,
    ): Promise<AcpProviderResponse> {
      return requestJson<AcpProviderResponse>(
        buildAcpProviderRoute(providerId),
        { signal },
      );
    },

    async createProvider(
      payload: CreateAcpProviderRequest,
    ): Promise<AcpProviderResponse> {
      const result = await requestJson<AcpProviderResponse>(
        ACP_API_ROUTES.providers,
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async updateProvider(
      providerId: string,
      payload: UpdateAcpProviderRequest,
    ): Promise<AcpProviderResponse> {
      const result = await requestJson<AcpProviderResponse>(
        buildAcpProviderRoute(providerId),
        { method: 'PATCH', body: payload },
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
      }>(buildAcpProviderRoute(providerId), { method: 'DELETE' });
      capabilities.invalidate();
      return result;
    },

    async startLogin(
      providerId: string,
      payload: AcpLoginStartRequest = {},
    ): Promise<AcpLoginStartResponse> {
      const result = await requestJson<AcpLoginStartResponse>(
        buildAcpLoginStartRoute(providerId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async completeLogin(
      providerId: string,
      payload: AcpLoginCompleteRequest,
    ): Promise<AcpLoginCompleteResponse> {
      const result = await requestJson<AcpLoginCompleteResponse>(
        buildAcpLoginCompleteRoute(providerId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async verifyExisting(
      providerId: string,
      payload: AcpVerifyExistingRequest = {},
    ): Promise<AcpVerifyExistingResponse> {
      const result = await requestJson<AcpVerifyExistingResponse>(
        buildAcpLoginVerifyExistingRoute(providerId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async logout(providerId: string): Promise<AcpLogoutResponse> {
      const result = await requestJson<AcpLogoutResponse>(
        buildAcpLogoutRoute(providerId),
        { method: 'POST', body: {} },
      );
      capabilities.invalidate();
      return result;
    },

    async testProvider(
      providerId: string,
      payload: AcpTestRequest = {},
    ): Promise<AcpTestResponse> {
      const result = await requestJson<AcpTestResponse>(
        buildAcpTestRoute(providerId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async refreshModels(
      providerId: string,
      signal?: AbortSignal,
    ): Promise<AcpRefreshModelsResponse> {
      const result = await requestJson<AcpRefreshModelsResponse>(
        buildAcpRefreshModelsRoute(providerId),
        { method: 'POST', body: {}, signal },
      );
      capabilities.invalidate();
      return result;
    },

    getUsage(
      providerId: string,
      opts?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
    ): Promise<AcpUsageResponse> {
      const query = opts?.refresh ? '?refresh=1' : '';
      return requestJson<AcpUsageResponse>(
        `${buildAcpUsageRoute(providerId)}${query}`,
        { signal: opts?.signal },
      );
    },

    getAccountUsage(
      providerId: string,
      accountId: string,
      opts?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
    ): Promise<AcpUsageResponse> {
      const query = opts?.refresh ? '?refresh=1' : '';
      return requestJson<AcpUsageResponse>(
        `${buildAcpAccountUsageRoute(providerId, accountId)}${query}`,
        { signal: opts?.signal },
      );
    },

    listAccounts(
      providerId: string,
      signal?: AbortSignal,
    ): Promise<AcpAccountsListResponse> {
      return requestJson<AcpAccountsListResponse>(
        buildAcpAccountsRoute(providerId),
        { signal },
      );
    },

    async addAccount(
      providerId: string,
      payload: CreateAcpAccountRequest,
    ): Promise<AcpAccountResponse> {
      const result = await requestJson<AcpAccountResponse>(
        buildAcpAccountsRoute(providerId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async updateAccount(
      providerId: string,
      accountId: string,
      payload: UpdateAcpAccountRequest,
    ): Promise<AcpAccountResponse> {
      const result = await requestJson<AcpAccountResponse>(
        buildAcpAccountRoute(providerId, accountId),
        { method: 'PATCH', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async deleteAccount(
      providerId: string,
      accountId: string,
    ): Promise<AcpAccountDeleteResponse> {
      const result = await requestJson<AcpAccountDeleteResponse>(
        buildAcpAccountRoute(providerId, accountId),
        { method: 'DELETE' },
      );
      capabilities.invalidate();
      return result;
    },

    async activateAccount(
      providerId: string,
      accountId: string,
    ): Promise<AcpAccountResponse> {
      const result = await requestJson<AcpAccountResponse>(
        buildAcpAccountActivateRoute(providerId, accountId),
        { method: 'POST' },
      );
      capabilities.invalidate();
      return result;
    },

    async startAccountLogin(
      providerId: string,
      accountId: string,
      payload: AcpLoginStartRequest = {},
    ): Promise<AcpLoginStartResponse> {
      const result = await requestJson<AcpLoginStartResponse>(
        buildAcpAccountLoginStartRoute(providerId, accountId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async completeAccountLogin(
      providerId: string,
      accountId: string,
      payload: AcpLoginCompleteRequest,
    ): Promise<AcpLoginCompleteResponse> {
      const result = await requestJson<AcpLoginCompleteResponse>(
        buildAcpAccountLoginCompleteRoute(providerId, accountId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async verifyAccountExisting(
      providerId: string,
      accountId: string,
      payload: AcpVerifyExistingRequest = {},
    ): Promise<AcpVerifyExistingResponse> {
      const result = await requestJson<AcpVerifyExistingResponse>(
        buildAcpAccountLoginVerifyExistingRoute(providerId, accountId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async testAccount(
      providerId: string,
      accountId: string,
      payload: AcpTestRequest = {},
    ): Promise<AcpTestResponse> {
      const result = await requestJson<AcpTestResponse>(
        buildAcpAccountTestRoute(providerId, accountId),
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    async logoutAccount(
      providerId: string,
      accountId: string,
    ): Promise<AcpLogoutResponse> {
      const result = await requestJson<AcpLogoutResponse>(
        buildAcpAccountLogoutRoute(providerId, accountId),
        { method: 'POST' },
      );
      capabilities.invalidate();
      return result;
    },
  };
}

export const acpClient = createAcpClient();
