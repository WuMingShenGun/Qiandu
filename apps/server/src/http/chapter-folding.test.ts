import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBookChaptersRoute,
  createManualClock,
  LIBRARY_API_ROUTES,
  type BookChapterSummary,
  type UploadBookResponse,
} from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { writeZipArchive } from '../../../../scripts/lib/zip-archive.ts';
import {
  buildValidPdfFixture,
  type PdfFixtureOutlineItem,
} from '../../test/pdf-fixture.ts';
import { createQianduServer } from './server.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function repeatText(seed: string, targetLength: number): string {
  let out = '';
  while (out.length < targetLength) {
    out += seed;
  }
  return out.slice(0, targetLength);
}

async function setupServerWithAiStub(options?: {
  readonly chapterRecognizeReply?: string;
}) {
  let chapterRecognizeHits = 0;
  let sectionClassifyHits = 0;

  const stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const isChapterRecognize = body.includes('candidatePages');
      const isSectionClassify = body.includes('ownPageCount');
      let reply = '{}';
      if (isChapterRecognize) {
        chapterRecognizeHits += 1;
        reply =
          options?.chapterRecognizeReply ?? JSON.stringify({ chapters: [] });
      } else if (isSectionClassify) {
        sectionClassifyHits += 1;
        reply = JSON.stringify({ sections: [] });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fold-test',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        stub.close(() => resolve());
      }),
  );
  const { port } = stub.address() as AddressInfo;

  const root = mkdtempSync(join(tmpdir(), 'qiandu-chapter-fold-http-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'data'),
    webDistDir: join(root, 'web'),
    authMode: 'none',
    clock: createManualClock('2026-12-28T00:00:00.000Z'),
  });
  cleanups.push(() => server.stop());
  const { url } = await server.start();

  const requestJson = async (
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  expect(
    (
      await requestJson('/v1/providers', 'POST', {
        id: 'loop',
        displayName: 'Local Stub',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-loop-test-key-1234',
      })
    ).status,
  ).toBe(201);

  for (const [modelId, tier] of [
    ['fast-model', 'fast'],
    ['standard-model', 'standard'],
    ['deep-model', 'deep'],
  ] as const) {
    expect(
      (
        await requestJson('/v1/models', 'POST', {
          providerId: 'loop',
          modelId,
          tier,
          contextWindow: 64000,
          maxOutput: 4096,
          enabled: true,
        })
      ).status,
    ).toBe(201);
  }

  const uploadAndGetChapters = async (params: {
    readonly bytes: Uint8Array;
    readonly filename: string;
    readonly contentType: string;
    readonly allowOutboundContent: boolean;
  }): Promise<readonly BookChapterSummary[]> => {
    const res = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}?readingMode=cognitive&allowOutboundContent=${params.allowOutboundContent}`,
      {
        method: 'POST',
        headers: {
          'content-type': params.contentType,
          'x-filename': encodeURIComponent(params.filename),
        },
        body: Buffer.from(params.bytes),
      },
    );
    expect(res.status).toBe(201);
    const uploaded = (await res.json()) as UploadBookResponse;
    if (uploaded.job) {
      const sseRes = await fetch(`${url}/v1/jobs/${uploaded.job.id}/events`);
      expect(sseRes.status).toBe(200);
      await sseRes.text();
    }
    const chaptersRes = await fetch(
      `${url}${buildBookChaptersRoute(uploaded.book.id)}`,
    );
    expect(chaptersRes.status).toBe(200);
    const payload = (await chaptersRes.json()) as {
      readonly chapters: readonly BookChapterSummary[];
    };
    return payload.chapters;
  };

  return {
    uploadAndGetChapters,
    getHits: () => ({ chapterRecognizeHits, sectionClassifyHits }),
    resetHits: () => {
      chapterRecognizeHits = 0;
      sectionClassifyHits = 0;
    },
  };
}

function buildTextPages(
  totalPages: number,
  overrides?: ReadonlyMap<number, string>,
) {
  return Array.from({ length: totalPages }, (_, idx) => {
    const p = idx + 1;
    const text = overrides?.get(p) ?? `Body content paragraph on page ${p}.`;
    return {
      lines: [
        {
          text,
          y: 700,
          fontSize: overrides?.has(p) ? 18 : 12,
        },
      ],
    };
  });
}

function buildEpubWithNav(params: {
  readonly title: string;
  readonly spineCount: number;
  readonly navHtml: string;
  readonly pageTextOverrides?: ReadonlyMap<number, string>;
}): Buffer {
  const spines = Array.from({ length: params.spineCount }, (_, idx) => {
    const num = idx + 1;
    const id = `sp${num}`;
    const heading = params.pageTextOverrides?.get(num);
    const body = repeatText(
      `第${num}页正文讨论注意力与阅读理解的核心原则。`,
      260,
    );
    return {
      id,
      path: `OEBPS/text/${id}.xhtml`,
      html: heading ? `<h1>${heading}</h1><p>${body}</p>` : `<p>${body}</p>`,
    };
  });

  return writeZipArchive([
    { path: 'mimetype', content: 'application/epub+zip' },
    {
      path: 'META-INF/container.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    },
    {
      path: 'OEBPS/content.opf',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:${encodeURIComponent(params.title)}</dc:identifier>
    <dc:title>${params.title}</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${spines.map((s) => `<item id="${s.id}" href="text/${s.id}.xhtml" media-type="application/xhtml+xml"/>`).join('\n    ')}
  </manifest>
  <spine>
    ${spines.map((s) => `<itemref idref="${s.id}"/>`).join('\n    ')}
  </spine>
</package>`,
    },
    ...spines.map((s) => ({
      path: s.path,
      content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>${s.html}</body></html>`,
    })),
    {
      path: 'OEBPS/nav.xhtml',
      content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc">${params.navHtml}</nav></body></html>`,
    },
  ]);
}

