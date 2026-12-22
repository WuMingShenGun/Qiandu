import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock, type ParseJobSsePayload } from '@qiandu/shared';
import { createAuthClient } from '../../web/src/lib/auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';
import { createLibraryClient } from '../../web/src/lib/library-client.ts';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import { buildValidPdfFixture } from './pdf-fixture.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSameOriginFetch(baseUrl: string): FetchLike {
  let cookiePair: string | null = null;

  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookiePair !== null) {
      headers.set('cookie', cookiePair);
    }

    const response = await fetch(`${baseUrl}${input}`, {
      ...init,
      headers,
    });

    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      if (setCookie.includes('Max-Age=0')) {
        cookiePair = null;
      } else {
        const match = /qiandu_session=([^;]+)/.exec(setCookie);
        if (match && match[1]) {
          cookiePair = `qiandu_session=${match[1]}`;
        }
      }
    }

    return response;
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('real-HTTP frontend library client D28 flow integration', () => {
  it('uploads PDF, streams SSE progress to readable, updates D28 metadata, deduplicates re-upload, and checks per-book capabilities', async () => {
    const clock = createManualClock('2026-12-14T21:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-int-lib-data-'),
      webDistDir: makeTempDir('qiandu-int-lib-web-'),
      authMode: 'password',
      ownerPassword: 'library-client-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const fetchImpl = createSameOriginFetch(url);
    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const auth = createAuthClient({ capabilities, fetchImpl });
    const library = createLibraryClient({ capabilities, fetchImpl });

    await auth.login({ password: 'library-client-password!' });

    const pdfBytes = buildValidPdfFixture({
      outlines: [{ title: 'Part I Reflections', pageNumber: 1 }],
      pages: [
        { lines: [{ text: 'Reflective philosophy text.', y: 720 }] },
        { lines: [{ text: 'Second reflective page.', y: 720 }] },
      ],
    });

    // Step 1-3: Upload PDF with reflective mode + explicit outbound authorization opt-out.
    const uploaded = await library.uploadPdf({
      file: new Blob([Uint8Array.from(pdfBytes)], { type: 'application/pdf' }),
      filename: 'meditations.pdf',
      title: '沉思录',
      readingMode: 'reflective',
      allowOutboundContent: false,
    });
    expect(uploaded.deduplicated).toBe(false);
    expect(uploaded.job).not.toBeNull();

    // Step 4: Follow SSE stream until completion.
    const events: ParseJobSsePayload[] = [];
    const finalJob = await library.streamJobEvents(uploaded.job!.id, {
      onEvent: (payload) => events.push(payload),
    });
    expect(events[0]?.type).toBe('snapshot');
    expect(finalJob?.status).toBe('succeeded');

    // Verify per-book capabilities immediately reflect book_not_authorized.
    const bookCaps = await capabilities.getForBook(uploaded.book.id);
    expect(bookCaps.features.prep).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });

    // Step 5-6: Confirm reflective sub-genre and reading goal via PATCH.
    const patched = await library.updateBookMetadata(uploaded.book.id, {
      subGenre: 'philosophy',
      readingGoal: '慢慢咀嚼每一段内心独白',
    });
    expect(patched.subGenre).toBe('philosophy');
    expect(patched.readingGoal).toBe('慢慢咀嚼每一段内心独白');

    // Duplicate upload returns deduplicated=true and jumps to existing book.
    const duplicate = await library.uploadPdf({
      file: new Blob([Uint8Array.from(pdfBytes)], { type: 'application/pdf' }),
      filename: 'meditations-copy.pdf',
      readingMode: 'reflective',
      allowOutboundContent: true,
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.message).toBe('这本书已在书库');
    expect(duplicate.book.id).toBe(uploaded.book.id);
  });
});
