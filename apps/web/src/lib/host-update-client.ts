import {
  API_ROUTES,
  type ApiErrorBody,
  type HostUpdateAction,
  type HostUpdateActionResponse,
  type HostUpdateResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';

async function readErrorMessage(
  response: Response,
): Promise<ApiErrorBody | null> {
  try {
    return (await response.json()) as ApiErrorBody;
  } catch {
    return null;
  }
}

export async function getHostUpdate(
  signal?: AbortSignal,
): Promise<HostUpdateResponse> {
  const response = await fetch(API_ROUTES.systemHostUpdate, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    signal,
  });

  if (!response.ok) {
    const body = await readErrorMessage(response);
    throw new ApiClientError({
      status: response.status,
      code: body?.error?.code,
      category: body?.error?.category,
      retryable: body?.error?.retryable,
      message:
        body?.error?.message ??
        `Host update status request failed with HTTP ${response.status}`,
    });
  }

  return (await response.json()) as HostUpdateResponse;
}

export async function postHostUpdateAction(
  action: HostUpdateAction,
  signal?: AbortSignal,
): Promise<HostUpdateActionResponse> {
  const response = await fetch(API_ROUTES.systemHostUpdateAction, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ action }),
    signal,
  });

  if (!response.ok) {
    const body = await readErrorMessage(response);
    throw new ApiClientError({
      status: response.status,
      code: body?.error?.code,
      category: body?.error?.category,
      retryable: body?.error?.retryable,
      message:
        body?.error?.message ??
        `Host update action request failed with HTTP ${response.status}`,
    });
  }

  return (await response.json()) as HostUpdateActionResponse;
}
