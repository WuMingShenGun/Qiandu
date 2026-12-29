import {
  OCR_API_ROUTES,
  buildBookOcrRoute,
  buildLocalModelTierRoute,
  type ApiErrorBody,
  type CancelLocalModelDownloadRequest,
  type DownloadLocalModelRequest,
  type LocalModelDownloadResponse,
  type LocalModelsStatusResponse,
  type LocalPpocrTier,
  type OcrSettingsResponse,
  type TestOcrConnectionRequest,
  type TestOcrConnectionResponse,
  type TriggerBookOcrRequest,
  type TriggerBookOcrResponse,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

interface OcrClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly capabilities?: CapabilitiesClient;
}

export function createOcrClient(options?: OcrClientOptions) {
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

      let parsed: ApiErrorBody | null;
      try {
        parsed = (await response.json()) as ApiErrorBody;
      } catch {
        parsed = null;
      }

      if (parsed && parsed.error) {
        throw new ApiClientError({
          status: response.status,
          code: parsed.error.code,
          category: parsed.error.category,
          message: parsed.error.message,
          retryable: parsed.error.retryable,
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
    getSettings(signal?: AbortSignal): Promise<OcrSettingsResponse> {
      return requestJson<OcrSettingsResponse>(OCR_API_ROUTES.settings, {
        signal,
      });
    },

    async updateSettings(
      payload: UpdateOcrSettingsRequest,
    ): Promise<OcrSettingsResponse> {
      const updated = await requestJson<OcrSettingsResponse>(
        OCR_API_ROUTES.settings,
        {
          method: 'PUT',
          body: payload,
        },
      );
      capabilities.invalidate();
      return updated;
    },

    testConnection(
      payload: TestOcrConnectionRequest = {},
      signal?: AbortSignal,
    ): Promise<TestOcrConnectionResponse> {
      return requestJson<TestOcrConnectionResponse>(OCR_API_ROUTES.test, {
        method: 'POST',
        body: payload,
        signal,
      });
    },

    triggerBookOcr(
      bookId: string,
      payload: TriggerBookOcrRequest = {},
      signal?: AbortSignal,
    ): Promise<TriggerBookOcrResponse> {
      return requestJson<TriggerBookOcrResponse>(buildBookOcrRoute(bookId), {
        method: 'POST',
        body: payload,
        signal,
      });
    },

    getLocalModels(signal?: AbortSignal): Promise<LocalModelsStatusResponse> {
      return requestJson<LocalModelsStatusResponse>(
        OCR_API_ROUTES.localModels,
        { signal },
      );
    },

    downloadLocalModel(
      payload: DownloadLocalModelRequest,
      signal?: AbortSignal,
    ): Promise<LocalModelDownloadResponse> {
      return requestJson<LocalModelDownloadResponse>(
        OCR_API_ROUTES.localModelsDownload,
        { method: 'POST', body: payload, signal },
      );
    },

    cancelLocalModelDownload(
      payload: CancelLocalModelDownloadRequest = {},
      signal?: AbortSignal,
    ): Promise<LocalModelsStatusResponse> {
      return requestJson<LocalModelsStatusResponse>(
        OCR_API_ROUTES.localModelsCancel,
        { method: 'POST', body: payload, signal },
      );
    },

    async deleteLocalModel(
      tier: LocalPpocrTier,
      signal?: AbortSignal,
    ): Promise<LocalModelsStatusResponse> {
      const updated = await requestJson<LocalModelsStatusResponse>(
        buildLocalModelTierRoute(tier),
        { method: 'DELETE', signal },
      );
      capabilities.invalidate();
      return updated;
    },
  };
}

export const ocrClient = createOcrClient();
