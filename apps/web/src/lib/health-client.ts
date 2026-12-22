import { API_ROUTES, type HealthResponse } from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';

export async function fetchHealth(
  signal?: AbortSignal,
): Promise<HealthResponse> {
  const response = await fetch(API_ROUTES.health, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal,
  });

  if (!response.ok) {
    throw new ApiClientError({
      status: response.status,
      message: `Health check failed with HTTP ${response.status}`,
    });
  }

  return (await response.json()) as HealthResponse;
}
