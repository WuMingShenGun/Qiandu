import { afterEach, expect, it, vi } from 'vitest';
import { reviewClient } from './review-client.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('requests the upcoming review plan with optional query parameters and signal', async () => {
  const request = vi.fn(async (_path: string, _init?: RequestInit) =>
    Response.json({
      localDay: '2026-12-10',
      total: 0,
      counts: { tomorrow: 0, next_7_days: 0, later: 0 },
      items: [],
    }),
  );
  vi.stubGlobal('fetch', request);
  const controller = new AbortController();
  await reviewClient.upcoming();
  await reviewClient.upcoming({ tzOffset: 480 }, controller.signal);
  await reviewClient.upcoming({ tzOffset: 480, limit: 10 });
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/v1/review/upcoming',
    '/v1/review/upcoming?tzOffset=480',
    '/v1/review/upcoming?tzOffset=480&limit=10',
  ]);
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    method: 'GET',
    signal: controller.signal,
  });
});
