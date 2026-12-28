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
    query = 'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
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
          {
            text: 'This opening essay introduces the central questions of the cognitive revolution and traces how language shaped cooperation across early human groups.',
            y: 680,
          },
          {
            text: 'Readers should keep this historical framing in mind before turning to the detailed evidence in the chapters that follow.',
            y: 660,
          },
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
    .filter(
      (entry) =>
        !entry.prompt.includes('Task section-classify') &&
        !entry.prompt.includes('Task chapter-recognize') &&
        !entry.prompt.includes('Task cognitive-infer-archetype'),
    )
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
    .filter(
      (entry) =>
        !entry.prompt.includes('Task section-classify') &&
        !entry.prompt.includes('Task chapter-recognize') &&
        !entry.prompt.includes('Task cognitive-infer-archetype'),
    )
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

it('sends ownPageCount, hasChildren, and first 1-2 pages opening to AI review and excludes part dividers from prep and graph', async () => {
  const { db, requests, request, upload, finishPrep, setClassifyResponder } =
    await setup();
  const pageOneLines = [
    { text: sourceText, y: 720 },
    {
      text: 'Paragraph one explores how Homo sapiens developed flexible language and shared imagination.',
      y: 690,
    },
    {
      text: 'Paragraph two compares small foraging bands with larger societies bound by collective stories.',
      y: 660,
    },
    {
      text: 'Paragraph three traces archaeological artifacts showing trade networks across distant valleys.',
      y: 630,
    },
    {
      text: 'Paragraph four explains why fictional orders allow strangers to cooperate at unprecedented scale.',
      y: 600,
    },
  ];
  const secondPageMarker = 'SECOND_PAGE_OPENING_MARKER shared fictions.';
  const thirdPageMarker = 'THIRD_PAGE_EXCLUDED_MARKER beyond page two.';
  let capturedPrompt = '';
  let capturedInput:
    | {
        chapters: Array<{
          chapterIndex: number;
          title: string;
          ownPageCount: number;
          hasChildren: boolean;
          opening: string;
        }>;
      }
    | undefined;
  setClassifyResponder((prompt) => {
    capturedPrompt = prompt;
    capturedInput = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as NonNullable<
      typeof capturedInput
    >;
    return {
      sections: capturedInput.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: chapter.title.startsWith('第一部分') ? 'front_matter' : 'content',
        confidence: 0.92,
      })),
    };
  });
  const pdf = buildValidPdfFixture({
    outlines: [
      {
        title: '第一部分 认知革命',
        pageNumber: 1,
        children: [{ title: '第一章 人类', pageNumber: 2 }],
      },
      {
        title: '第二部分 农业革命',
        pageNumber: 5,
        children: [{ title: '第二章 农业', pageNumber: 5 }],
      },
    ],
    pages: [
      {
        lines: [
          { text: '第一部分 认知革命', y: 720 },
          { text: '约7万年前，智人开始创造更复杂的结构。', y: 700 },
        ],
      },
      {
        lines: pageOneLines,
      },
      {
        lines: [
          { text: secondPageMarker, y: 720 },
          { text: sourceText, y: 700 },
        ],
      },
      {
        lines: [
          { text: thirdPageMarker, y: 720 },
          { text: sourceText, y: 700 },
        ],
      },
      {
        lines: [
          { text: '第二章 农业', y: 720 },
          { text: sourceText, y: 700 },
        ],
      },
    ],
  });
  const bookId = await upload(pdf);
  await finishPrep(bookId);

  expect(capturedPrompt).toContain('ownPageCount');
  expect(capturedPrompt).toContain('hasChildren');
  expect(capturedPrompt).toContain('front_matter');
  expect(capturedInput).toBeDefined();
  const byTitle = new Map(
    capturedInput!.chapters.map((chapter) => [chapter.title, chapter]),
  );
  expect(byTitle.get('第一部分 认知革命')).toMatchObject({
    ownPageCount: 1,
    hasChildren: true,
  });
  expect(byTitle.get('第一章 人类')).toMatchObject({
    ownPageCount: 3,
    hasChildren: false,
  });
  const chapterOneOpening = byTitle.get('第一章 人类')!.opening;
  expect(chapterOneOpening.length).toBeGreaterThan(300);
  expect(chapterOneOpening).toContain(secondPageMarker);
  expect(chapterOneOpening).not.toContain(thirdPageMarker);
  expect(byTitle.get('第二部分 农业革命')).toMatchObject({
    ownPageCount: 0,
    hasChildren: true,
    opening: '',
  });

  const rows = chapters(db, bookId);
  expect(rows[0]).toMatchObject({
    title: '第一部分 认知革命',
    section_kind: 'front_matter',
    kind_source: 'ai',
    kind_disagreement: 0,
    prep_start_physical_page: 1,
    prep_end_physical_page: 1,
  });
  const preparedTitles = (
    db
      .prepare(
        `SELECT ch.title FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId) as Array<{ title: string }>
  ).map((row) => row.title);
  expect(preparedTitles).toEqual(['第一章 人类', '第二章 农业']);
  expect(
    requests
      .filter((entry) => !entry.prompt.includes('Task section-classify'))
      .some((entry) => entry.prompt.includes('Chapter: 第一部分 认知革命')),
  ).toBe(false);
  const graphResponse = await request(`/v1/books/${bookId}/graph`);
  expect(graphResponse.status).toBe(200);
  const graph = (await graphResponse.json()) as {
    chapters: Array<{ title: string }>;
  };
  expect(graph.chapters.map((chapter) => chapter.title)).not.toContain(
    '第一部分 认知革命',
  );
});

it('classifies a single-page part divider as front_matter via local heuristic without outbound consent or on AI failure', async () => {
  const { db, requests, upload, finishPrep, setClassifyTransportFailure } =
    await setup();
  const dividerPdf = buildValidPdfFixture({
    outlines: [
      {
        title: '第一部分 认知革命',
        pageNumber: 1,
        children: [{ title: '第一章 认知革命', pageNumber: 2 }],
      },
      {
        title: '第二部分 农业革命',
        pageNumber: 3,
        children: [{ title: '第二章 农业革命', pageNumber: 4 }],
      },
    ],
    pages: [
      { lines: [{ text: '第一部分\n认知革命', y: 720 }] },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: '第二部分\n农业革命\n图2 麦田', y: 720 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });

  // Path 1: outbound disabled
  const offlineBookId = await upload(
    dividerPdf,
    'readingMode=cognitive&allowOutboundContent=false',
    'OfflineDivider.pdf',
  );
  expect(requests).toHaveLength(0);
  expect(
    chapters(db, offlineBookId).map((row) => ({
      title: row.title,
      section_kind: row.section_kind,
      kind_source: row.kind_source,
    })),
  ).toEqual([
    {
      title: '第一部分 认知革命',
      section_kind: 'front_matter',
      kind_source: 'rule',
    },
    {
      title: '第一章 认知革命',
      section_kind: 'content',
      kind_source: 'rule',
    },
    {
      title: '第二部分 农业革命',
      section_kind: 'front_matter',
      kind_source: 'rule',
    },
    {
      title: '第二章 农业革命',
      section_kind: 'content',
      kind_source: 'rule',
    },
  ]);

  // Path 2: outbound enabled but AI review transport fails
  const failedDividerPdf = buildValidPdfFixture({
    outlines: [
      {
        title: '第一部分 认知革命',
        pageNumber: 1,
        children: [{ title: '第一章 认知革命', pageNumber: 2 }],
      },
      {
        title: '第二部分 农业革命',
        pageNumber: 3,
        children: [{ title: '第二章 农业革命', pageNumber: 4 }],
      },
    ],
    pages: [
      { lines: [{ text: '第一部分\n认知革命（二版）', y: 720 }] },
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: '第二部分\n农业革命\n图2 麦田', y: 720 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });
  setClassifyTransportFailure(true);
  const failedAiBookId = await upload(
    failedDividerPdf,
    'readingMode=cognitive&allowOutboundContent=true',
    'FailedAiDivider.pdf',
  );
  await finishPrep(failedAiBookId);
  expect(
    chapters(db, failedAiBookId).map((row) => ({
      title: row.title,
      section_kind: row.section_kind,
      kind_source: row.kind_source,
    })),
  ).toEqual([
    {
      title: '第一部分 认知革命',
      section_kind: 'front_matter',
      kind_source: 'rule',
    },
    {
      title: '第一章 认知革命',
      section_kind: 'content',
      kind_source: 'rule',
    },
    {
      title: '第二部分 农业革命',
      section_kind: 'front_matter',
      kind_source: 'rule',
    },
    {
      title: '第二章 农业革命',
      section_kind: 'content',
      kind_source: 'rule',
    },
  ]);
  const preparedTitles = (
    db
      .prepare(
        `SELECT ch.title FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(failedAiBookId) as Array<{ title: string }>
  ).map((row) => row.title);
  expect(preparedTitles).toEqual(['第一章 认知革命', '第二章 农业革命']);
});

