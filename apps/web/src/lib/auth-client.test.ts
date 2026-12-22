import { describe, expect, it } from 'vitest';
import { API_ROUTES, createManualClock } from '@qiandu/shared';
import { ApiClientError, createAuthClient } from './auth-client.ts';
import { createCapabilitiesClient } from './capabilities-client.ts';
import {
  createInMemoryIdbFactory,
  createOfflineCache,
} from './offline-cache.ts';
import {
  createReadingPositionStore,
  type PositionStorageLike,
} from './reading-position.ts';

function createMemoryStorage(): PositionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('frontend auth and settings client', () => {
  it('invalidates the capabilities cache immediately on auth and AI toggle mutations and surfaces structured API errors', async () => {
    const clock = createManualClock('2026-12-14T19:00:00.000Z');
    let capsFetchCount = 0;

    const capabilities = createCapabilitiesClient({
      clock,
      fetchImpl: async () => {
        capsFetchCount += 1;
        return jsonResponse({
          generatedAt: clock.toIsoString(),
          authMode: 'password',
          aiEnabled: capsFetchCount % 2 === 1,
          features: {
            ocr: { available: false, reason: 'provider_not_configured' },
            prep: { available: false, reason: 'provider_not_configured' },
            checkpoint: { available: false, reason: 'provider_not_configured' },
            annotateClassify: {
              available: false,
              reason: 'provider_not_configured',
            },
            review: { available: false, reason: 'provider_not_configured' },
            freeChat: {
              available: false,
              reason: 'provider_not_configured',
              sub: {
                webSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                noteSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                semanticSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                pageControl: {
                  available: false,
                  reason: 'provider_not_configured',
                },
              },
            },
          },
          models: [],
          limits: {
            dailyNew: 20,
            dailyTotal: 100,
            perBookRatio: 0.5,
            prepMaxParallel: 2,
          },
        });
      },
    });

    const recordedCalls: Array<{ url: string; method: string }> = [];
    const authClient = createAuthClient({
      capabilities,
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        recordedCalls.push({ url, method });

        if (
          url === API_ROUTES.authLogin &&
          init?.body === JSON.stringify({ password: 'locked' })
        ) {
          return jsonResponse(
            {
              error: {
                code: 'RATE_LIMITED',
                category: 'auth',
                message: 'Too many failed login attempts.',
                retryable: true,
                retryAfterSeconds: 900,
                lockedUntil: '2026-12-14T19:15:00.000Z',
              },
            },
            429,
          );
        }

        if (url === API_ROUTES.settingsAiEnabled) {
          return jsonResponse({
            aiEnabled: false,
            updatedAt: clock.toIsoString(),
          });
        }

        return jsonResponse({
          ok: true,
          authenticated: true,
          username: 'owner',
        });
      },
    });

    // Warm the 60s capabilities cache.
    await capabilities.get();
    expect(capsFetchCount).toBe(1);

    // Login invalidates cache immediately without advancing clock.
    await authClient.login({ password: 'valid-password!' });
    expect(capabilities.peek()).toBeNull();
    await capabilities.get();
    expect(capsFetchCount).toBe(2);

    // AI toggle invalidates cache immediately.
    await authClient.setAiEnabled(false);
    expect(capabilities.peek()).toBeNull();
    await capabilities.get();
    expect(capsFetchCount).toBe(3);

    // Logout invalidates cache immediately.
    await authClient.logout();
    expect(capabilities.peek()).toBeNull();

    // Structured lockout error preserves retryAfterSeconds and lockedUntil.
    let caught: unknown;
    try {
      await authClient.login({ password: 'locked' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiClientError);
    if (caught instanceof ApiClientError) {
      expect(caught.status).toBe(429);
      expect(caught.code).toBe('RATE_LIMITED');
      expect(caught.retryAfterSeconds).toBe(900);
      expect(caught.lockedUntil).toBe('2026-12-14T19:15:00.000Z');
    }

    expect(recordedCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${API_ROUTES.authLogin}`,
      `PATCH ${API_ROUTES.settingsAiEnabled}`,
      `POST ${API_ROUTES.authLogout}`,
      `POST ${API_ROUTES.authLogin}`,
    ]);
  });

  it('invalidates capabilities cache on HTTP 401 and when getStatus observes an auth state transition', async () => {
    const clock = createManualClock('2026-12-14T19:30:00.000Z');
    let capsFetchCount = 0;

    const capabilities = createCapabilitiesClient({
      clock,
      fetchImpl: async () => {
        capsFetchCount += 1;
        return jsonResponse({
          generatedAt: clock.toIsoString(),
          authMode: 'password',
          aiEnabled: true,
          features: {
            ocr: { available: false, reason: 'provider_not_configured' },
            prep: { available: false, reason: 'provider_not_configured' },
            checkpoint: { available: false, reason: 'provider_not_configured' },
            annotateClassify: {
              available: false,
              reason: 'provider_not_configured',
            },
            review: { available: false, reason: 'provider_not_configured' },
            freeChat: {
              available: false,
              reason: 'provider_not_configured',
              sub: {
                webSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                noteSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                semanticSearch: {
                  available: false,
                  reason: 'provider_not_configured',
                },
                pageControl: {
                  available: false,
                  reason: 'provider_not_configured',
                },
              },
            },
          },
          models: [],
          limits: {
            dailyNew: 15,
            dailyTotal: 30,
            perBookRatio: 0.75,
            prepMaxParallel: 3,
          },
        });
      },
    });

    let authenticatedOnServer = false;
    const authClient = createAuthClient({
      capabilities,
      fetchImpl: async (url) => {
        if (url === API_ROUTES.authStatus) {
          return jsonResponse({
            authMode: 'password',
            initialized: true,
            authenticated: authenticatedOnServer,
          });
        }
        if (url === API_ROUTES.authSessions) {
          return jsonResponse(
            {
              error: {
                code: 'UNAUTHORIZED',
                category: 'auth',
                message: 'Authentication required.',
                retryable: false,
              },
            },
            401,
          );
        }
        return jsonResponse({ ok: true, authenticated: authenticatedOnServer });
      },
    });

    // Establish initial auth status (authenticated: false) and warm capabilities cache.
    await authClient.getStatus();
    await capabilities.get();
    expect(capsFetchCount).toBe(1);
    expect(capabilities.peek()).not.toBeNull();

    // Same auth status does NOT invalidate cache.
    await authClient.getStatus();
    expect(capabilities.peek()).not.toBeNull();

    // Auth status flips (e.g. another tab logged in) -> immediately invalidates cache!
    authenticatedOnServer = true;
    await authClient.getStatus();
    expect(capabilities.peek()).toBeNull();

    // Re-warm cache, then receive HTTP 401 on protected endpoint -> invalidates cache!
    await capabilities.get();
    expect(capsFetchCount).toBe(2);
    expect(capabilities.peek()).not.toBeNull();

    await expect(authClient.listSessions()).rejects.toMatchObject({
      status: 401,
      code: 'UNAUTHORIZED',
    });
    expect(capabilities.peek()).toBeNull();
  });

  it('destroys IndexedDB offline cache and reading positions immediately on logout', async () => {
    const idb = createInMemoryIdbFactory();
    const offlineCache = createOfflineCache(idb);
    const readingPositions = createReadingPositionStore({
      storage: createMemoryStorage(),
    });

    await offlineCache.cacheBook({
      id: 'book_secret',
      title: 'Private Study',
      readingMode: 'cognitive',
      pageCount: 100,
      allowOutboundContent: false,
      updatedAt: '2026-12-13T21:00:00.000Z',
    });
    await offlineCache.cacheVisitedPage({
      bookId: 'book_secret',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      canonicalText: 'Sensitive cached text.',
      paragraphs: [],
    });
    readingPositions.save('book_secret', {
      physicalPage: 12,
      scrollRatio: 0.4,
      zoom: 120,
    });

    expect((await offlineCache.listBooks()).length).toBe(1);
    expect(readingPositions.get('book_secret')?.physicalPage).toBe(12);

    const authClient = createAuthClient({
      offlineCache,
      readingPositions,
      fetchImpl: async () => jsonResponse({ ok: true, authenticated: false }),
    });

    await authClient.logout();

    expect(await offlineCache.listBooks()).toEqual([]);
    expect(await offlineCache.getPage('book_secret', 1, 'native')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(readingPositions.listAll()).toEqual([]);
  });

  it('destroys offline cache and reading positions when revoking the current session or resetting password, while preserving them when revoking another session', async () => {
    const idb = createInMemoryIdbFactory();
    const offlineCache = createOfflineCache(idb);
    const readingPositions = createReadingPositionStore({
      storage: createMemoryStorage(),
    });

    const seedLocalState = async () => {
      await offlineCache.cacheBook({
        id: 'book_private',
        title: 'Confidential Notes',
        readingMode: 'reflective',
        pageCount: 88,
        allowOutboundContent: false,
        updatedAt: '2026-12-13T21:30:00.000Z',
      });
      await offlineCache.cacheVisitedPage({
        bookId: 'book_private',
        physicalPage: 3,
        printedPage: '3',
        layerType: 'native',
        canonicalText: 'Private cached paragraph.',
        paragraphs: [],
      });
      readingPositions.save('book_private', {
        physicalPage: 3,
        scrollRatio: 0.5,
        zoom: 110,
      });
    };

    const authClient = createAuthClient({
      offlineCache,
      readingPositions,
      fetchImpl: async (url) => {
        if (url === `${API_ROUTES.authSessions}/sess_other`) {
          return jsonResponse({
            ok: true,
            authenticated: true,
            revokedSessionCount: 1,
          });
        }
        if (url === `${API_ROUTES.authSessions}/sess_current`) {
          return jsonResponse({
            ok: true,
            authenticated: false,
            revokedSessionCount: 1,
          });
        }
        return jsonResponse({ ok: true, authenticated: false });
      },
    });

    // 1. Revoking ANOTHER session keeps local cache and reading positions intact.
    await seedLocalState();
    await authClient.revokeSession('sess_other', { isCurrent: false });
    expect((await offlineCache.listBooks()).map((b) => b.id)).toEqual([
      'book_private',
    ]);
    expect(readingPositions.get('book_private')?.physicalPage).toBe(3);

    // 2. Revoking the CURRENT session destroys offline cache and reading positions!
    await authClient.revokeSession('sess_current', { isCurrent: true });
    expect(await offlineCache.listBooks()).toEqual([]);
    expect(await offlineCache.getPage('book_private', 3, 'native')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(readingPositions.listAll()).toEqual([]);

    // 3. Even if caller omits isCurrent, server authenticated:false triggers full local wipe.
    await seedLocalState();
    await authClient.revokeSession('sess_current');
    expect(await offlineCache.listBooks()).toEqual([]);
    expect(readingPositions.listAll()).toEqual([]);

    // 4. resetPassword() also destroys offline cache and reading positions.
    await seedLocalState();
    await authClient.resetPassword({
      token: 'tok_123',
      newPassword: 'new-strong-password',
    });
    expect(await offlineCache.listBooks()).toEqual([]);
    expect(readingPositions.listAll()).toEqual([]);
  });
});
