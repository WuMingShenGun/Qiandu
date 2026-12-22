import { describe, expect, it } from 'vitest';
import { ApiClientError } from './auth-client.ts';
import {
  isAuthUnauthorizedError,
  isGenuineNetworkError,
  shouldEnterOfflineBootstrap,
} from './network-error.ts';

describe('network-error classification and offline fallback guard', () => {
  it('never classifies HTTP ApiClientError (401/404/500) or HTTP response errors as genuine network failures', () => {
    expect(
      isGenuineNetworkError(
        new ApiClientError({ status: 401, message: 'Unauthorized' }),
        true,
      ),
    ).toBe(false);
    expect(
      isGenuineNetworkError(
        new ApiClientError({ status: 401, message: 'Unauthorized' }),
        false,
      ),
    ).toBe(false);
    expect(
      isGenuineNetworkError(
        new ApiClientError({ status: 404, message: 'Not Found' }),
        true,
      ),
    ).toBe(false);
    expect(
      isGenuineNetworkError(
        new ApiClientError({ status: 500, message: 'Internal Server Error' }),
        true,
      ),
    ).toBe(false);
    expect(
      isGenuineNetworkError(
        Object.assign(new Error('Unexpected server response (401)'), {
          name: 'UnexpectedResponseException',
          status: 401,
        }),
        true,
      ),
    ).toBe(false);
    expect(
      isGenuineNetworkError(
        Object.assign(new Error('Unexpected server response (500)'), {
          name: 'UnexpectedResponseException',
          status: 500,
        }),
        true,
      ),
    ).toBe(false);
  });

  it('recognizes genuine network TypeErrors and offline browser states', () => {
    expect(isGenuineNetworkError(new TypeError('Failed to fetch'), true)).toBe(
      true,
    );
    expect(isGenuineNetworkError(new Error('Network down'), false)).toBe(true);
    expect(isGenuineNetworkError(new Error('Unexpected JSON'), true)).toBe(
      false,
    );
  });

  it('identifies HTTP 401 errors across ApiClientError and PDF.js response errors', () => {
    expect(
      isAuthUnauthorizedError(
        new ApiClientError({ status: 401, message: 'Unauthorized' }),
      ),
    ).toBe(true);
    expect(
      isAuthUnauthorizedError(
        Object.assign(new Error('401'), {
          name: 'UnexpectedResponseException',
          status: 401,
        }),
      ),
    ).toBe(true);
    expect(
      isAuthUnauthorizedError(
        new ApiClientError({ status: 500, message: 'Server error' }),
      ),
    ).toBe(false);
    expect(isAuthUnauthorizedError(new TypeError('Failed to fetch'))).toBe(
      false,
    );
  });

  it('allows bootstrap offline fallback only on genuine network failures, never on HTTP 401/500 even when cached books exist', () => {
    expect(
      shouldEnterOfflineBootstrap({
        error: new ApiClientError({ status: 401, message: 'Unauthorized' }),
        hasCachedBooks: true,
        isOnline: true,
      }),
    ).toBe(false);
    expect(
      shouldEnterOfflineBootstrap({
        error: new ApiClientError({ status: 500, message: 'Server error' }),
        hasCachedBooks: true,
        isOnline: true,
      }),
    ).toBe(false);
    expect(
      shouldEnterOfflineBootstrap({
        error: new TypeError('Failed to fetch'),
        hasCachedBooks: true,
        isOnline: true,
      }),
    ).toBe(true);
    expect(
      shouldEnterOfflineBootstrap({
        error: new TypeError('Failed to fetch'),
        hasCachedBooks: false,
        isOnline: true,
      }),
    ).toBe(false);
    expect(
      shouldEnterOfflineBootstrap({
        error: new TypeError('Failed to fetch'),
        hasCachedBooks: false,
        isOnline: false,
      }),
    ).toBe(true);
  });
});
