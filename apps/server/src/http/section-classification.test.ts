import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BookPrepResponse, UploadBookResponse } from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface RecordedRequest {
  readonly prompt: string;
  readonly model: string;
}

type ClassifyResponder = (prompt: string) => unknown;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-section-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: RecordedRequest[] = [];
  let classifyTransportFailure = false;
  let classifyResponder: ClassifyResponder = (prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: { chapterIndex: number; title: string }[];
    };
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: 'content',
        confidence: 0.9,
      })),
    };
  };
  const stub = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as {
      model: string;
      messages: { content: string }[];
    };
    const prompt = parsed.messages[0]!.content;
    requests.push({ prompt, model: parsed.model });
    if (prompt.includes('Task section-classify')) {
      if (classifyTransportFailure) {
        req.socket.destroy();
        return;
      }
      const answer = classifyResponder(prompt);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  typeof answer === 'string' ? answer : JSON.stringify(answer),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify(prepAnswer(prompt)),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    );
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  cleanup.push(() => {
    stub.closeAllConnections();
    stub.close();
  });
  const address = stub.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected loopback port.');
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    gateway: { maxRetries: 0, baseRetryDelayMs: 1, maxRetryDelayMs: 1 },
  });
  cleanup.push(() => server.stop());
  const { url } = await server.start();
  const db = server.getDatabase()!.db;
  function request(path: string, method = 'GET', body?: unknown) {
    return fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  expect(
    (
      await request('/v1/providers', 'POST', {
        id: 'loop',
        displayName: 'Local',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'loop-key',
      })
    ).status,
  ).toBe(201);
  for (const [modelId, tier] of [
    ['fast-model', 'fast'],
    ['deep-model', 'deep'],
  ] as const) {
    expect(
      (
        await request('/v1/models', 'POST', {
          providerId: 'loop',
          modelId,
          tier,
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
        })
      ).status,
    ).toBe(201);
  }
  async function waitForJob(jobId: string) {
    const response = await fetch(`${url}/v1/jobs/${jobId}/events`);
    expect(response.status).toBe(200);
    await response.text();
  }
  async function upload(
    bytes: Uint8Array,
    query = 'readingMode=cognitive&allowOutboundContent=true',
    filename = 'Synthetic.pdf',
  ) {
    const response = await fetch(`${url}/v1/books?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': filename },
      body: Uint8Array.from(bytes),
    });
    expect(response.status).toBe(201);
    const { book, job } = (await response.json()) as UploadBookResponse;
    await waitForJob(job!.id);
    return book.id;
  }
  const inspect = async (bookId: string) =>
    (await (
      await request(`/v1/books/${bookId}/prep`)
    ).json()) as BookPrepResponse;
  async function finishPrep(bookId: string) {
    let snapshot = await inspect(bookId);
    await vi.waitFor(async () => {
      snapshot = await inspect(bookId);
      expect(snapshot.latestPrepJob).toBeTruthy();
    });
    await waitForJob(snapshot.latestPrepJob!.id);
    await vi.waitFor(async () => {
      snapshot = await inspect(bookId);
      expect(
        ['succeeded', 'failed', 'canceled'].includes(
          snapshot.latestPrepJob?.status ?? '',
        ),
      ).toBe(true);
    });
    return snapshot;
  }
  function setClassifyResponder(responder: ClassifyResponder) {
    classifyResponder = responder;
  }
  function setClassifyTransportFailure(value: boolean) {
    classifyTransportFailure = value;
  }
  return {
    server,
    db,
    requests,
    request,
    upload,
    inspect,
    finishPrep,
    setClassifyResponder,
    setClassifyTransportFailure,
  };
}

function bookmarkedBookPdf() {
  return buildValidPdfFixture({
    outlines: [
      { title: '封面', pageNumber: 1 },
      { title: '版权', pageNumber: 2 },
      { title: '目录', pageNumber: 3 },
      {
        title: '第一部分 认知革命',
        pageNumber: 4,
        children: [
          { title: '第一章 认知革命', pageNumber: 5 },
          { title: '第二章 农业革命', pageNumber: 7 },
        ],
      },
      { title: '致谢', pageNumber: 9 },
      { title: '索引', pageNumber: 10 },
    ],
    pages: [
      { lines: [{ text: '认知简史', y: 720, fontSize: 24 }] },
      {
        lines: [
          { text: 'ISBN 978-7-000-00001-0', y: 720 },
          { text: 'CIP 数据', y: 700 },
          { text: '定价：68.00元 开本：787×1092', y: 680 },
          { text: '© 2020 出版社', y: 660 },
        ],
      },
      {
        lines: [
          { text: '目录', y: 720 },
          { text: '认知革命 .... 1', y: 700 },
          { text: '农业革命 .... 5', y: 680 },
        ],
      },
      {
        lines: [
          { text: 'Part one introduction', y: 720 },
          { text: sourceText, y: 700 },
        ],
      },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: 'Acknowledgements to readers.', y: 700 }] },
      { lines: [{ text: 'Index entries A B C.', y: 700 }] },
    ],
  });
}

function chapters(db: DatabaseSync, bookId: string) {
  return db
    .prepare(
      `SELECT title, source, section_kind, kind_source, kind_confidence, kind_disagreement,
              prep_start_physical_page, prep_end_physical_page
       FROM book_chapters WHERE book_id=? ORDER BY chapter_index`,
    )
    .all(bookId) as Array<{
    title: string;
    source: string;
    section_kind: string;
    kind_source: string;
    kind_confidence: number;
    kind_disagreement: number;
    prep_start_physical_page: number | null;
    prep_end_physical_page: number | null;
  }>;
}

it('classifies bookmarked chapters, prepares only own content pages, and runs fast-tier AI review', async () => {
  const { db, requests, upload, finishPrep, setClassifyResponder } =
    await setup();
  setClassifyResponder((prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: { chapterIndex: number; title: string; opening: string }[];
    };
    expect(input.chapters.map((chapter) => chapter.title)).toEqual([
      '封面',
      '版权',
      '目录',
      '第一部分 认知革命',
      '第一章 认知革命',
      '第二章 农业革命',
      '致谢',
      '索引',
    ]);
    expect(input.chapters[0]?.opening).toContain('认知简史');
    const kinds: Record<string, string> = {
      封面: 'front_matter',
      版权: 'front_matter',
      目录: 'toc',
      致谢: 'back_matter',
      索引: 'back_matter',
    };
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: kinds[chapter.title] ?? 'content',
        confidence: 0.9,
      })),
    };
  });
  const bookId = await upload(bookmarkedBookPdf());
  const prep = await finishPrep(bookId);
  const rows = chapters(db, bookId);
  expect(
    rows.map((row) => ({
      title: row.title,
      section_kind: row.section_kind,
      kind_source: row.kind_source,
      kind_confidence: row.kind_confidence,
      kind_disagreement: row.kind_disagreement,
      prep_start: row.prep_start_physical_page,
      prep_end: row.prep_end_physical_page,
    })),
  ).toEqual([
    {
      title: '封面',
      section_kind: 'front_matter',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 1,
      prep_end: 1,
    },
    {
      title: '版权',
      section_kind: 'front_matter',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 2,
      prep_end: 2,
    },
    {
      title: '目录',
      section_kind: 'toc',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 3,
      prep_end: 3,
    },
    {
      title: '第一部分 认知革命',
      section_kind: 'content',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 4,
      prep_end: 4,
    },
    {
      title: '第一章 认知革命',
      section_kind: 'content',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 5,
      prep_end: 6,
    },
    {
      title: '第二章 农业革命',
      section_kind: 'content',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 7,
      prep_end: 8,
    },
    {
      title: '致谢',
      section_kind: 'back_matter',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 9,
      prep_end: 9,
    },
    {
      title: '索引',
      section_kind: 'back_matter',
      kind_source: 'ai',
      kind_confidence: 0.9,
      kind_disagreement: 0,
      prep_start: 10,
      prep_end: 10,
    },
  ]);
  const classifyRequests = requests.filter((entry) =>
    entry.prompt.includes('Task section-classify'),
  );
  expect(classifyRequests).toHaveLength(1);
  expect(classifyRequests[0]?.model).toBe('fast-model');
  const preparedTitles = (
    db
      .prepare(
        `SELECT ch.title, s.status FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId) as Array<{ title: string; status: string }>
  ).map((row) => `${row.title}:${row.status}`);
  expect(preparedTitles).toEqual([
    '第一部分 认知革命:ready',
    '第一章 认知革命:ready',
    '第二章 农业革命:ready',
  ]);
  expect(prep.prepStatus).toBe('completed');
  expect(
    prep.chapters.every((chapter) => Object.keys(chapter).length > 0),
  ).toBe(true);
  const prepPrompts = requests
    .filter((entry) => !entry.prompt.includes('Task section-classify'))
    .map((entry) => entry.prompt);
  for (const title of ['封面', '版权', '目录', '致谢', '索引'])
    expect(
      prepPrompts.some((prompt) => prompt.includes(`Chapter: ${title}`)),
    ).toBe(false);
  const partPrompts = prepPrompts.filter((prompt) =>
    prompt.includes('Chapter: 第一部分 认知革命'),
  );
  expect(partPrompts.length).toBeGreaterThan(0);
  for (const prompt of partPrompts) {
    expect(prompt).toContain('[Page 4]');
    expect(prompt).not.toContain('[Page 5]');
    expect(prompt).not.toContain('[Page 6]');
  }
  const partChapterId = String(
    db
      .prepare(
        "SELECT id FROM book_chapters WHERE book_id=? AND title='第一部分 认知革命'",
      )
      .get(bookId)!.id,
  );
  expect(
    db
      .prepare(
        `SELECT DISTINCT json_extract(anchors_json,'$[0].physicalPage') AS page FROM knowledge_objects WHERE chapter_id=?`,
      )
      .all(partChapterId)
      .map((row) => Number((row as { page: number }).page)),
  ).toEqual([4]);
});

