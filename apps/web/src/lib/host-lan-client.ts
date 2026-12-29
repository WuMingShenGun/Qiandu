import {
  API_ROUTES,
  type ApiErrorBody,
  type HostLanActionRequest,
  type HostLanActionResponse,
  type HostLanResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';

async function readErrorBody(response: Response): Promise<ApiErrorBody | null> {
  try {
    return (await response.json()) as ApiErrorBody;
  } catch {
    return null;
  }
}

export async function getHostLan(
  signal?: AbortSignal,
): Promise<HostLanResponse> {
  const response = await fetch(API_ROUTES.systemHostLan, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    signal,
  });

  if (!response.ok) {
    const body = await readErrorBody(response);
    throw new ApiClientError({
      status: response.status,
      code: body?.error?.code,
      category: body?.error?.category,
      retryable: body?.error?.retryable,
      message:
        body?.error?.message ??
        `Host LAN status request failed with HTTP ${response.status}`,
    });
  }

  return (await response.json()) as HostLanResponse;
}

export async function postHostLanAction(
  request: HostLanActionRequest,
  signal?: AbortSignal,
): Promise<HostLanActionResponse> {
  const response = await fetch(API_ROUTES.systemHostLanAction, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(request),
    signal,
  });

  if (!response.ok) {
    const body = await readErrorBody(response);
    throw new ApiClientError({
      status: response.status,
      code: body?.error?.code,
      category: body?.error?.category,
      retryable: body?.error?.retryable,
      message:
        body?.error?.message ??
        `Host LAN action request failed with HTTP ${response.status}`,
    });
  }

  return (await response.json()) as HostLanActionResponse;
}