describe('chapter auto-folding over real HTTP + SQLite', () => {
  it('auto-folds flat and 2-level fine subsections in PDF, preserves Part -> Chapter and 3-level hierarchy, and keeps giant textbook sections', async () => {
    const env = await setupServerWithAiStub();

    // 1. Power of Now style: flat outline with chapters + tiny subsections
    const flatPdf = buildValidPdfFixture({
      pages: buildTextPages(30),
      outlines: [
        { title: '第一章 你不等于你的大脑', pageNumber: 1 },
        { title: '开悟的最大障碍', pageNumber: 1 },
        { title: '从你的大脑中解放出来', pageNumber: 5 },
        { title: '第二章 意识：摆脱痛苦的途径', pageNumber: 11 },
        { title: '别在当下制造更多的痛苦', pageNumber: 11 },
        { title: '恐惧的根源', pageNumber: 15 },
        { title: '第三章 思维逃避当下的策略', pageNumber: 21 },
        { title: '丧失当下时刻', pageNumber: 21 },
      ],
    });
    const flatChapters = await env.uploadAndGetChapters({
      bytes: flatPdf,
      filename: 'power-of-now-flat.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(
      flatChapters.map((c) => [
        c.title,
        c.level,
        c.startPhysicalPage,
        c.endPhysicalPage,
        c.prepStartPhysicalPage,
        c.prepEndPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 你不等于你的大脑', 1, 1, 10, 1, 10],
      ['第二章 意识：摆脱痛苦的途径', 1, 11, 20, 11, 20],
      ['第三章 思维逃避当下的策略', 1, 21, 30, 21, 30],
    ]);

    // 2. Power of Now style: 2-level nested PDF outline
    const nestedPdf = buildValidPdfFixture({
      pages: buildTextPages(20),
      outlines: [
        {
          title: '第一章 存在',
          pageNumber: 1,
          children: [
            { title: '小节 1.1', pageNumber: 1 },
            { title: '小节 1.2', pageNumber: 3 },
            { title: '小节 1.3', pageNumber: 6 },
          ],
        },
        {
          title: '第二章 臣服',
          pageNumber: 11,
          children: [
            { title: '小节 2.1', pageNumber: 11 },
            { title: '小节 2.2', pageNumber: 15 },
          ],
        },
      ],
    });
    const nestedChapters = await env.uploadAndGetChapters({
      bytes: nestedPdf,
      filename: 'power-of-now-nested.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(
      nestedChapters.map((c) => [
        c.title,
        c.startPhysicalPage,
        c.endPhysicalPage,
        c.prepStartPhysicalPage,
        c.prepEndPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 存在', 1, 10, 1, 10],
      ['第二章 臣服', 11, 20, 11, 20],
    ]);

    // 3. Sapiens style: Part -> Chapter container preserved with ADR-0011 own-page prep scope
    const sapiensPdf = buildValidPdfFixture({
      pages: buildTextPages(30),
      outlines: [
        {
          title: '第一部分 认知革命',
          pageNumber: 1,
          children: [
            { title: '第1章 人类', pageNumber: 2 },
            { title: '第2章 知善恶树', pageNumber: 10 },
          ],
        },
        {
          title: '第二部分 农业革命',
          pageNumber: 18,
          children: [{ title: '第3章 史上最大骗局', pageNumber: 19 }],
        },
      ],
    });
    const sapiensChapters = await env.uploadAndGetChapters({
      bytes: sapiensPdf,
      filename: 'sapiens.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(sapiensChapters.map((c) => [c.title, c.level])).toEqual([
      ['第一部分 认知革命', 1],
      ['第1章 人类', 2],
      ['第2章 知善恶树', 2],
      ['第二部分 农业革命', 1],
      ['第3章 史上最大骗局', 2],
    ]);
    // Part divider has 1 short own page -> ADR-0011 classifies as front_matter while chapters stay content
    expect(sapiensChapters[0]!.sectionKind).toBe('front_matter');
    expect(sapiensChapters[1]!.sectionKind).toBe('content');
    expect(sapiensChapters[2]!.sectionKind).toBe('content');

    // 4. 3-level Part -> Chapter -> subsections
    const threeLevelPdf = buildValidPdfFixture({
      pages: buildTextPages(24),
      outlines: [
        {
          title: '第一部分 基础',
          pageNumber: 1,
          children: [
            {
              title: '第一章 认知',
              pageNumber: 2,
              children: [
                { title: '注意力', pageNumber: 2 },
                { title: '工作记忆', pageNumber: 5 },
              ],
            },
            {
              title: '第二章 实践',
              pageNumber: 10,
              children: [
                { title: '刻意练习', pageNumber: 10 },
                { title: '反馈循环', pageNumber: 14 },
              ],
            },
          ],
        },
      ],
    });
    const threeLevelChapters = await env.uploadAndGetChapters({
      bytes: threeLevelPdf,
      filename: 'three-level.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(threeLevelChapters.map((c) => [c.title, c.level])).toEqual([
      ['第一部分 基础', 1],
      ['第一章 认知', 2],
      ['第二章 实践', 2],
    ]);

    // 5. Giant textbook exception (> 45p chapter with six 10p sections)
    const giantOutlines: PdfFixtureOutlineItem[] = [
      {
        title: 'Chapter 1 Linear Algebra',
        pageNumber: 1,
        children: [
          { title: '1.1 Vectors', pageNumber: 1 },
          { title: '1.2 Matrices', pageNumber: 11 },
          { title: '1.3 Eigenvalues', pageNumber: 21 },
          { title: '1.4 Norms', pageNumber: 31 },
          { title: '1.5 SVD', pageNumber: 41 },
          { title: '1.6 Projections', pageNumber: 51 },
        ],
      },
    ];
    const giantChapters = await env.uploadAndGetChapters({
      bytes: buildValidPdfFixture({
        pages: buildTextPages(60),
        outlines: giantOutlines,
      }),
      filename: 'giant-textbook.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(giantChapters).toHaveLength(7);
  });

  it('triggers AI chapter recognition for dense unhierarchical PDF outlines when authorized and falls back locally otherwise', async () => {
    const aiReply = JSON.stringify({
      chapters: [
        { title: 'Alpha Foundations', startPhysicalPage: 1, level: 1 },
        { title: 'Beta Systems', startPhysicalPage: 25, level: 1 },
        { title: 'Gamma Synthesis', startPhysicalPage: 55, level: 1 },
      ],
    });
    const env = await setupServerWithAiStub({
      chapterRecognizeReply: aiReply,
    });

    const overrides = new Map<number, string>([
      [1, 'Alpha Foundations'],
      [25, 'Beta Systems'],
      [55, 'Gamma Synthesis'],
    ]);
    const densePdf = buildValidPdfFixture({
      pages: buildTextPages(80, overrides),
      outlines: Array.from({ length: 40 }, (_, i) => ({
        title: `Tiny Bookmark ${i + 1}`,
        pageNumber: i * 2 + 1,
      })),
    });

    // Authorized -> invokes AI and persists grounded AI chapters
    const aiChapters = await env.uploadAndGetChapters({
      bytes: densePdf,
      filename: 'dense-ai.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: true,
    });
    expect(env.getHits().chapterRecognizeHits).toBe(1);
    expect(
      aiChapters.map((c) => [c.title, c.startPhysicalPage, c.endPhysicalPage]),
    ).toEqual([
      ['Alpha Foundations', 1, 24],
      ['Beta Systems', 25, 54],
      ['Gamma Synthesis', 55, 80],
    ]);

    // Unauthorized -> does NOT hit AI, falls back to local granularity merge
    env.resetHits();
    const localPdf = buildValidPdfFixture({
      pages: buildTextPages(80, new Map([[1, 'Local Dense Outline Book']])),
      outlines: Array.from({ length: 40 }, (_, i) => ({
        title: `Local Note ${i + 1}`,
        pageNumber: i * 2 + 1,
      })),
    });
    const localChapters = await env.uploadAndGetChapters({
      bytes: localPdf,
      filename: 'dense-local.pdf',
      contentType: 'application/pdf',
      allowOutboundContent: false,
    });
    expect(env.getHits().chapterRecognizeHits).toBe(0);
    expect(localChapters.length).toBeGreaterThanOrEqual(5);
    expect(localChapters.length).toBeLessThanOrEqual(10);
    expect(localChapters[0]!.startPhysicalPage).toBe(1);
    expect(localChapters.at(-1)!.endPhysicalPage).toBe(80);
  });

  it('folds EPUB multi-level, 3-level, flat, and dense unhierarchical TOCs over HTTP', async () => {
    const aiReply = JSON.stringify({
      chapters: [
        { title: '第一部分 总论', startPhysicalPage: 1, level: 1 },
        { title: '第二部分 方法', startPhysicalPage: 15, level: 1 },
        { title: '第三部分 总结', startPhysicalPage: 28, level: 1 },
      ],
    });
    const env = await setupServerWithAiStub({
      chapterRecognizeReply: aiReply,
    });

    // Multi-level 3-tier EPUB
    const threeLevelEpub = buildEpubWithNav({
      title: '三层目录EPUB',
      spineCount: 8,
      navHtml: `<ol>
        <li><a href="text/sp1.xhtml">第一部分 基础</a>
          <ol>
            <li><a href="text/sp2.xhtml">第一章 认知</a>
              <ol>
                <li><a href="text/sp2.xhtml">注意力的边界</a></li>
                <li><a href="text/sp3.xhtml">记忆容量</a></li>
              </ol>
            </li>
            <li><a href="text/sp4.xhtml">第二章 实践</a>
              <ol>
                <li><a href="text/sp4.xhtml">刻意练习</a></li>
                <li><a href="text/sp5.xhtml">反馈</a></li>
              </ol>
            </li>
          </ol>
        </li>
        <li><a href="text/sp6.xhtml">第二部分 进阶</a>
          <ol>
            <li><a href="text/sp7.xhtml">第三章 迁移</a>
              <ol>
                <li><a href="text/sp8.xhtml">类比思维</a></li>
              </ol>
            </li>
          </ol>
        </li>
      </ol>`,
    });
    const threeLevelChapters = await env.uploadAndGetChapters({
      bytes: threeLevelEpub,
      filename: 'three-level.epub',
      contentType: 'application/epub+zip',
      allowOutboundContent: false,
    });
    expect(threeLevelChapters.map((c) => [c.title, c.level])).toEqual([
      ['第一部分 基础', 1],
      ['第一章 认知', 2],
      ['第二章 实践', 2],
      ['第二部分 进阶', 1],
      ['第三章 迁移', 2],
    ]);

    // Dense unhierarchical flat EPUB TOC -> AI invoked when authorized
    const epubOverrides = new Map<number, string>([
      [1, '第一部分 总论'],
      [15, '第二部分 方法'],
      [28, '第三部分 总结'],
    ]);
    const denseEpub = buildEpubWithNav({
      title: '密集书签EPUB',
      spineCount: 36,
      pageTextOverrides: epubOverrides,
      navHtml: `<ol>${Array.from(
        { length: 36 },
        (_, i) =>
          `<li><a href="text/sp${i + 1}.xhtml">零碎书签 ${i + 1}</a></li>`,
      ).join('')}</ol>`,
    });
    const aiEpubChapters = await env.uploadAndGetChapters({
      bytes: denseEpub,
      filename: 'dense-ai.epub',
      contentType: 'application/epub+zip',
      allowOutboundContent: true,
    });
    expect(env.getHits().chapterRecognizeHits).toBe(1);
    expect(
      aiEpubChapters.map((c) => [
        c.title,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一部分 总论', 1, 14],
      ['第二部分 方法', 15, 27],
      ['第三部分 总结', 28, 36],
    ]);

    // Dense unhierarchical flat EPUB TOC -> local merge fallback when unauthorized
    env.resetHits();
    const denseLocalEpub = buildEpubWithNav({
      title: '密集书签本地EPUB',
      spineCount: 36,
      navHtml: `<ol>${Array.from(
        { length: 36 },
        (_, i) =>
          `<li><a href="text/sp${i + 1}.xhtml">局部便签 ${i + 1}</a></li>`,
      ).join('')}</ol>`,
    });
    const localEpubChapters = await env.uploadAndGetChapters({
      bytes: denseLocalEpub,
      filename: 'dense-local.epub',
      contentType: 'application/epub+zip',
      allowOutboundContent: false,
    });
    expect(env.getHits().chapterRecognizeHits).toBe(0);
    expect(localEpubChapters.length).toBeGreaterThanOrEqual(2);
    expect(localEpubChapters.length).toBeLessThanOrEqual(5);
    expect(localEpubChapters[0]!.startPhysicalPage).toBe(1);
    expect(localEpubChapters.at(-1)!.endPhysicalPage).toBe(36);
  });
});