it('uses the AI verdict on disagreement and marks kind_disagreement', async () => {
  const { db, upload, finishPrep, setClassifyResponder } = await setup();
  setClassifyResponder((prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: { chapterIndex: number }[];
    };
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: chapter.chapterIndex === 0 ? 'back_matter' : 'content',
        confidence: 0.85,
      })),
    };
  });
  const pdf = buildValidPdfFixture({
    outlines: [
      { title: 'Chapter 1', pageNumber: 1 },
      { title: 'Chapter 2', pageNumber: 2 },
    ],
    pages: [
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });
  const bookId = await upload(pdf);
  await finishPrep(bookId);
  const rows = chapters(db, bookId);
  expect(rows[0]).toMatchObject({
    title: 'Chapter 1',
    section_kind: 'back_matter',
    kind_source: 'ai',
    kind_disagreement: 1,
  });
  expect(rows[1]).toMatchObject({
    title: 'Chapter 2',
    section_kind: 'content',
    kind_source: 'ai',
    kind_disagreement: 0,
  });
  expect(
    db
      .prepare(
        `SELECT ch.title FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId),
  ).toEqual([{ title: 'Chapter 2' }]);
});

it('falls back to rule classification when the AI review fails', async () => {
  const { db, requests, upload, finishPrep, setClassifyResponder } =
    await setup();
  setClassifyResponder(() => 'not valid json');
  const pdf = buildValidPdfFixture({
    outlines: [{ title: 'Chapter 1', pageNumber: 1 }],
    pages: [{ lines: [{ text: sourceText, y: 700 }] }],
  });
  const bookId = await upload(pdf);
  await finishPrep(bookId);
  const rows = chapters(db, bookId);
  expect(rows[0]).toMatchObject({
    section_kind: 'content',
    kind_source: 'rule',
    kind_confidence: 0.5,
    kind_disagreement: 0,
  });
  expect(
    requests.filter((entry) => entry.prompt.includes('Task section-classify')),
  ).toHaveLength(1);
  const payload = db
    .prepare(
      "SELECT payload_json FROM parse_checkpoints WHERE book_id=? AND stage='chapterize' AND item_key='chapters'",
    )
    .get(bookId) as { payload_json: string };
  expect(JSON.parse(payload.payload_json)).toMatchObject({
    sectionClassification: {
      status: 'fallback',
      reason: expect.stringContaining('INVALID_OUTPUT'),
    },
  });
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE book_id=?')
      .get(bookId),
  ).toEqual({ status: 'ready' });
});

it('falls back to rule classification when the AI review transport throws', async () => {
  const { db, requests, upload, finishPrep, setClassifyTransportFailure } =
    await setup();
  setClassifyTransportFailure(true);
  const pdf = buildValidPdfFixture({
    outlines: [{ title: 'Chapter 1', pageNumber: 1 }],
    pages: [{ lines: [{ text: sourceText, y: 700 }] }],
  });
  const bookId = await upload(pdf);
  await finishPrep(bookId);
  const rows = chapters(db, bookId);
  expect(rows[0]).toMatchObject({
    section_kind: 'content',
    kind_source: 'rule',
    kind_confidence: 0.5,
    kind_disagreement: 0,
  });
  expect(
    requests.filter((entry) => entry.prompt.includes('Task section-classify')),
  ).toHaveLength(1);
  const payload = db
    .prepare(
      "SELECT payload_json FROM parse_checkpoints WHERE book_id=? AND stage='chapterize' AND item_key='chapters'",
    )
    .get(bookId) as { payload_json: string };
  expect(JSON.parse(payload.payload_json)).toMatchObject({
    sectionClassification: {
      status: 'fallback',
      reason: 'NETWORK_ERROR',
    },
  });
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE book_id=?')
      .get(bookId),
  ).toEqual({ status: 'ready' });
});

it('skips AI section review without outbound authorization', async () => {
  const { db, requests, upload } = await setup();
  const pdf = buildValidPdfFixture({
    outlines: [{ title: 'Chapter 1', pageNumber: 1 }],
    pages: [{ lines: [{ text: sourceText, y: 700 }] }],
  });
  const bookId = await upload(
    pdf,
    'readingMode=cognitive&allowOutboundContent=false',
  );
  expect(requests).toHaveLength(0);
  expect(chapters(db, bookId)[0]).toMatchObject({
    section_kind: 'content',
    kind_source: 'rule',
    kind_confidence: 0.5,
  });
  const payload = db
    .prepare(
      "SELECT payload_json FROM parse_checkpoints WHERE book_id=? AND stage='chapterize' AND item_key='chapters'",
    )
    .get(bookId) as { payload_json: string };
  expect(JSON.parse(payload.payload_json)).toMatchObject({
    sectionClassification: {
      status: 'skipped',
      reason: 'book_not_authorized',
    },
  });
});

it('drops copyright and table-of-contents pages from fallback chunk prep input', async () => {
  const { db, requests, upload, finishPrep } = await setup();
  const pages = Array.from({ length: 21 }, (_, index) => {
    if (index === 1)
      return {
        lines: [
          { text: 'ISBN 978-0-123456-78-9', y: 720 },
          { text: '定价：68.00元', y: 700 },
        ],
      };
    if (index === 2)
      return {
        lines: [
          { text: '目录', y: 720 },
          { text: 'Memory .... 1', y: 700 },
          { text: 'Review .... 9', y: 680 },
        ],
      };
    return { lines: [{ text: sourceText, y: 700 }] };
  });
  const bookId = await upload(buildValidPdfFixture({ pages }));
  await finishPrep(bookId);
  const rows = chapters(db, bookId);
  expect(
    rows.map(
      (row) =>
        `${row.source}:${row.prep_start_physical_page}-${row.prep_end_physical_page}`,
    ),
  ).toEqual(['fallback:1-15', 'fallback:16-21']);
  const prepPrompts = requests
    .filter((entry) => !entry.prompt.includes('Task section-classify'))
    .map((entry) => entry.prompt);
  expect(prepPrompts.length).toBeGreaterThan(0);
  for (const prompt of prepPrompts) {
    expect(prompt).not.toContain('ISBN 978-0-123456-78-9');
    expect(prompt).not.toContain('[Page 2]');
    expect(prompt).not.toContain('[Page 3]');
  }
  expect(
    prepPrompts.some(
      (prompt) =>
        prompt.includes('Chapter: 第 1 部分（第 1–15 页）') &&
        prompt.includes('[Page 1]') &&
        prompt.includes('[Page 4]'),
    ),
  ).toBe(true);
  expect(
    db
      .prepare(
        `SELECT ch.title, s.status FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId),
  ).toEqual([
    { title: '第 1 部分（第 1–15 页）', status: 'ready' },
    { title: '第 2 部分（第 16–21 页）', status: 'ready' },
  ]);
});

