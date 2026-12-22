import { expect, it } from 'vitest';
import { createReflectiveClient } from './reflective-client.ts';
import { createPrepClient } from './prep-client.ts';

it('encodes reflective routes and propagates cancellation with explicit dismissal genre', async () => {
  const { signal } = new AbortController();
  const calls: unknown[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    expect(init?.signal).toBe(signal);
    calls.push([
      url,
      init?.method,
      init?.body && JSON.parse(String(init.body)),
    ]);
    return Response.json({ entryCard: null });
  };
  const client = createReflectiveClient({ fetchImpl });
  await client.inferSubGenre('a b', signal);
  await client.getEntryCard('a b', signal);
  await client.dismissEntryCard('a b', 'literature', signal);
  await createPrepClient({ fetchImpl }).startBookStructure('a b', signal);
  expect(calls).toEqual([
    ['/v1/books/a%20b/infer-sub-genre', 'POST', undefined],
    ['/v1/books/a%20b/reflective/entry-card', 'GET', undefined],
    [
      '/v1/books/a%20b/reflective/entry-card/dismiss',
      'POST',
      { subGenre: 'literature' },
    ],
    ['/v1/books/a%20b/prep/structure', 'POST', undefined],
  ]);
});
