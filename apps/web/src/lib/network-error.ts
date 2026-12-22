import { ApiClientError } from './auth-client.ts';

function extractHttpStatus(error: unknown): number | null {
  if (error instanceof ApiClientError) {
    return error.status;
  }
  if (error && typeof error === 'object' && 'status' in error) {
    const candidate = (error as { readonly status: unknown }).status;
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate < 600
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Returns true ONLY for genuine network / offline connectivity failures
 * (browser offline or fetch/network TypeError). HTTP 4xx/5xx responses
 * (ApiClientError or PDF.js UnexpectedResponseException with HTTP status)
 * are NEVER treated as offline network failures.
 */
export function isGenuineNetworkError(
  error: unknown,
  isOnline: boolean = typeof navigator === 'undefined'
    ? true
    : navigator.onLine,
): boolean {
  if (extractHttpStatus(error) !== null) {
    return false;
  }
  if (!isOnline) {
    return true;
  }
  return error instanceof TypeError;
}

export function isAuthUnauthorizedError(error: unknown): boolean {
  return extractHttpStatus(error) === 401;
}

export function shouldEnterOfflineBootstrap(options: {
  readonly error: unknown;
  readonly hasCachedBooks: boolean;
  readonly isOnline?: boolean;
}): boolean {
  const isOnline =
    options.isOnline ??
    (typeof navigator === 'undefined' ? true : navigator.onLine);
  if (!isGenuineNetworkError(options.error, isOnline)) {
    return false;
  }
  return options.hasCachedBooks || !isOnline;
}