it('limits reflective book structure generation to own-page content chapters', async () => {
  const { db, request, upload, finishPrep, setClassifyResponder } =
    await setup();
  setClassifyResponder((prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: { chapterIndex: number; title: string }[];
    };
    const kinds: Record<string, string> = {
      封面: 'front_matter',
      版权: 'front_matter',
      目录: 'toc',
      致谢: 'back_matter',
      索引: 'back_matter',
    };
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: kinds[chapter.title] ?? 'content',
        confidence: 0.9,
      })),
    };
  });
  const bookId = await upload(
    bookmarkedBookPdf(),
    'readingMode=reflective&allowOutboundContent=true',
  );
  expect(
    (await request(`/v1/books/${bookId}/prep/structure`, 'POST')).status,
  ).toBe(202);
  const prep = await finishPrep(bookId);
  expect(prep.latestPrepMode).toBe('structure_only');
  expect(
    db
      .prepare(
        `SELECT ch.title FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId),
  ).toEqual([
    { title: '第一部分 认知革命' },
    { title: '第一章 认知革命' },
    { title: '第二章 农业革命' },
  ]);
  const outline = prep.outline ?? [];
  const objectChapters = db
    .prepare(
      `SELECT DISTINCT ch.title FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id WHERE ko.book_id=? ORDER BY ch.chapter_index`,
    )
    .all(bookId);
  expect(objectChapters).toEqual([
    { title: '第一部分 认知革命' },
    { title: '第一章 认知革命' },
    { title: '第二章 农业革命' },
  ]);
  expect(outline.length).toBeGreaterThan(0);
});
