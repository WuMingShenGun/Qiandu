import {
  API_ROUTES,
  AUTH_PAIRING_API_ROUTES,
  COGNITIVE_API_ROUTES,
  SYSTEM_TLS_API_ROUTES,
  type CognitiveRuntimeSettings,
  type ConsumePairTokenRequest,
  type CreatePairTokenRequest,
  type CreatePairTokenResponse,
  type SystemTlsStatusResponse,
  type UpdateCognitiveSettingsRequest,
  type AiEnabledSettingRequest,
  type AiEnabledSettingResponse,
  type ApiErrorBody,
  type ApiErrorCode,
  type AuthActionResponse,
  type AuthChangePasswordRequest,
  type AuthLoginRequest,
  type AuthMode,
  type AuthResetPasswordRequest,
  type AuthSessionsResponse,
  type AuthSetupRequest,
  type AuthStatusResponse,
  type ErrorCategory,
  type PrivacyReadingSettings,
  type UpdatePrivacyReadingSettingsRequest,
  PRIVACY_SETTINGS_API_ROUTES,
} from '@qiandu/shared';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';
import {
  offlineCache as defaultOfflineCache,
  type OfflineCache,
} from './offline-cache.ts';
import { endNoteWriteSession } from './note-write-lifecycle.ts';
import { formatApiErrorMessage } from './error-messages.ts';
import {
  readingPositionStore as defaultReadingPositionStore,
  type ReadingPositionStore,
} from './reading-position.ts';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code?: ApiErrorCode;
  readonly category?: ErrorCategory;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly lockedUntil?: string;
  readonly requestId?: string;
  readonly canSwitchModel?: boolean;
  readonly reason?: ApiErrorBody['error']['reason'];
  readonly rawMessage: string;
  readonly rawDetail: string | null;
  readonly userMessage: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: ApiErrorCode;
    readonly category?: ErrorCategory;
    readonly retryable?: boolean;
    readonly retryAfterSeconds?: number;
    readonly lockedUntil?: string;
    readonly requestId?: string;
    readonly canSwitchModel?: boolean;
    readonly reason?: ApiErrorBody['error']['reason'];
  }) {
    const formatted = formatApiErrorMessage({
      code: options.code,
      reason: options.reason,
      status: options.status,
      rawMessage: options.message,
      retryAfterSeconds: options.retryAfterSeconds,
      lockedUntil: options.lockedUntil,
    });
    super(formatted.userMessage);
    this.name = 'ApiClientError';
    this.status = options.status;
    this.code = options.code;
    this.category = options.category;
    this.retryable = options.retryable ?? false;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.lockedUntil = options.lockedUntil;
    this.requestId = options.requestId;
    this.canSwitchModel = options.canSwitchModel;
    this.reason = options.reason;
    this.rawMessage = options.message;
    this.userMessage = formatted.userMessage;
    this.rawDetail = formatted.rawDetail;
  }
}

interface AuthClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly capabilities?: CapabilitiesClient;
  readonly offlineCache?: OfflineCache;
  readonly readingPositions?: ReadingPositionStore;
}

interface ObservedAuthState {
  readonly authMode: AuthMode;
  readonly initialized: boolean;
  readonly authenticated: boolean;
}

