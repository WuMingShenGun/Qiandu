import {
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterEach, vi, describe, expect, it } from 'vitest';
import {
  type RegionCropResponse,
  type CreateNotesResponse,
  type NotesListResponse,
  type DeleteNoteResponse,
  type ApiErrorBody,
  API_ROUTES,
  createManualClock,
  croppedViewportPointToOriginalNormalized,
  originalNormalizedRectToCroppedStagePx,
  ZERO_PAGE_MARGINS,
} from '@qiandu/shared';
import { createQianduServer } from '../http/server.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { readPngDimensions } from '../ocr/pdf-rasterizer.ts';

import { validateCreateNotePayload } from './note-service.ts';
import { validateRegionCropInput } from './region-crop-service.ts';

describe('region note anchors', () => {
  it('validates page and region bounds for crop requests', () => {
    expect(
      validateRegionCropInput(
        { physicalPage: 4, regionBox: { x: 0.25, y: 0.1, w: 0.5, h: 0.4 } },
        4,
      ),
    ).toMatchObject({ physicalPage: 4 });
    for (const payload of [
      { physicalPage: 0, regionBox: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { physicalPage: 5, regionBox: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { physicalPage: 1, regionBox: { x: -0.1, y: 0, w: 0.1, h: 0.1 } },
      { physicalPage: 1, regionBox: { x: 0.95, y: 0, w: 0.1, h: 0.1 } },
    ])
      expect(() => validateRegionCropInput(payload, 4)).toThrow();
  });

  it('accepts a valid uncropped-page region and keeps optional crop metadata', () => {
    const note = validateCreateNotePayload('book', {
      type: 'margin',
      body: '说明',
      anchor: {
        kind: 'region',
        physicalPage: 3,
        regionBox: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
      },
      cropImagePath: 'derived/crops/book/crop.png',
      clientRequestId: 'request-1',
    });
    expect(note.anchor).toMatchObject({
      kind: 'region',
      physicalPage: 3,
      regionBox: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    });
    expect(note.cropImagePath).toBe('derived/crops/book/crop.png');
  });

  it.each([
    { x: -0.1, y: 0.1, w: 0.5, h: 0.4 },
    { x: 0.2, y: 0.1, w: 0.005, h: 0.4 },
    { x: 0.9, y: 0.1, w: 0.2, h: 0.4 },
  ])('rejects an out-of-bounds region box %#', (regionBox) => {
    expect(() =>
      validateCreateNotePayload('book', {
        type: 'margin',
        anchor: { kind: 'region', physicalPage: 3, regionBox },
      }),
    ).toThrow(/regionBox/);
  });
});

const regionBox = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
const anchor = { kind: 'region', physicalPage: 1, regionBox };
const cropUrl = '/v1/books/book/pages/1/region-crop';
const queryUrl = '/v1/books/book/region-visual-query';
const notesUrl = '/v1/books/book/notes';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
async function setup(real = false) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-region-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const password = randomUUID();
  const clock = createManualClock('2026-12-20T12:00:00.000Z');
  const rasterize = vi.fn(async () => ({
    pngBytes: png,
    width: 1,
    height: 1,
    dpi: 200,
  }));
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: root,
    webDistDir: root,
    authMode: 'password',
    ownerPassword: password,
    clock,
    regionRasterizer: real ? undefined : rasterize,
    noteAiDebounceMs: 60000,
  });
  const { url } = await server.start();
  cleanup.push(() => server.stop());
  const login = await fetch(url + API_ROUTES.authLogin, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const request = (
    path: string,
    body?: unknown,
    method = body ? 'POST' : 'GET',
  ) =>
    fetch(url + path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const db = server.getDatabase()!.db;
  const pageText = '图示原页'.padEnd(4000, 'A') + 'excluded_tail';
  db.exec(`INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,
  reading_mode,sub_genre,page_count,import_status,created_at,updated_at,allow_outbound_content)
  VALUES('book','hash','示例书','test.pdf',100,'books/book/test.pdf','reflective','philosophy',1,'readable','now','now',1)`);
  db.prepare(
    `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at,width,height)
 VALUES('book',1,'native','i',?,'[]',1,?,'now',144,216)`,
  ).run(pageText, pageText.length);
  mkdirSync(join(root, 'books/book'), { recursive: true });
  writeFileSync(
    join(root, 'books/book/test.pdf'),
    buildValidPdfFixture({
      pages: [{ width: 144, height: 216, lines: [{ text: 'Region', y: 100 }] }],
    }),
  );
  return { request, root, server, url, rasterize, clock };
}

it('round trips the same selection through odd page cropping and the full viewport', () => {
  for (const margins of [
    ZERO_PAGE_MARGINS,
    { left: 0.12, top: 0.08, right: 0.1, bottom: 0.09 },
  ]) {
    const size = {
      width: 1000 * (1 - margins.left - margins.right),
      height: 2000 * (1 - margins.top - margins.bottom),
    };
    const point = (x: number, y: number) =>
      croppedViewportPointToOriginalNormalized(
        { x: x - margins.left * 1000, y: y - margins.top * 2000 },
        size,
        margins,
      );
    const a = point(250, 500),
      b = point(750, 1500);
    const box = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
    for (const key of ['x', 'y', 'w', 'h'] as const)
      expect(Math.abs(box[key] - regionBox[key])).toBeLessThan(1e-6);
    const screen = originalNormalizedRectToCroppedStagePx(box, size, margins);
    expect(screen.left).toBeCloseTo(250 - margins.left * 1000, 7);
    expect(screen.top).toBeCloseTo(500 - margins.top * 2000, 7);
    expect(screen.width).toBeCloseTo(500, 7);
    expect(screen.height).toBeCloseTo(1000, 7);
  }
});

it('crops at 200 DPI, reuses quantized crops, and only serves authenticated PNG files', async () => {
  const { request, url, root, rasterize } = await setup();
  const res = await request(cropUrl, { regionBox });
  expect(res.status).toBe(200);
  const crop = (await res.json()) as RegionCropResponse;
  expect(crop.cropImagePath).toBe('derived/crops/book/' + crop.cropId + '.png');
  expect(crop.cropImageUrl).toBe(
    '/v1/books/book/crops/' + crop.cropId + '.png',
  );
  expect(existsSync(join(root, crop.cropImagePath))).toBe(true);
  expect(
    await (
      await request(cropUrl, { regionBox: { ...regionBox, x: 0.25001 } })
    ).json(),
  ).toEqual(crop);
  expect(rasterize).toHaveBeenCalledTimes(1);
  expect(rasterize).toHaveBeenCalledWith(
    expect.objectContaining({
      dpi: 200,
      pageNumber: 1,
      crop: { x: 100, y: 150, width: 200, height: 300 },
    }),
  );
  const file = await request(crop.cropImageUrl);
  expect(file.status).toBe(200);
  expect(file.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
  expect((await fetch(url + crop.cropImageUrl)).status).toBe(401);
  for (const name of [
    '..%2Fsecrets%2Fmaster.key',
    '..%2Fother.png',
    'foo.jpg',
    'bad%5Cname.png',
  ])
    expect([400, 404]).toContain(
      (await request('/v1/books/book/crops/' + name)).status,
    );
  expect(
    (await request(cropUrl, { regionBox: { ...regionBox, w: 0 } })).status,
  ).toBe(400);
  expect(
    (await request(cropUrl.replace('/1/', '/2/'), { regionBox })).status,
  ).toBe(400);
});

it.runIf(existsSync('/usr/bin/pdftoppm'))(
  'renders an actual 200 DPI Poppler crop',
  async () => {
    const { request } = await setup(true);
    const res = await request(cropUrl, { regionBox });
    expect(res.status).toBe(200);
    const crop = (await res.json()) as RegionCropResponse;
    expect(crop).toMatchObject({ widthPx: 200, heightPx: 300 });
    const image = await request(crop.cropImageUrl);
    expect(readPngDimensions(Buffer.from(await image.arrayBuffer()))).toEqual({
      width: 200,
      height: 300,
    });
  },
);

it('rolls back the note and its generated crop if batch insertion fails', async () => {
  const { request, root } = await setup();
  const first = {
    type: 'margin',
    anchor,
    body: 'first',
    clientRequestId: 'same',
  };
  const failed = await request(notesUrl, {
    items: [first, { ...first, body: 'second' }],
  });
  expect(failed.status).toBe(400);
  expect(await (await request('/v1/notes')).json()).toMatchObject({
    notes: [],
  });
  expect(readdirSync(join(root, 'derived/crops/book'))).toEqual([]);
});

it('creates, updates, shares, deletes and restores crops, then purges the book directory', async () => {
  const { request, root, server } = await setup();
  const req = {
    type: 'margin',
    body: '图表备注',
    anchor,
    clientRequestId: 'first',
  };
  const created = await request(notesUrl, req);
  expect(created.status).toBe(201);
  const { note } = (await created.json()) as CreateNotesResponse;
  expect(note.anchor).toMatchObject(anchor);
  expect(note.cropImageUrl).toMatch(/^\/v1\/books\/book\/crops\/\w+\.png$/);
  if (!note.cropImageUrl) throw Error('Missing crop');
  const path = 'derived/crops/book/' + note.cropImageUrl.split('/').pop();
  const file = join(root, path);
  expect(existsSync(file)).toBe(true);
  expect(
    ((await (await request(notesUrl, req)).json()) as CreateNotesResponse).note
      .id,
  ).toBe(note.id);
  expect(
    (
      await request(notesUrl, {
        ...req,
        clientRequestId: 'bad',
        cropImagePath: '../other.png',
      })
    ).status,
  ).toBe(400);
  const second = (await (
    await request(notesUrl, {
      ...req,
      clientRequestId: 'second',
      cropImagePath: path,
    })
  ).json()) as CreateNotesResponse;
  expect(second.note.id).not.toEqual(note.id);
  const firstUrl = '/v1/notes/' + note.id;
  expect((await request(firstUrl, { body: '已更新' }, 'PATCH')).status).toBe(
    200,
  );
  const stored = { regionBox, cropImageUrl: note.cropImageUrl, body: '已更新' };
  expect(
    (
      (await (await request(firstUrl)).json()) as Pick<
        CreateNotesResponse,
        'note'
      >
    ).note,
  ).toMatchObject(stored);
  expect(
    ((await (await request('/v1/notes')).json()) as NotesListResponse).notes,
  ).toContainEqual(expect.objectContaining(stored));
  await request(firstUrl, undefined, 'DELETE');
  expect(existsSync(file)).toBe(true);
  const lastUrl = '/v1/notes/' + second.note.id;
  const { undoToken } = (await (
    await request(lastUrl, undefined, 'DELETE')
  ).json()) as DeleteNoteResponse;
  // Crop PNG MUST survive inside the 5-second undo window.
  expect(existsSync(file)).toBe(true);
  expect((await request(lastUrl + '/undo-delete', { undoToken })).status).toBe(
    200,
  );
  expect((await request(note.cropImageUrl)).status).toBe(200);
  server.getBookService()!.softDeleteBook('book');
  expect((await request(note.cropImageUrl)).status).toBe(404);
  server.getBookService()!.purgeTrashBook('book');
  expect(existsSync(join(root, 'derived/crops/book'))).toBe(false);
});

it('permanently deletes an expired soft-deleted region note and its crop PNG on undo-delete', async () => {
  const { request, root, server, clock } = await setup();
  const created = await request(notesUrl, {
    type: 'margin',
    body: '图表备注',
    anchor,
    clientRequestId: 'expire-me',
  });
  expect(created.status).toBe(201);
  const { note } = (await created.json()) as CreateNotesResponse;
  const relPath = 'derived/crops/book/' + note.cropImageUrl!.split('/').pop();
  const file = join(root, relPath);
  expect(existsSync(file)).toBe(true);

  const { undoToken } = (await (
    await request('/v1/notes/' + note.id, undefined, 'DELETE')
  ).json()) as DeleteNoteResponse;
  // Still inside 5s undo window: crop PNG remains on disk.
  expect(existsSync(file)).toBe(true);

  // Advance past the 5s undo window and attempt undo-delete.
  clock.advanceBy(6_000);
  const expired = await request(`/v1/notes/${note.id}/undo-delete`, {
    undoToken,
  });
  expect(expired.status).toBe(409);

  // Note row MUST be permanently deleted and unreferenced crop PNG removed.
  const row = server
    .getDatabase()!
    .db.prepare('SELECT id FROM notes WHERE id = ?')
    .get(note.id);
  expect(row).toBeUndefined();
  expect(existsSync(file)).toBe(false);
});

it('gates outbound content and text-only models, then streams the image and page context through the vision fallback', async () => {
  const { request, server } = await setup();
  const calls: string[] = [];
  const stub = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const content of ['图例', '说明'])
      res.write(
        'data: ' +
          JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) +
          '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    stub.closeAllConnections();
    stub.close();
  });
  const address = stub.address();
  if (!address || typeof address === 'string') throw Error('missing port');
  expect(
    (
      await request('/v1/providers', {
        id: 'loop',
        displayName: 'Loopback',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        apiKey: randomUUID(),
      })
    ).ok,
  ).toBe(true);
  const add = async (tier: string, inputModalities: string[]) =>
    expect(
      (
        await request('/v1/models', {
          providerId: 'loop',
          modelId: tier,
          tier,
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
          inputModalities,
        })
      ).ok,
    ).toBe(true);
  await add('standard', ['text']);
  const denied = await request(queryUrl, anchor);
  expect(denied.status).toBe(422);
  expect(((await denied.json()) as ApiErrorBody).error.reason).toBe(
    'vision_required',
  );
  await add('vision', ['text', 'image']);
  const db = server.getDatabase()!.db;
  db.exec('UPDATE books SET allow_outbound_content=0');
  expect((await request(queryUrl, anchor)).status).toBe(403);
  expect(calls).toHaveLength(0);
  db.exec('UPDATE books SET allow_outbound_content=1');
  const result = await request(queryUrl, anchor);
  expect(result.status).toBe(200);
  expect(result.headers.get('content-type')).toContain('text/event-stream');
  const raw = await result.text();
  expect(raw).toMatch(/text_delta.*图例.*text_delta.*说明.*event: done/s);
  expect(calls).toHaveLength(1);
  const call = JSON.parse(calls[0]!);
  expect(call.model).toBe('vision');
  const parts = call.messages.at(-1).content;
  expect(parts[1].image_url.url).toBe(
    'data:image/png;base64,' + png.toString('base64'),
  );
  expect(parts[0].text).toContain('Region visual query v1');
  expect(parts[0].text).toContain('图示原页');
  expect(parts[0].text).not.toContain('excluded_tail');
  expect(parts[0].text).toContain('请结合本页上下文');
  const crop = (await (
    await request(cropUrl, { regionBox })
  ).json()) as RegionCropResponse;
  const custom = await request(queryUrl, {
    ...anchor,
    prompt: 'What is plotted?',
    cropImagePath: crop.cropImagePath,
  });
  expect(await custom.text()).toContain('event: done');
  expect(calls[1]).toContain('What is plotted?');
  expect(
    (await request(queryUrl, { ...anchor, cropImagePath: '../other.png' }))
      .status,
  ).toBe(400);
  expect(calls).toHaveLength(2);
});