it('automatically batches long books for AI section review and preserves rule fallback if one batch fails', async () => {
  const { db, requests, upload, setClassifyResponder } = await setup();
  // 45 chapters (> 40 per batch) with a part divider in batch 2
  const outlines: Array<{
    title: string;
    pageNumber: number;
    children?: Array<{ title: string; pageNumber: number }>;
  }> = [];
  const pages: Array<{ lines: Array<{ text: string; y: number }> }> = [];
  for (let i = 1; i <= 42; i += 1) {
    outlines.push({ title: `Chapter ${i}`, pageNumber: i });
    pages.push({ lines: [{ text: `${sourceText} Body ${i}.`, y: 700 }] });
  }
  outlines.push({
    title: 'Part Final',
    pageNumber: 43,
    children: [
      { title: 'Chapter 43', pageNumber: 44 },
      { title: 'Chapter 44', pageNumber: 45 },
    ],
  });
  pages.push({ lines: [{ text: 'Part Final', y: 720 }] });
  pages.push({ lines: [{ text: `${sourceText} Body 43.`, y: 700 }] });
  pages.push({ lines: [{ text: `${sourceText} Body 44.`, y: 700 }] });
  const longPdf = buildValidPdfFixture({ outlines, pages });

  let failSecondBatch = false;
  const batchesSeen: number[][] = [];
  setClassifyResponder((prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      batchIndex?: number;
      batchCount?: number;
      chapters: Array<{ chapterIndex: number; title: string }>;
    };
    batchesSeen.push(input.chapters.map((chapter) => chapter.chapterIndex));
    if (failSecondBatch && (input.batchIndex ?? 1) === 2) {
      return 'malformed json for batch 2';
    }
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: chapter.title === 'Part Final' ? 'front_matter' : 'content',
        confidence: 0.9,
      })),
    };
  });

  // All batches succeed
  const allOkBookId = await upload(
    longPdf,
    'readingMode=reflective&allowOutboundContent=true',
    'LongBookAllOk.pdf',
  );
  expect(batchesSeen.length).toBeGreaterThanOrEqual(2);
  expect(batchesSeen.flat()).toEqual(
    Array.from({ length: 45 }, (_, index) => index),
  );
  const allOkRows = chapters(db, allOkBookId);
  expect(allOkRows).toHaveLength(45);
  expect(allOkRows.every((row) => row.kind_source === 'ai')).toBe(true);
  expect(allOkRows[42]).toMatchObject({
    title: 'Part Final',
    section_kind: 'front_matter',
    kind_source: 'ai',
  });

  // Batch 2 fails -> batch 1 keeps AI verdicts, batch 2 falls back to rules (including part-divider heuristic)
  failSecondBatch = true;
  const longPdfSecond = buildValidPdfFixture({
    outlines,
    pages: pages.map((page, index) =>
      index === 0
        ? { lines: [{ text: `${sourceText} Body 1 edition 2.`, y: 700 }] }
        : page,
    ),
  });
  const classifyCountBefore = requests.filter((entry) =>
    entry.prompt.includes('Task section-classify'),
  ).length;
  const partialBookId = await upload(
    longPdfSecond,
    'readingMode=reflective&allowOutboundContent=true',
    'LongBookPartial.pdf',
  );
  const classifyCountAfter = requests.filter((entry) =>
    entry.prompt.includes('Task section-classify'),
  ).length;
  expect(classifyCountAfter - classifyCountBefore).toBeGreaterThanOrEqual(2);
  const partialRows = chapters(db, partialBookId);
  expect(partialRows[0]).toMatchObject({
    title: 'Chapter 1',
    section_kind: 'content',
    kind_source: 'ai',
  });
  expect(partialRows[42]).toMatchObject({
    title: 'Part Final',
    section_kind: 'front_matter',
    kind_source: 'rule',
  });
  expect(partialRows[43]).toMatchObject({
    title: 'Chapter 43',
    section_kind: 'content',
    kind_source: 'rule',
  });
});

