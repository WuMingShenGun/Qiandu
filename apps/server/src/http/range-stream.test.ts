import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  buildBookPdfRoute,
  buildBookRoute,
  createManualClock,
  type ApiErrorBody,
  type UploadBookResponse,
} from '@qiandu/shared';
import { streamPdfWithRange } from '../library/range-stream.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeUploadForm(bytes: Uint8Array, filename: string): FormData {
  const form = new FormData();
  form.append(
    'file',
    new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }),
    filename,
  );
  return form;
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

describe('authenticated HTTP Range PDF streaming (GET/HEAD /v1/books/:bookId/pdf)', () => {
  it('enforces password auth gate, serves RFC 9110 200/206/416/HEAD ranges, and returns 404 for deleted or missing books', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-range-pw-'),
      webDistDir: makeTempDir('qiandu-range-pw-web-'),
      authMode: 'password',
      ownerPassword: 'range-owner-password!',
      clock: createManualClock('2026-12-14T17:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'range-owner-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Range streaming test page one', y: 720 }] },
        { lines: [{ text: 'Range streaming test page two', y: 720 }] },
      ],
    });
    const total = pdfBytes.byteLength;

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      headers: { cookie },
      body: makeUploadForm(pdfBytes, 'range-book.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    const pdfUrl = `${url}${buildBookPdfRoute(bookId)}`;

    // 1. Unauthenticated requests fail closed with 401 UNAUTHORIZED.
    const unauthRes = await fetch(pdfUrl);
    expect(unauthRes.status).toBe(401);
    expect(((await unauthRes.json()) as ApiErrorBody).error.code).toBe(
      'UNAUTHORIZED',
    );

    const unauthRangeRes = await fetch(pdfUrl, {
      headers: { range: 'bytes=0-15' },
    });
    expect(unauthRangeRes.status).toBe(401);

    const unauthHeadRes = await fetch(pdfUrl, { method: 'HEAD' });
    expect(unauthHeadRes.status).toBe(401);

    // Direct static URL guess must NEVER serve the PDF.
    const staticGuess = await fetch(`${url}/books/${bookId}/original.pdf`);
    expect(staticGuess.headers.get('content-type')).not.toContain(
      'application/pdf',
    );

    // 2. Authenticated full 200 OK and HEAD.
    const fullRes = await fetch(pdfUrl, { headers: { cookie } });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('content-type')).toBe('application/pdf');
    expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
    expect(fullRes.headers.get('content-length')).toBe(String(total));
    const fullBytes = new Uint8Array(await fullRes.arrayBuffer());
    expect(Buffer.compare(Buffer.from(fullBytes), Buffer.from(pdfBytes))).toBe(
      0,
    );

    const headRes = await fetch(pdfUrl, {
      method: 'HEAD',
      headers: { cookie },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('application/pdf');
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-length')).toBe(String(total));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // 3. Explicit byte range: bytes=0-15 -> 206 Partial Content.
    const rangeRes = await fetch(pdfUrl, {
      headers: { cookie, range: 'bytes=0-15' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-type')).toBe('application/pdf');
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-15/${total}`);
    expect(rangeRes.headers.get('content-length')).toBe('16');
    const slice1 = new Uint8Array(await rangeRes.arrayBuffer());
    expect(
      Buffer.compare(
        Buffer.from(slice1),
        Buffer.from(pdfBytes.subarray(0, 16)),
      ),
    ).toBe(0);

    // 4. Open-ended range: bytes=10-
    const openEndRes = await fetch(pdfUrl, {
      headers: { cookie, range: 'bytes=10-' },
    });
    expect(openEndRes.status).toBe(206);
    expect(openEndRes.headers.get('content-range')).toBe(
      `bytes 10-${total - 1}/${total}`,
    );
    expect(openEndRes.headers.get('content-length')).toBe(String(total - 10));
    const slice2 = new Uint8Array(await openEndRes.arrayBuffer());
    expect(
      Buffer.compare(Buffer.from(slice2), Buffer.from(pdfBytes.subarray(10))),
    ).toBe(0);

    // 5. Suffix range: bytes=-20
    const suffixRes = await fetch(pdfUrl, {
      headers: { cookie, range: 'bytes=-20' },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get('content-range')).toBe(
      `bytes ${total - 20}-${total - 1}/${total}`,
    );
    expect(suffixRes.headers.get('content-length')).toBe('20');
    const slice3 = new Uint8Array(await suffixRes.arrayBuffer());
    expect(
      Buffer.compare(
        Buffer.from(slice3),
        Buffer.from(pdfBytes.subarray(total - 20)),
      ),
    ).toBe(0);

    // 6. Clamped end beyond EOF per RFC 9110 §14.1.2.
    const clampedRes = await fetch(pdfUrl, {
      headers: { cookie, range: `bytes=5-${total + 5000}` },
    });
    expect(clampedRes.status).toBe(206);
    expect(clampedRes.headers.get('content-range')).toBe(
      `bytes 5-${total - 1}/${total}`,
    );

    // 7. HEAD with Range returns 206 with exact Content-Range and empty body.
    const headRangeRes = await fetch(pdfUrl, {
      method: 'HEAD',
      headers: { cookie, range: 'bytes=0-15' },
    });
    expect(headRangeRes.status).toBe(206);
    expect(headRangeRes.headers.get('content-range')).toBe(
      `bytes 0-15/${total}`,
    );
    expect(headRangeRes.headers.get('content-length')).toBe('16');
    expect((await headRangeRes.arrayBuffer()).byteLength).toBe(0);

    // 8. Unsatisfiable / invalid ranges -> 416 Range Not Satisfiable.
    for (const invalidRange of [
      `bytes=${total}-${total + 10}`,
      'bytes=50-10',
      'bytes=-0',
      'items=0-10',
      'bytes=abc-def',
    ]) {
      const res416 = await fetch(pdfUrl, {
        headers: { cookie, range: invalidRange },
      });
      expect(res416.status).toBe(416);
      expect(res416.headers.get('content-range')).toBe(`bytes */${total}`);
    }

    // 9. Missing book -> 404 NOT_FOUND.
    const missingRes = await fetch(
      `${url}${buildBookPdfRoute('book_does_not_exist')}`,
      { headers: { cookie } },
    );
    expect(missingRes.status).toBe(404);

    // 10. Soft-deleted book -> 404 NOT_FOUND.
    const delRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);

    const deletedPdfRes = await fetch(pdfUrl, { headers: { cookie } });
    expect(deletedPdfRes.status).toBe(404);
  });

  it('serves PDF Range requests directly without login under AUTH_MODE=none', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-range-none-'),
      webDistDir: makeTempDir('qiandu-range-none-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T17:30:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'AUTH_MODE=none range PDF', y: 720 }] }],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'none-mode.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;

    const rangeRes = await fetch(
      `${url}${buildBookPdfRoute(uploaded.book.id)}`,
      { headers: { range: 'bytes=0-4' } },
    );
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe('%PDF-');
  });

  it('destroys the response cleanly on post-header read-stream errors without rejecting or triggering ERR_HTTP_HEADERS_SENT', async () => {
    const dir = makeTempDir('qiandu-range-stream-err-');
    const filePath = join(dir, 'sample.pdf');
    writeFileSync(filePath, '%PDF-1.4\n0123456789abcdef\n%%EOF\n');

    let handlerThrew: unknown = null;
    let shouldFailStream = true;

    const httpServer = createServer((req, res) => {
      void streamPdfWithRange({
        req,
        res,
        filePath,
        headOnly: false,
        createReadStreamImpl: shouldFailStream
          ? ((() => {
              let pushed = false;
              return new Readable({
                read() {
                  if (!pushed) {
                    pushed = true;
                    this.push(Buffer.from('%PDF-'));
                    return;
                  }
                  this.destroy(new Error('simulated disk read EIO'));
                },
              });
            }) as unknown as typeof import('node:fs').createReadStream)
          : undefined,
      }).catch((err: unknown) => {
        handlerThrew = err;
        // Simulate server.ts sendDomainError trying to write a 500 if streamPdfWithRange rejected.
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });

    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', resolveListen);
    });
    const port = (httpServer.address() as AddressInfo).port;

    try {
      // Request 1: read stream fails mid-body AFTER 200 headers were sent.
      await expect(
        fetch(`http://127.0.0.1:${port}/pdf`).then((r) => r.arrayBuffer()),
      ).rejects.toThrow();

      // streamPdfWithRange must have called res.destroy(err) instead of rejecting!
      expect(handlerThrew).toBeNull();

      // Request 2: subsequent healthy request still succeeds cleanly.
      shouldFailStream = false;
      const okRes = await fetch(`http://127.0.0.1:${port}/pdf`, {
        headers: { range: 'bytes=0-4' },
      });
      expect(okRes.status).toBe(206);
      expect(await okRes.text()).toBe('%PDF-');
    } finally {
      await new Promise<void>((resolveClose) => {
        httpServer.close(() => resolveClose());
      });
    }
  });
});
