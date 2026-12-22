import { describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  createManualClock,
  type CapabilitiesResponse,
  type CapabilityReasonCode,
} from '@qiandu/shared';
import {
  CAPABILITIES_CACHE_TTL_MS,
  createCapabilitiesClient,
} from './capabilities-client.ts';

function makeManifest(
  generatedAt: string,
  aiEnabled: boolean,
  reason: CapabilityReasonCode | null,
): CapabilitiesResponse {
  const cap = { available: reason === null, reason };
  return {
    generatedAt,
    authMode: 'password',
    aiEnabled,
    features: {
      ocr: cap,
      prep: cap,
      checkpoint: cap,
      annotateClassify: cap,
      review: cap,
      freeChat: {
        ...cap,
        sub: {
          webSearch: cap,
          noteSearch: cap,
          semanticSearch: cap,
          pageControl: cap,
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
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('frontend capabilities client 60s cache and invalidation', () => {
  it('caches GET /v1/capabilities for 60 seconds via injected ManualClock and refetches on expiry', async () => {
    expect(CAPABILITIES_CACHE_TTL_MS).toBe(60_000);

    const clock = createManualClock('2026-12-14T18:00:00.000Z');
    let fetchCount = 0;

    const client = createCapabilitiesClient({
      clock,
      fetchImpl: async (input) => {
        expect(input).toBe(API_ROUTES.capabilities);
        fetchCount += 1;
        return jsonResponse(
          makeManifest(clock.toIsoString(), true, 'provider_not_configured'),
        );
      },
    });

    const first = await client.get();
    expect(fetchCount).toBe(1);
    expect(first.generatedAt).toBe('2026-12-14T18:00:00.000Z');
    expect(client.peek()).toEqual(first);

    // At 59.999 seconds, cache is still fresh -> zero extra fetches.
    clock.advanceBy(59_999);
    const cached = await client.get();
    expect(fetchCount).toBe(1);
    expect(cached).toEqual(first);

    // At exactly 60.000 seconds, cache expires -> triggers fresh fetch.
    clock.advanceBy(1);
    const refreshed = await client.get();
    expect(fetchCount).toBe(2);
    expect(refreshed.generatedAt).toBe('2026-12-14T18:01:00.000Z');
  });

  it('invalidates cache immediately and prevents stale in-flight responses from repopulating cache', async () => {
    const clock = createManualClock('2026-12-14T18:10:00.000Z');
    let fetchCount = 0;
    let resolveFirstFetch: ((res: Response) => void) | null = null;

    const client = createCapabilitiesClient({
      clock,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return jsonResponse(makeManifest(clock.toIsoString(), false, 'ai_off'));
      },
    });

    // Two concurrent calls share one in-flight request.
    const pendingA = client.get();
    const pendingB = client.get();
    expect(fetchCount).toBe(1);

    // Mutating auth or AI toggle invalidates while request #1 is still in flight.
    client.invalidate();
    expect(client.peek()).toBeNull();

    resolveFirstFetch!(
      jsonResponse(
        makeManifest(
          '2026-12-14T18:10:00.000Z',
          true,
          'provider_not_configured',
        ),
      ),
    );
    await Promise.all([pendingA, pendingB]);

    // Stale in-flight result must NOT have populated the cache.
    expect(client.peek()).toBeNull();

    // Next get() immediately fetches fresh state without waiting 60s.
    clock.advanceBy(1000);
    const afterMutation = await client.get();
    expect(fetchCount).toBe(2);
    expect(afterMutation.aiEnabled).toBe(false);
    expect(afterMutation.features.prep.reason).toBe('ai_off');

    // Immediate manual invalidate() forces re-fetch within TTL.
    client.invalidate();
    clock.advanceBy(1000);
    await client.get();
    expect(fetchCount).toBe(3);
  });

  it('decouples shared in-flight request from one caller aborting and prevents stale fetches from overwriting a forced refresh', async () => {
    const clock = createManualClock('2026-12-14T18:20:00.000Z');
    const pendingResolvers: Array<(res: Response) => void> = [];

    const client = createCapabilitiesClient({
      clock,
      fetchImpl: async (_input, init) => {
        // Shared underlying fetch must NOT be tied to a single caller's AbortSignal.
        expect(init?.signal).toBeUndefined();
        return await new Promise<Response>((resolve) => {
          pendingResolvers.push(resolve);
        });
      },
    });

    const controllerA = new AbortController();
    const callerA = client.get({ signal: controllerA.signal });
    const callerB = client.get();
    expect(pendingResolvers).toHaveLength(1);

    // Aborting callerA rejects ONLY callerA; shared request finishes for callerB.
    controllerA.abort();
    await expect(callerA).rejects.toThrow();

    pendingResolvers[0]!(
      jsonResponse(
        makeManifest(
          '2026-12-14T18:20:00.000Z',
          true,
          'provider_not_configured',
        ),
      ),
    );
    const resultB = await callerB;
    expect(resultB.aiEnabled).toBe(true);
    expect(client.peek()?.generatedAt).toBe('2026-12-14T18:20:00.000Z');

    // Now test force: true bumping generation so slow earlier request cannot overwrite newer forced result.
    client.invalidate();
    const slowOriginal = client.get();
    expect(pendingResolvers).toHaveLength(2);

    clock.advanceBy(1000);
    const forcedRefresh = client.get({ force: true });
    expect(pendingResolvers).toHaveLength(3);

    // Forced refresh resolves FIRST with newer state (aiEnabled=false).
    pendingResolvers[2]!(
      jsonResponse(makeManifest('2026-12-14T18:20:01.000Z', false, 'ai_off')),
    );
    const forcedData = await forcedRefresh;
    expect(forcedData.aiEnabled).toBe(false);
    expect(client.peek()?.aiEnabled).toBe(false);

    // Earlier slow request resolves AFTER forced refresh; it must NOT overwrite the newer cache!
    pendingResolvers[1]!(
      jsonResponse(
        makeManifest(
          '2026-12-14T18:20:00.000Z',
          true,
          'provider_not_configured',
        ),
      ),
    );
    await slowOriginal;
    expect(client.peek()?.aiEnabled).toBe(false);
    expect(client.peek()?.generatedAt).toBe('2026-12-14T18:20:01.000Z');
  });

  it('routes getCapabilities({ bookId }) to the per-book capabilities endpoint', async () => {
    const requestedUrls: string[] = [];
    const client = createCapabilitiesClient({
      fetchImpl: async (input) => {
        requestedUrls.push(input);
        return jsonResponse(
          makeManifest('2026-12-14T18:30:00.000Z', true, 'book_not_authorized'),
        );
      },
    });

    const caps = await client.getCapabilities({ bookId: 'book_private' });
    expect(requestedUrls).toEqual(['/v1/capabilities?bookId=book_private']);
    expect(caps.features.prep.reason).toBe('book_not_authorized');
  });
});