export function createAuthClient(options?: AuthClientOptions) {
  const fetchImpl: FetchLike =
    options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const capabilities = options?.capabilities ?? capabilitiesClient;
  const offlineCache = options?.offlineCache ?? defaultOfflineCache;
  const readingPositions =
    options?.readingPositions ?? defaultReadingPositionStore;

  async function clearLocalSessionData(): Promise<void> {
    const logout = endNoteWriteSession();
    readingPositions.clearAll();
    await Promise.all([logout, offlineCache.clearAll().catch(() => undefined)]);
  }

  let lastObservedAuth: ObservedAuthState | null = null;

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
          reason: parsedError.error.reason,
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
    async getStatus(signal?: AbortSignal): Promise<AuthStatusResponse> {
      const status = await requestJson<AuthStatusResponse>(
        API_ROUTES.authStatus,
        { signal },
      );
      if (
        lastObservedAuth !== null &&
        (lastObservedAuth.authMode !== status.authMode ||
          lastObservedAuth.initialized !== status.initialized ||
          lastObservedAuth.authenticated !== status.authenticated)
      ) {
        capabilities.invalidate();
      }
      lastObservedAuth = {
        authMode: status.authMode,
        initialized: status.initialized,
        authenticated: status.authenticated,
      };
      return status;
    },

    async setupOwner(payload: AuthSetupRequest): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        API_ROUTES.authSetup,
        { method: 'POST', body: payload },
      );
      lastObservedAuth = null;
      capabilities.invalidate();
      return result;
    },

    async login(payload: AuthLoginRequest): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        API_ROUTES.authLogin,
        { method: 'POST', body: payload },
      );
      lastObservedAuth = null;
      capabilities.invalidate();
      return result;
    },

    async logout(): Promise<AuthActionResponse> {
      try {
        const result = await requestJson<AuthActionResponse>(
          API_ROUTES.authLogout,
          { method: 'POST' },
        );
        return result;
      } finally {
        lastObservedAuth = null;
        capabilities.invalidate();
        await clearLocalSessionData();
      }
    },

    async resetPassword(
      payload: AuthResetPasswordRequest,
    ): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        API_ROUTES.authResetPassword,
        { method: 'POST', body: payload },
      );
      lastObservedAuth = null;
      capabilities.invalidate();
      await clearLocalSessionData();
      return result;
    },

    listSessions(signal?: AbortSignal): Promise<AuthSessionsResponse> {
      return requestJson<AuthSessionsResponse>(API_ROUTES.authSessions, {
        signal,
      });
    },

    async revokeSession(
      sessionId: string,
      revokeOptions?: { readonly isCurrent?: boolean },
    ): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        `${API_ROUTES.authSessions}/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      );
      lastObservedAuth = null;
      capabilities.invalidate();
      if (revokeOptions?.isCurrent === true || !result.authenticated) {
        await clearLocalSessionData();
      }
      return result;
    },

    async changePassword(
      payload: AuthChangePasswordRequest,
    ): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        API_ROUTES.authChangePassword,
        { method: 'POST', body: payload },
      );
      capabilities.invalidate();
      return result;
    },

    getCognitiveSettings(signal?: AbortSignal) {
      return requestJson<CognitiveRuntimeSettings>(
        COGNITIVE_API_ROUTES.settings,
        { signal },
      );
    },

    async updateCognitiveSettings(body: UpdateCognitiveSettingsRequest) {
      const updated = await requestJson<CognitiveRuntimeSettings>(
        COGNITIVE_API_ROUTES.settings,
        { method: 'PATCH', body },
      );
      capabilities.invalidate();
      return updated;
    },

    async setAiEnabled(aiEnabled: boolean): Promise<AiEnabledSettingResponse> {
      const body: AiEnabledSettingRequest = { aiEnabled };
      const result = await requestJson<AiEnabledSettingResponse>(
        API_ROUTES.settingsAiEnabled,
        { method: 'PATCH', body },
      );
      capabilities.invalidate();
      return result;
    },

    getPrivacyReadingSettings(
      signal?: AbortSignal,
    ): Promise<PrivacyReadingSettings> {
      return requestJson<PrivacyReadingSettings>(
        PRIVACY_SETTINGS_API_ROUTES.privacySettings,
        { signal },
      );
    },

    async updatePrivacyReadingSettings(
      body: UpdatePrivacyReadingSettingsRequest,
    ): Promise<PrivacyReadingSettings> {
      const result = await requestJson<PrivacyReadingSettings>(
        PRIVACY_SETTINGS_API_ROUTES.privacySettings,
        { method: 'PATCH', body },
      );
      capabilities.invalidate();
      return result;
    },

    getTlsStatus(signal?: AbortSignal): Promise<SystemTlsStatusResponse> {
      return requestJson<SystemTlsStatusResponse>(
        SYSTEM_TLS_API_ROUTES.tlsStatus,
        { signal },
      );
    },

    createPairToken(
      payload: CreatePairTokenRequest,
      signal?: AbortSignal,
    ): Promise<CreatePairTokenResponse> {
      return requestJson<CreatePairTokenResponse>(
        AUTH_PAIRING_API_ROUTES.pairToken,
        { method: 'POST', body: payload, signal },
      );
    },

    async consumePairToken(
      payload: ConsumePairTokenRequest,
      signal?: AbortSignal,
    ): Promise<AuthActionResponse> {
      const result = await requestJson<AuthActionResponse>(
        AUTH_PAIRING_API_ROUTES.pairConsume,
        { method: 'POST', body: payload, signal },
      );
      lastObservedAuth = null;
      capabilities.invalidate();
      return result;
    },
  };
}

export const authClient = createAuthClient();
