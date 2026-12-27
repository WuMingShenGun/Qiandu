import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBookEpubReparseSpineRoute,
  buildBookNotesRoute,
  createManualClock,
  type BookMediaAssetsResponse,
  type BookNotesListResponse,
  type ReparseEpubSpineResponse,
} from '@qiandu/shared';
import { writeZipArchive } from '../../../scripts/lib/zip-archive.ts';
import {
  createQianduServer,
  type QianduServer,
} from '../../server/src/http/server.ts';
import { createLibraryClient } from '../src/lib/library-client.ts';
import { loadReaderDocument } from '../src/components/reader/reader-document-loader.ts';
import { ReflowReaderSurface } from '../src/components/reader/ReflowReaderSurface.tsx';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const servers: QianduServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function repeatSeed(seed: string, length: number): string {
  let out = '';
  while (out.length < length) out += seed;
  return out.slice(0, length);
}

function buildTestEpub(): Buffer {
  const s1Text = `第一章探讨阅读反馈回路。${repeatSeed('甲', 900)}`;
  const s1Tail = `第一章尾段介绍模型演进。${repeatSeed('乙', 900)}`;
  const s2Text = `第二章核心段落说明锚点稳定性。`;
  return Buffer.from(
    writeZipArchive([
      { path: 'mimetype', content: 'application/epub+zip' },
      {
        path: 'META-INF/container.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
      },
      {
        path: 'OEBPS/content.opf',
        content: `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:web-epub-flow</dc:identifier><dc:title>重排电子书测试</dc:title><dc:language>zh</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="s1" href="text/s1.xhtml" media-type="application/xhtml+xml"/><item id="s2" href="text/s2.xhtml" media-type="application/xhtml+xml"/><item id="img1" href="images/fig.png" media-type="image/png"/></manifest><spine><itemref idref="s1"/><itemref idref="s2"/></spine></package>`,
      },
      {
        path: 'OEBPS/nav.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/s1.xhtml">第一章 反馈</a></li><li><a href="text/s2.xhtml">第二章 稳定</a></li></ol></nav></body></html>`,
      },
      {
        path: 'OEBPS/text/s1.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>第一章 反馈</h1><p>${s1Text}<a epub:type="noteref" href="#fn1">[1]</a></p><figure><img src="../images/fig.png" alt="反馈图"/><figcaption>图 1 反馈回路</figcaption></figure><p>${s1Tail}</p><aside id="fn1" epub:type="footnote"><p>这里是 EPUB 脚注正文。</p></aside></body></html>`,
      },
      {
        path: 'OEBPS/text/s2.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>第二章 稳定</h1><p>${s2Text}</p></body></html>`,
      },
      { path: 'OEBPS/images/fig.png', content: TINY_PNG },
    ]),
  );
}