it('infers hierarchy for flat OCR outlines so containers are never prepped twice and 1-page chapter dividers become front_matter', async () => {
  const { db, requests, upload, finishPrep, setClassifyResponder } =
    await setup();
  let capturedInput:
    | {
        chapters: Array<{
          chapterIndex: number;
          title: string;
          ownPageCount: number;
          hasChildren: boolean;
          opening: string;
        }>;
      }
    | undefined;
  setClassifyResponder((prompt) => {
    capturedInput = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as NonNullable<
      typeof capturedInput
    >;
    const kinds: Record<string, string> = {
      封面: 'front_matter',
      '第二章 意识：摆脱痛苦的途径': 'front_matter',
      后记: 'back_matter',
    };
    return {
      sections: capturedInput.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind: kinds[chapter.title] ?? 'content',
        confidence: 0.9,
      })),
    };
  });

  const flatPdf = buildValidPdfFixture({
    outlines: [
      { title: '封面', pageNumber: 1 },
      { title: '第一章 你不等于你的大脑', pageNumber: 2 },
      { title: '开悟的最大障碍', pageNumber: 2 },
      { title: '第二章 意识：摆脱痛苦的途径', pageNumber: 4 },
      { title: '别在当下制造更多的痛苦', pageNumber: 5 },
      { title: '后记', pageNumber: 6 },
    ],
    pages: [
      { lines: [{ text: '当下的力量', y: 720, fontSize: 24 }] },
      { lines: [{ text: `${sourceText} PAGE_TWO_CONTENT`, y: 700 }] },
      { lines: [{ text: `${sourceText} PAGE_THREE_CONTENT`, y: 700 }] },
      { lines: [{ text: '第二章 意识：摆脱痛苦的途径', y: 720 }] },
      { lines: [{ text: `${sourceText} PAGE_FIVE_CONTENT`, y: 700 }] },
      { lines: [{ text: '后记 结束语', y: 700 }] },
    ],
  });

  // Path 1: Offline / rules-only verifies 1-page low-text chapter divider becomes front_matter
  const offlineBookId = await upload(
    flatPdf,
    'readingMode=cognitive&allowOutboundContent=false',
    'PowerOfNowOffline.pdf',
  );
  const offlineRows = db
    .prepare(
      `SELECT title, level, section_kind, kind_source, prep_start_physical_page, prep_end_physical_page
       FROM book_chapters WHERE book_id=? ORDER BY chapter_index`,
    )
    .all(offlineBookId) as Array<{
    title: string;
    level: number;
    section_kind: string;
    kind_source: string;
    prep_start_physical_page: number | null;
    prep_end_physical_page: number | null;
  }>;
  expect(offlineRows).toEqual([
    {
      title: '封面',
      level: 1,
      section_kind: 'front_matter',
      kind_source: 'rule',
      prep_start_physical_page: 1,
      prep_end_physical_page: 1,
    },
    {
      title: '第一章 你不等于你的大脑',
      level: 1,
      section_kind: 'content',
      kind_source: 'rule',
      prep_start_physical_page: null,
      prep_end_physical_page: null,
    },
    {
      title: '开悟的最大障碍',
      level: 2,
      section_kind: 'content',
      kind_source: 'rule',
      prep_start_physical_page: 2,
      prep_end_physical_page: 3,
    },
    {
      title: '第二章 意识：摆脱痛苦的途径',
      level: 1,
      section_kind: 'front_matter',
      kind_source: 'rule',
      prep_start_physical_page: 4,
      prep_end_physical_page: 4,
    },
    {
      title: '别在当下制造更多的痛苦',
      level: 2,
      section_kind: 'content',
      kind_source: 'rule',
      prep_start_physical_page: 5,
      prep_end_physical_page: 5,
    },
    {
      title: '后记',
      level: 1,
      section_kind: 'content',
      kind_source: 'rule',
      prep_start_physical_page: 6,
      prep_end_physical_page: 6,
    },
  ]);

  // Path 2: Online AI review + full prep verifies zero duplicate prep of page 2
  const onlineFlatPdf = buildValidPdfFixture({
    outlines: [
      { title: '封面', pageNumber: 1 },
      { title: '第一章 你不等于你的大脑', pageNumber: 2 },
      { title: '开悟的最大障碍', pageNumber: 2 },
      { title: '第二章 意识：摆脱痛苦的途径', pageNumber: 4 },
      { title: '别在当下制造更多的痛苦', pageNumber: 5 },
      { title: '后记', pageNumber: 6 },
    ],
    pages: [
      { lines: [{ text: '当下的力量（珍藏版）', y: 720, fontSize: 24 }] },
      { lines: [{ text: `${sourceText} PAGE_TWO_CONTENT`, y: 700 }] },
      { lines: [{ text: `${sourceText} PAGE_THREE_CONTENT`, y: 700 }] },
      { lines: [{ text: '第二章 意识：摆脱痛苦的途径', y: 720 }] },
      { lines: [{ text: `${sourceText} PAGE_FIVE_CONTENT`, y: 700 }] },
      { lines: [{ text: '后记 结束语', y: 700 }] },
    ],
  });
  const bookId = await upload(
    onlineFlatPdf,
    'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
    'PowerOfNow.pdf',
  );
  await finishPrep(bookId);

  expect(capturedInput).toBeDefined();
  const byTitle = new Map(
    capturedInput!.chapters.map((chapter) => [chapter.title, chapter]),
  );
  expect(byTitle.get('第一章 你不等于你的大脑')).toMatchObject({
    hasChildren: true,
    ownPageCount: 0,
    opening: '',
  });
  expect(byTitle.get('第二章 意识：摆脱痛苦的途径')).toMatchObject({
    hasChildren: true,
    ownPageCount: 1,
  });

  const rows = db
    .prepare(
      `SELECT title, level, section_kind, kind_source, prep_start_physical_page, prep_end_physical_page
       FROM book_chapters WHERE book_id=? ORDER BY chapter_index`,
    )
    .all(bookId) as Array<{
    title: string;
    level: number;
    section_kind: string;
    kind_source: string;
    prep_start_physical_page: number | null;
    prep_end_physical_page: number | null;
  }>;
  expect(rows[1]).toMatchObject({
    title: '第一章 你不等于你的大脑',
    level: 1,
    section_kind: 'content',
    kind_source: 'ai',
    prep_start_physical_page: null,
    prep_end_physical_page: null,
  });
  expect(rows[2]).toMatchObject({
    title: '开悟的最大障碍',
    level: 2,
    section_kind: 'content',
    kind_source: 'ai',
    prep_start_physical_page: 2,
    prep_end_physical_page: 3,
  });
  expect(rows[3]).toMatchObject({
    title: '第二章 意识：摆脱痛苦的途径',
    level: 1,
    section_kind: 'front_matter',
    kind_source: 'ai',
    prep_start_physical_page: 4,
    prep_end_physical_page: 4,
  });

  const preparedTitles = (
    db
      .prepare(
        `SELECT ch.title FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId) as Array<{ title: string }>
  ).map((row) => row.title);
  expect(preparedTitles).toEqual(['开悟的最大障碍', '别在当下制造更多的痛苦']);

  const prepPrompts = requests
    .filter(
      (entry) =>
        !entry.prompt.includes('Task section-classify') &&
        !entry.prompt.includes('Task chapter-recognize') &&
        !entry.prompt.includes('Task cognitive-infer-archetype'),
    )
    .map((entry) => entry.prompt);
  expect(
    prepPrompts.some((prompt) =>
      prompt.includes('Chapter: 第一章 你不等于你的大脑'),
    ),
  ).toBe(false);
  expect(
    prepPrompts.some((prompt) =>
      prompt.includes('Chapter: 第二章 意识：摆脱痛苦的途径'),
    ),
  ).toBe(false);
  expect(
    prepPrompts.some((prompt) => prompt.includes('Chapter: 开悟的最大障碍')),
  ).toBe(true);
});
