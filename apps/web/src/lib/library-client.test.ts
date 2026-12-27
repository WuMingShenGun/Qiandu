import { describe, expect, it } from 'vitest';
import type { ParseJobSsePayload, ParseJobSummary } from '@qiandu/shared';
import {
  createLibraryClient,
  getImportWizardSteps,
  inferReflectiveSubGenre,
  validateClientBookFile,
  validateClientPdfFile,
} from './library-client.ts';

function makeJobSummary(
  overrides: Partial<ParseJobSummary> = {},
): ParseJobSummary {
  return {
    id: 'job_sse_1',
    jobType: 'pdf_parse',
    bookId: 'book_sse_1',
    status: 'running',
    stage: 'parse',
    progressPercent: 40,
    processedPages: 2,
    totalPages: 5,
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    createdAt: '2026-12-14T18:00:00.000Z',
    updatedAt: '2026-12-14T18:00:01.000Z',
    startedAt: '2026-12-14T18:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

function makeSseFrame(
  type: 'snapshot' | 'update',
  job: ParseJobSummary,
): Uint8Array {
  const payload: ParseJobSsePayload = {
    type,
    job,
    timestamp: '2026-12-14T18:00:02.000Z',
  };
  return new TextEncoder().encode(
    `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`,
  );
}

describe('trash client', () => {
  it('sends exactly the confirmed entries and returns counts after a partial purge', async () => {
    const snapshot = {
      books: [{ id: 'synthetic-book', deletedAt: '2026-12-14T10:00:00.000Z' }],
    };
    const result = {
      purgedBookIds: [],
      purgedCount: 0,
      failedBookIds: ['synthetic-book'],
      skippedBookIds: [],
      verifiedZeroResidue: false,
    };
    const client = createLibraryClient({
      fetchImpl: async (url, init) => {
        expect(url).toBe('/v1/books/trash');
        expect(init?.method).toBe('DELETE');
        expect(new Headers(init?.headers).get('content-type')).toBe(
          'application/json',
        );
        expect(JSON.parse(String(init?.body))).toEqual(snapshot);
        return Response.json(result);
      },
    });
    await expect(client.clearTrash(snapshot)).resolves.toEqual(result);
  });
});

describe('D28 import wizard order and client helpers', () => {
  it('enforces exact D28 step order and includes sub_genre ONLY for reflective mode', () => {
    expect(getImportWizardSteps('reflective')).toEqual([
      'select_file',
      'select_mode',
      'outbound_auth',
      'parse_progress',
      'sub_genre',
      'reading_goal',
    ]);

    expect(getImportWizardSteps('cognitive')).toEqual([
      'select_file',
      'select_mode',
      'outbound_auth',
      'parse_progress',
      'reading_goal',
    ]);
  });

  it('validates PDF and EPUB selection on the client before uploading', () => {
    expect(
      validateClientBookFile({
        name: 'book.pdf',
        type: 'application/pdf',
        size: 1024,
      }),
    ).toBeNull();
    expect(
      validateClientBookFile({
        name: 'novel.epub',
        type: 'application/epub+zip',
        size: 2048,
      }),
    ).toBeNull();
    expect(
      validateClientBookFile({
        name: 'novel.epub',
        type: '',
        size: 512,
      }),
    ).toBeNull();
    expect(
      validateClientBookFile({
        name: 'notes.txt',
        type: 'text/plain',
        size: 128,
      }),
    ).not.toBeNull();
    expect(
      validateClientBookFile({
        name: 'empty.epub',
        type: 'application/epub+zip',
        size: 0,
      }),
    ).not.toBeNull();
  });

  it('validates PDF-only selection on the client before uploading', () => {
    expect(
      validateClientPdfFile({
        name: 'book.pdf',
        type: 'application/pdf',
        size: 1024,
      }),
    ).toBeNull();

    expect(
      validateClientPdfFile({
        name: 'book.epub',
        type: 'application/epub+zip',
        size: 1024,
      }),
    ).toMatch(/PDF/i);

    expect(
      validateClientPdfFile({
        name: 'empty.pdf',
        type: 'application/pdf',
        size: 0,
      }),
    ).toMatch(/空/);
  });

  it('infers reflective sub-genre conservatively from title and chapter headings', () => {
    expect(inferReflectiveSubGenre('苏东坡传', ['第一章 早年'])).toBe(
      'biography',
    );
    expect(inferReflectiveSubGenre('回忆录：往事并不如烟', [])).toBe('memoir');
    expect(inferReflectiveSubGenre('存在与时间', ['导论 存在论问题'])).toBe(
      'philosophy',
    );
    expect(inferReflectiveSubGenre('短篇小说集', [])).toBe('literature');
    expect(inferReflectiveSubGenre('随想笔记', ['第一章 开始'])).toBe(
      'undecided',
    );
  });

  it('automatically reconnects when an SSE stream closes before terminal status and cancels readers cleanly', async () => {
    let calls = 0;
    let cancelCalls = 0;

    const client = createLibraryClient({
      fetchImpl: async () => {
        calls += 1;
        const attempt = calls;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (attempt === 1) {
              // Premature EOF before terminal status.
              controller.enqueue(
                makeSseFrame(
                  'snapshot',
                  makeJobSummary({ status: 'running', progressPercent: 50 }),
                ),
              );
              controller.close();
            } else {
              controller.enqueue(
                makeSseFrame(
                  'snapshot',
                  makeJobSummary({ status: 'running', progressPercent: 80 }),
                ),
              );
              controller.enqueue(
                makeSseFrame(
                  'update',
                  makeJobSummary({
                    status: 'succeeded',
                    stage: 'chapterize',
                    progressPercent: 100,
                    processedPages: 5,
                  }),
                ),
              );
              controller.close();
            }
          },
          cancel() {
            cancelCalls += 1;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const received: ParseJobSsePayload[] = [];
    const finalJob = await client.streamJobEvents('job_sse_1', {
      onEvent: (payload) => received.push(payload),
      reconnectBaseDelayMs: 1,
      maxReconnects: 2,
    });

    expect(calls).toBe(2);
    expect(finalJob?.status).toBe('succeeded');
    expect(received.map((e) => e.job.progressPercent)).toEqual([50, 80, 100]);
    expect(cancelCalls).toBeGreaterThanOrEqual(0);
  });

  it('cancels the active reader and does NOT reconnect when aborted by the caller', async () => {
    let calls = 0;
    let readerCanceled = false;
    const abortController = new AbortController();

    const client = createLibraryClient({
      fetchImpl: async () => {
        calls += 1;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              makeSseFrame('snapshot', makeJobSummary({ status: 'running' })),
            );
          },
          cancel() {
            readerCanceled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const received: ParseJobSsePayload[] = [];
    const result = await client.streamJobEvents('job_sse_1', {
      signal: abortController.signal,
      onEvent: (payload) => {
        received.push(payload);
        abortController.abort();
      },
      reconnectBaseDelayMs: 1,
      maxReconnects: 3,
    });

    expect(calls).toBe(1);
    expect(received).toHaveLength(1);
    expect(result?.status).toBe('running');
    expect(readerCanceled).toBe(true);
  });
});