describe('EPUB full loopback upload -> reflow reader -> media/footnote -> note -> reparse-spine flow', () => {
  it('uploads .epub, skips pdfjs, renders reflow blocks/image/footnote safely, saves a quote note, and reparses spine 1 with +1 shift', async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-web-epub-flow-'));
    dirs.push(dataDir);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-27T12:00:00.000Z'),
      appVersion: 'test',
    });
    servers.push(server);
    const { url } = await server.start();

    const loopbackFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const target =
        typeof input === 'string' && input.startsWith('/')
          ? `${url}${input}`
          : input;
      return fetch(target, init);
    };

    const client = createLibraryClient({ fetchImpl: loopbackFetch });
    const epubBytes = buildTestEpub();
    const uploaded = await client.uploadPdf({
      file: new Blob([new Uint8Array(epubBytes)], {
        type: 'application/epub+zip',
      }),
      filename: 'feedback.epub',
      title: '重排电子书测试',
      readingMode: 'cognitive',
      allowOutboundContent: true,
    });

    expect(uploaded.book.fileFormat).toBe('epub');
    expect(uploaded.job?.jobType).toBe('epub_parse');

    // Wait for real parse job to finish
    let status = uploaded.job?.status;
    for (let i = 0; i < 60 && status !== 'succeeded'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const jobRes = await client.getJob(uploaded.job!.id);
      status = jobRes.job.status;
    }
    expect(status).toBe('succeeded');

    // Load via reader-document-loader verifying pdfjs is NEVER called
    let openPdfCalls = 0;
    let resolvedAssets: BookMediaAssetsResponse | null = null;
    let readyDoc: unknown = 'unset';
    let readyTotalPages = 0;
    const handle = loadReaderDocument({
      bookId: uploaded.book.id,
      isOffline: false,
      signal: new AbortController().signal,
      deps: {
        getBookDetail: (id, signal) => client.getBookDetail(id, signal),
        getBookPages: (id, layer, signal) =>
          client.getBookPages(id, layer, signal),
        getBookChapters: (id, signal) => client.getBookChapters(id, signal),
        getBookMediaAssets: (id, signal) =>
          client.getBookMediaAssets(id, undefined, signal),
        openPdfDocument: () => {
          openPdfCalls += 1;
          throw new Error('pdfjs must never run for EPUB books');
        },
        getCachedBook: async () => null,
        listVisitedPages: async () => [],
        getCachedNotes: async () => [],
        cacheBook: async () => undefined,
        isOnline: () => true,
      },
      callbacks: {
        onOnlineReady: ({ pdfDocument, numPages }) => {
          readyDoc = pdfDocument;
          readyTotalPages = numPages;
        },
        onPagesLoaded: () => undefined,
        onChaptersLoaded: () => undefined,
        onNotesLoaded: () => undefined,
        onMediaAssetsLoaded: (assets) => {
          resolvedAssets = assets;
        },
        onOfflineFallback: () => undefined,
        onError: (msg) => {
          throw new Error(msg);
        },
      },
    });
    await handle.done;

    // Wait briefly for prefetched media-assets to settle
    for (let i = 0; i < 40 && resolvedAssets === null; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(openPdfCalls).toBe(0);
    expect(readyDoc).toBeNull();
    expect(readyTotalPages).toBeGreaterThanOrEqual(3);
    expect(resolvedAssets).not.toBeNull();

    const assets = resolvedAssets!;
    expect(assets.images).toHaveLength(1);
    expect(assets.footnotes).toHaveLength(1);

    // Fetch actual image bytes from authenticated media-asset file endpoint
    const imgResponse = await loopbackFetch(assets.images[0]!.fileUrl);
    expect(imgResponse.status).toBe(200);
    expect(imgResponse.headers.get('content-type')).toBe('image/png');
    expect(imgResponse.headers.get('content-security-policy')).toBe(
      "default-src 'none'",
    );

    // Fetch page-blocks and render ReflowReaderSurface safely
    const blocksRes = await client.getBookPageBlocks(
      uploaded.book.id,
      1,
      readyTotalPages,
    );
    const imgMap = new Map(assets.images.map((i) => [i.logicalKey, i.fileUrl]));
    const fnMap = new Map(
      assets.footnotes.map((f) => [f.logicalKey, f.footnoteText]),
    );
    const html = renderToStaticMarkup(
      createElement(ReflowReaderSurface, {
        pages: blocksRes.pages,
        fileFormat: 'epub',
        resolveAssetUrl: (key) => imgMap.get(key) ?? null,
        resolveFootnoteText: (key) => fnMap.get(key) ?? null,
      }),
    );
    expect(html).toContain(assets.images[0]!.fileUrl);
    expect(html).toContain('aria-label="脚注 [1]"');
    expect(html).toContain('图 1 反馈回路');
    expect(html).not.toContain('dangerouslySetInnerHTML');

    // Create a real highlight note on Spine 2's page
    const nativePages = await client.getBookPages(uploaded.book.id, 'native');
    const s2Page = nativePages.pages.find((p) =>
      p.canonicalText.includes('第二章核心段落说明锚点稳定性'),
    )!;
    const quote = '第二章核心段落说明锚点稳定性';
    const startOffset = s2Page.canonicalText.indexOf(quote);
    const createNoteRes = await loopbackFetch(
      buildBookNotesRoute(uploaded.book.id),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'margin',
          body: '',
          anchor: {
            kind: 'quote',
            physicalPage: s2Page.physicalPage,
            printedPage: s2Page.printedPage,
            layerType: 'native',
            startOffset,
            endOffset: startOffset + quote.length,
            quote,
            contextBefore: s2Page.canonicalText.slice(
              Math.max(0, startOffset - 8),
              startOffset,
            ),
            contextAfter: s2Page.canonicalText.slice(
              startOffset + quote.length,
              startOffset + quote.length + 8,
            ),
          },
        }),
      },
    );
    expect(createNoteRes.status).toBe(201);

    // Reparse Spine 1 with smaller targetPageChars -> expands by +1 and shifts Spine 2 note!
    const reparseRes = await loopbackFetch(
      buildBookEpubReparseSpineRoute(uploaded.book.id),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ spineItemId: 's1', targetPageChars: 750 }),
      },
    );
    expect(reparseRes.status).toBe(200);
    const reparsed = (await reparseRes.json()) as ReparseEpubSpineResponse;
    expect(reparsed.delta).toBeGreaterThan(0);
    expect(reparsed.delta).toBe(
      reparsed.newSpinePageCount - reparsed.oldSpinePageCount,
    );
    expect(reparsed.bookPageCount).toBe(readyTotalPages + reparsed.delta);

    const notesAfter = (await (
      await loopbackFetch(buildBookNotesRoute(uploaded.book.id))
    ).json()) as BookNotesListResponse;
    expect(notesAfter.notes).toHaveLength(1);
    expect(notesAfter.notes[0]!.anchor?.kind).toBe('quote');
    if (notesAfter.notes[0]!.anchor?.kind === 'quote') {
      expect(notesAfter.notes[0]!.anchor.physicalPage).toBe(
        s2Page.physicalPage + reparsed.delta,
      );
    }
  });
});
