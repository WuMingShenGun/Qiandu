import { expect, it } from 'vitest';
import { createPrepClient } from './prep-client.ts';

it('encodes target IDs, sends the explicit strategy and forwards abort signals on every operation', async () => {
  const calls: unknown[] = [];
  const { signal } = new AbortController();
  const client = createPrepClient({
    fetchImpl: async (url, init) => {
      expect(init?.signal).toBe(signal);
      calls.push([
        init?.method,
        url,
        init?.body && JSON.parse(String(init.body)),
      ]);
      return Response.json({});
    },
  });
  await client.getBookPrep('a b', signal);
  await client.startBookPrep('a b', signal);
  await client.rerunBookPrep('a b', 'keep_history', signal);
  await client.rerunChapterPrep('a b', 'c#1', 'clear_history', signal);
  await client.rerunBookPrep('a b', 'questions_only', signal);
  await client.updateBookQaLanguage('a b', 'book', signal);
  await client.updateChapterSectionKind('a b', 'c#1', 'back_matter', signal);
  await client.getBookLearningRecords('a b', signal);
  await client.cancelJob('job', signal);
  await client.retryJob('job', signal);
  expect(calls).toEqual([
    ['GET', '/v1/books/a%20b/prep', undefined],
    ['POST', '/v1/books/a%20b/prep', undefined],
    ['POST', '/v1/books/a%20b/prep/rerun', { strategy: 'keep_history' }],
    [
      'POST',
      '/v1/books/a%20b/chapters/c%231/prep/rerun',
      { strategy: 'clear_history' },
    ],
    ['POST', '/v1/books/a%20b/prep/rerun', { strategy: 'questions_only' }],
    ['PATCH', '/v1/books/a%20b/qa-language', { qaLanguage: 'book' }],
    [
      'PATCH',
      '/v1/books/a%20b/chapters/c%231/section-kind',
      { sectionKind: 'back_matter' },
    ],
    ['GET', '/v1/books/a%20b/learning-records', undefined],
    ['POST', '/v1/jobs/job/cancel', undefined],
    ['POST', '/v1/jobs/job/retry', undefined],
  ]);
});

it('consumes prep SSE updates and surfaces HTTP conflicts', async () => {
  const client = createPrepClient({
    fetchImpl: async (url) =>
      url === '/v1/jobs/job/events'
        ? new Response(
            'event: snapshot\ndata: {"job":{"status":"running","progressPercent":42}}\n\nevent: update\ndata: {"job":{"status":"succeeded","progressPercent":100}}\n\n',
          )
        : Response.json(
            { error: { code: 'SUBMISSION_CONFLICT', message: 'busy' } },
            { status: 409 },
          ),
  });
  const progress: number[] = [];
  await client.streamJobEvents('job', {
    onEvent: ({ job }) => progress.push(job.progressPercent),
  });
  expect(progress).toEqual([42, 100]);
  await expect(
    client.rerunBookPrep('book', 'keep_history'),
  ).rejects.toMatchObject({ code: 'SUBMISSION_CONFLICT', status: 409 });
});
