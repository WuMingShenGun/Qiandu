import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createInitialFsrsCardState,
  scheduleFsrsReview,
  type BookDetailResponse,
  type BookGraphResponse,
  type BookLearningRecordsResponse,
  type BookPrepResponse,
  type ChapterSectionKindResponse,
  type PostReadingStateResponse,
  type ReviewQueueSummaryResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

type Responder = (prompt: string) => unknown | Promise<unknown>;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-section-kind-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const requests: { prompt: string; model: string }[] = [];
  let classifyResponder: Responder = (prompt) => {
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
  let prepResponder: Responder = (prompt) => prepAnswer(prompt);
  const stub = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as {
      model: string;
      messages: { content: string }[];
    };
    const prompt = parsed.messages[0]!.content;
    requests.push({ prompt, model: parsed.model });
    const answer = prompt.includes('Task section-classify')
      ? await classifyResponder(prompt)
      : await prepResponder(prompt);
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
      body: body === undefined ? undefined : JSON.stringify(body),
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
    ['standard-model', 'standard'],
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
  ) {
    const response = await fetch(`${url}/v1/books?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': 'Synthetic.pdf',
      },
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
  function setClassifyResponder(responder: Responder) {
    classifyResponder = responder;
  }
  function setPrepResponder(responder: Responder) {
    prepResponder = responder;
  }
  return {
    db,
    requests,
    request,
    upload,
    inspect,
    finishPrep,
    setClassifyResponder,
    setPrepResponder,
  };
}

function sectionKindBookPdf() {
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
      { title: '附录', pageNumber: 9 },
      { title: '致谢', pageNumber: 10 },
      { title: '索引', pageNumber: 11 },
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
      { lines: [{ text: sourceText, y: 700 }] },
      {
        lines: [
          { text: 'Acknowledgements to readers.', y: 710 },
          { text: sourceText, y: 690 },
        ],
      },
      { lines: [{ text: 'Index entries A B C.', y: 700 }] },
    ],
  });
}

function setAiSectionKinds(responder: Responder) {
  return async (prompt: string) => {
    if (!prompt.includes('Task section-classify')) return responder(prompt);
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: { chapterIndex: number; title: string }[];
    };
    const kinds: Record<string, string> = {
      封面: 'front_matter',
      版权: 'front_matter',
      目录: 'toc',
      附录: 'back_matter',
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
  };
}

async function bookDetail(
  request: (path: string, method?: string, body?: unknown) => Promise<Response>,
  bookId: string,
) {
  const response = await request(`/v1/books/${bookId}`);
  expect(response.status).toBe(200);
  return (await response.json()) as BookDetailResponse;
}

it('derives exclusion from non-content chapters, preserves FSRS state, and restores through a chapter rerun', async () => {
  const {
    db,
    requests,
    request,
    upload,
    inspect,
    finishPrep,
    setClassifyResponder,
  } = await setup();
  setClassifyResponder(setAiSectionKinds(() => ({})));
  const bookId = await upload(sectionKindBookPdf());
  const prep = await finishPrep(bookId);
  expect(prep.prepStatus).toBe('completed');

  const detail = await bookDetail(request, bookId);
  const byTitle = new Map(
    detail.chapters.map((chapter) => [chapter.title, chapter]),
  );
  expect(
    detail.chapters.map((chapter) => ({
      title: chapter.title,
      sectionKind: chapter.sectionKind,
      kindSource: chapter.kindSource,
      kindDisagreement: chapter.kindDisagreement,
      prepStart: chapter.prepStartPhysicalPage,
      prepEnd: chapter.prepEndPhysicalPage,
    })),
  ).toEqual([
    {
      title: '封面',
      sectionKind: 'front_matter',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 1,
      prepEnd: 1,
    },
    {
      title: '版权',
      sectionKind: 'front_matter',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 2,
      prepEnd: 2,
    },
    {
      title: '目录',
      sectionKind: 'toc',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 3,
      prepEnd: 3,
    },
    {
      title: '第一部分 认知革命',
      sectionKind: 'content',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 4,
      prepEnd: 4,
    },
    {
      title: '第一章 认知革命',
      sectionKind: 'content',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 5,
      prepEnd: 6,
    },
    {
      title: '第二章 农业革命',
      sectionKind: 'content',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 7,
      prepEnd: 8,
    },
    {
      title: '附录',
      sectionKind: 'back_matter',
      kindSource: 'ai',
      kindDisagreement: true,
      prepStart: 9,
      prepEnd: 9,
    },
    {
      title: '致谢',
      sectionKind: 'back_matter',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 10,
      prepEnd: 10,
    },
    {
      title: '索引',
      sectionKind: 'back_matter',
      kindSource: 'ai',
      kindDisagreement: false,
      prepStart: 11,
      prepEnd: 11,
    },
  ]);
  const ch1 = byTitle.get('第一章 认知革命')!;
  const ch2 = byTitle.get('第二章 农业革命')!;
  const firstChapterObjects = db
    .prepare(
      `SELECT id FROM knowledge_objects WHERE book_id=? AND chapter_id=? AND is_orphaned=0 AND status!='disabled' ORDER BY chapter_seq,id`,
    )
    .all(bookId, ch1.id) as Array<{ id: string }>;
  const secondChapterObjects = db
    .prepare(
      `SELECT id FROM knowledge_objects WHERE book_id=? AND chapter_id=? AND is_orphaned=0 AND status!='disabled' ORDER BY chapter_seq,id`,
    )
    .all(bookId, ch2.id) as Array<{ id: string }>;
  expect(firstChapterObjects.length).toBeGreaterThan(0);
  expect(secondChapterObjects.length).toBeGreaterThan(0);
  const firstObjectId = firstChapterObjects[0]!.id;
  const secondObjectId = secondChapterObjects[0]!.id;

  const past = '2026-12-01T12:00:00.000Z';
  function seedScheduled(objectId: string, itemId: string) {
    const { after } = scheduleFsrsReview({
      state: createInitialFsrsCardState(past),
      rating: 'again',
      targetRetention: 0.8,
      nowIso: past,
    });
    db.prepare(
      `UPDATE knowledge_objects SET status='scheduled' WHERE id=? AND book_id=?`,
    ).run(objectId, bookId);
    db.prepare(
      `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,admitted_local_day,first_reviewed_at,last_judged_local_day,created_at,updated_at)
       VALUES (?,?,?,?,?,'missed','again','2026-12-01',?,'2026-12-01',?,?)`,
    ).run(
      itemId,
      bookId,
      objectId,
      JSON.stringify(after),
      after.due,
      past,
      past,
      past,
    );
  }
  seedScheduled(firstObjectId, 'review-first');
  seedScheduled(secondObjectId, 'review-second');
  const storedFsrs = () =>
    db
      .prepare(
        `SELECT knowledge_object_id AS objectId,fsrs_state_json AS state,due_at AS dueAt,last_verdict AS lastVerdict,last_rating AS lastRating,updated_at AS updatedAt
         FROM review_items WHERE book_id=? ORDER BY knowledge_object_id`,
      )
      .all(bookId);
  const fsrsBefore = storedFsrs();

  const graph = async () => {
    const response = await request(`/v1/books/${bookId}/graph`);
    expect(response.status).toBe(200);
    return (await response.json()) as BookGraphResponse;
  };
  const reviewSummary = async () => {
    const response = await request('/v1/review/summary');
    expect(response.status).toBe(200);
    return (await response.json()) as ReviewQueueSummaryResponse;
  };
  const learningRecords = async () => {
    const response = await request(`/v1/books/${bookId}/learning-records`);
    expect(response.status).toBe(200);
    return (await response.json()) as BookLearningRecordsResponse;
  };

  const postReading = async (chapterId: string) => {
    const response = await request(
      `/v1/books/${bookId}/chapters/${chapterId}/post-reading`,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as PostReadingStateResponse;
  };
  const graphBeforeCrossReference = await graph();
  const crossReferencedCluster = graphBeforeCrossReference.clusters.find(
    (cluster) => cluster.childObjectIds.includes(secondObjectId),
  )!;
  if (!crossReferencedCluster.childObjectIds.includes(firstObjectId))
    db.prepare(
      `UPDATE argument_clusters SET child_object_ids_json=json_insert(child_object_ids_json,'$[#]',?) WHERE id=?`,
    ).run(firstObjectId, crossReferencedCluster.id);
  if (
    !crossReferencedCluster.childSnapshots.some(
      (point) => point.id === firstObjectId,
    )
  ) {
    const firstObject = db
      .prepare(
        `SELECT id,statement,object_type AS objectType,anchors_json AS anchorsJson,state_version AS stateVersion
         FROM knowledge_objects WHERE id=?`,
      )
      .get(firstObjectId) as {
      readonly id: string;
      readonly statement: string;
      readonly objectType: string;
      readonly anchorsJson: string;
      readonly stateVersion: number;
    };
    db.prepare(
      `UPDATE argument_clusters SET child_snapshots_json=json_insert(child_snapshots_json,'$[#]',json(?)) WHERE id=?`,
    ).run(
      JSON.stringify({
        id: firstObject.id,
        statement: firstObject.statement,
        objectType: firstObject.objectType,
        anchors: JSON.parse(firstObject.anchorsJson),
        stateVersion: firstObject.stateVersion,
      }),
      crossReferencedCluster.id,
    );
  }
  const initialGraph = await graph();
  expect(initialGraph.objects.map((object) => object.id)).toEqual(
    expect.arrayContaining([firstObjectId, secondObjectId]),
  );
  expect(
    initialGraph.clusters.some((cluster) => cluster.chapterId === ch1.id),
  ).toBe(true);
  const initialSecondCluster = initialGraph.clusters.find(
    (cluster) => cluster.id === crossReferencedCluster.id,
  )!;
  expect(initialSecondCluster.childObjectIds).toContain(firstObjectId);
  expect(
    initialSecondCluster.childSnapshots.some(
      (point) => point.id === firstObjectId,
    ),
  ).toBe(true);
  expect(initialSecondCluster.coverage).toBeCloseTo(
    2 / initialSecondCluster.childObjectIds.length,
  );
  const initialPostCluster = (
    await postReading(ch2.id)
  ).consolidation.clusters.find(
    (cluster) => cluster.clusterId === crossReferencedCluster.id,
  )!;
  expect(initialPostCluster).toMatchObject({
    totalObjects: initialSecondCluster.childObjectIds.length,
    evaluatedObjects: 2,
  });
  const initialSummary = await reviewSummary();
  expect(initialSummary.dueCount).toBe(2);
  expect(initialSummary.groupCount).toBeGreaterThanOrEqual(1);
  const initialRecords = await learningRecords();
  expect(
    initialRecords.weakPoints.map((point) => point.objectId).sort(),
  ).toEqual([firstObjectId, secondObjectId].sort());
  expect(initialRecords.summary.evaluatedCount).toBe(2);
  expect(initialRecords.summary.weakCount).toBe(2);
  const initialPrep = await inspect(bookId);
  const chapterOneObjectCount = (
    db
      .prepare(
        `SELECT count(*) AS n FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 AND status!='disabled'`,
      )
      .get(ch1.id) as { n: number }
  ).n;
  const initialDenominator = initialPrep.activeL2Denominator;

  const patchKind = async (chapterId: string, sectionKind: string) => {
    const response = await request(
      `/v1/books/${bookId}/chapters/${chapterId}/section-kind`,
      'PATCH',
      { sectionKind },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as ChapterSectionKindResponse;
  };

  const hidden = await patchKind(ch1.id, 'back_matter');
  expect(hidden.job).toBeNull();
  expect(hidden.chapter).toMatchObject({
    id: ch1.id,
    sectionKind: 'back_matter',
    kindSource: 'user',
    kindDisagreement: false,
  });
  expect(
    db
      .prepare(
        'SELECT section_kind,kind_source,kind_disagreement FROM book_chapters WHERE id=? AND book_id=?',
      )
      .get(ch1.id, bookId),
  ).toEqual({
    section_kind: 'back_matter',
    kind_source: 'user',
    kind_disagreement: 0,
  });
  expect(
    (await bookDetail(request, bookId)).chapters.find((c) => c.id === ch1.id),
  ).toMatchObject({
    sectionKind: 'back_matter',
    kindSource: 'user',
    kindDisagreement: false,
  });

  const hiddenGraph = await graph();
  expect(
    hiddenGraph.chapters.some((chapter) => chapter.chapterId === ch1.id),
  ).toBe(false);
  expect(
    hiddenGraph.objects.some((object) => object.chapterId === ch1.id),
  ).toBe(false);
  expect(
    hiddenGraph.clusters.some((cluster) => cluster.chapterId === ch1.id),
  ).toBe(false);
  const hiddenSecondCluster = hiddenGraph.clusters.find(
    (cluster) => cluster.id === crossReferencedCluster.id,
  )!;
  expect(hiddenSecondCluster.childObjectIds).not.toContain(firstObjectId);
  expect(
    hiddenSecondCluster.childSnapshots.some(
      (point) => point.id === firstObjectId,
    ),
  ).toBe(false);
  expect(hiddenSecondCluster.stale).toBe(false);
  expect(hiddenSecondCluster.coverage).toBeCloseTo(
    1 / hiddenSecondCluster.childObjectIds.length,
  );
  const hiddenPostCluster = (
    await postReading(ch2.id)
  ).consolidation.clusters.find(
    (cluster) => cluster.clusterId === crossReferencedCluster.id,
  )!;
  expect(hiddenPostCluster).toMatchObject({
    totalObjects: hiddenSecondCluster.childObjectIds.length,
    evaluatedObjects: 1,
  });
  const hiddenIds = new Set([
    ...firstChapterObjects.map((object) => object.id),
    ...initialGraph.clusters
      .filter((cluster) => cluster.chapterId === ch1.id)
      .map((cluster) => cluster.id),
  ]);
  expect(
    hiddenGraph.edges.some(
      (edge) => hiddenIds.has(edge.sourceId) || hiddenIds.has(edge.targetId),
    ),
  ).toBe(false);
  expect(hiddenGraph.objects.map((object) => object.id)).toContain(
    secondObjectId,
  );

  expect((await reviewSummary()).dueCount).toBe(1);
  expect(storedFsrs()).toEqual(fsrsBefore);
  const hiddenRecords = await learningRecords();
  expect(hiddenRecords.weakPoints.map((point) => point.objectId)).toEqual([
    secondObjectId,
  ]);
  expect(hiddenRecords.summary.evaluatedCount).toBe(1);
  expect(hiddenRecords.summary.weakCount).toBe(1);
  const hiddenPrep = await inspect(bookId);
  expect(hiddenPrep.activeL2Denominator).toBe(
    initialDenominator - chapterOneObjectCount,
  );
  expect(
    hiddenPrep.chapters.find((chapter) => chapter.chapterId === ch1.id),
  ).toMatchObject({
    sectionKind: 'back_matter',
    kindSource: 'user',
    kindDisagreement: false,
    preparedAt: null,
    qaLanguageUsed: null,
    evaluatedObjectCount: 0,
    staleClusterCount: 0,
    orphanedObjects: [],
    orphanedObjectCount: 0,
    chapterPrepState: {
      status: 'not_started',
      totalClusters: 0,
      usableClusters: 0,
      errorCode: null,
    },
    unitCount: 0,
    objectCount: 0,
    clusterCount: 0,
    questionCount: 0,
  });

  const requestIndex = requests.length;
  const restored = await patchKind(ch1.id, 'content');
  expect(restored.chapter).toMatchObject({
    id: ch1.id,
    sectionKind: 'content',
    kindSource: 'user',
    kindDisagreement: false,
  });
  expect(restored.job).not.toBeNull();
  const restoredJobId = restored.job!.id;
  await finishPrep(bookId);
  const rerunPrompts = requests
    .slice(requestIndex)
    .map((entry) => entry.prompt);
  expect(
    rerunPrompts.some(
      (prompt) =>
        prompt.includes('Task prep-extract') &&
        prompt.includes('Chapter: 第一章 认知革命'),
    ),
  ).toBe(true);
  expect(
    rerunPrompts.some(
      (prompt) =>
        prompt.includes('Task prep-extract') &&
        prompt.includes('Chapter: 第二章 农业革命'),
    ),
  ).toBe(false);
  const restoredJob = db
    .prepare('SELECT id,status FROM async_jobs WHERE id=?')
    .get(restoredJobId) as { id: string; status: string };
  expect(restoredJob.status).toBe('succeeded');
  expect(storedFsrs()).toEqual(fsrsBefore);

  const restoredGraph = await graph();
  expect(
    restoredGraph.chapters.some((chapter) => chapter.chapterId === ch1.id),
  ).toBe(true);
  expect(restoredGraph.objects.map((object) => object.id)).toEqual(
    expect.arrayContaining([firstObjectId, secondObjectId]),
  );
  const restoredSecondCluster = restoredGraph.clusters.find(
    (cluster) => cluster.id === crossReferencedCluster.id,
  )!;
  expect(restoredSecondCluster.childObjectIds).toContain(firstObjectId);
  expect(
    restoredSecondCluster.childSnapshots.some(
      (point) => point.id === firstObjectId,
    ),
  ).toBe(true);
  expect(restoredSecondCluster.stale).toBe(false);
  expect(restoredSecondCluster.coverage).toBeCloseTo(
    2 / restoredSecondCluster.childObjectIds.length,
  );
  const restoredPostCluster = (
    await postReading(ch2.id)
  ).consolidation.clusters.find(
    (cluster) => cluster.clusterId === crossReferencedCluster.id,
  )!;
  expect(restoredPostCluster).toMatchObject({
    totalObjects: restoredSecondCluster.childObjectIds.length,
    evaluatedObjects: 2,
  });
  expect(
    restoredGraph.clusters.some((cluster) => cluster.chapterId === ch1.id),
  ).toBe(true);
  expect((await reviewSummary()).dueCount).toBe(2);
  const restoredRecords = await learningRecords();
  expect(
    restoredRecords.weakPoints.map((point) => point.objectId).sort(),
  ).toEqual([firstObjectId, secondObjectId].sort());
  expect(restoredRecords.summary.evaluatedCount).toBe(2);
  expect(restoredRecords.summary.weakCount).toBe(2);
  expect((await inspect(bookId)).activeL2Denominator).toBe(initialDenominator);

  const ackId = byTitle.get('致谢')!.id;
  const ackRequests = requests.length;
  const ackEnabled = await patchKind(ackId, 'content');
  expect(ackEnabled.job).not.toBeNull();
  const ackPrefAfter = await finishPrep(bookId);
  expect(ackPrefAfter.latestPrepJob?.status).toBe('succeeded');
  expect(
    requests
      .slice(ackRequests)
      .some((entry) => entry.prompt.includes('Chapter: 致谢')),
  ).toBe(true);
  const ackGraph = await graph();
  expect(ackGraph.objects.some((object) => object.chapterId === ackId)).toBe(
    true,
  );
});

it('keeps unauthorized books manually editable without enqueueing prep', async () => {
  const { db, requests, request, upload, inspect, setClassifyResponder } =
    await setup();
  setClassifyResponder(setAiSectionKinds(() => ({})));
  const pdf = buildValidPdfFixture({
    outlines: [
      { title: '第一章', pageNumber: 1 },
      { title: '致谢', pageNumber: 2 },
    ],
    pages: [
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });
  const bookId = await upload(
    pdf,
    'readingMode=cognitive&allowOutboundContent=false',
  );
  expect(requests).toHaveLength(0);
  const detail = await bookDetail(request, bookId);
  const first = detail.chapters[0]!;
  expect(first).toMatchObject({ sectionKind: 'content', kindSource: 'rule' });
  const patch = async (chapterId: string, body: unknown) =>
    request(
      `/v1/books/${bookId}/chapters/${chapterId}/section-kind`,
      'PATCH',
      body,
    );
  const hiddenResponse = await patch(first.id, { sectionKind: 'back_matter' });
  expect(hiddenResponse.status).toBe(200);
  const hidden = (await hiddenResponse.json()) as ChapterSectionKindResponse;
  expect(hidden.job).toBeNull();
  expect(hidden.chapter).toMatchObject({
    id: first.id,
    sectionKind: 'back_matter',
    kindSource: 'user',
    kindDisagreement: false,
  });
  const restoredResponse = await patch(first.id, { sectionKind: 'content' });
  expect(restoredResponse.status).toBe(200);
  const restored =
    (await restoredResponse.json()) as ChapterSectionKindResponse;
  expect(restored.job).toBeNull();
  expect(restored.chapter).toMatchObject({
    id: first.id,
    sectionKind: 'content',
    kindSource: 'user',
    kindDisagreement: false,
  });
  expect(requests).toHaveLength(0);
  expect((await inspect(bookId)).latestPrepJob).toBeNull();
  expect(
    db
      .prepare('SELECT section_kind,kind_source FROM book_chapters WHERE id=?')
      .get(first.id),
  ).toEqual({ section_kind: 'content', kind_source: 'user' });

  expect((await patch(first.id, { sectionKind: 'invalid' })).status).toBe(400);
  expect(
    (await patch(first.id, { sectionKind: 'content', extra: true })).status,
  ).toBe(400);
  expect(
    (
      await request(
        `/v1/books/${bookId}/chapters/missing/section-kind`,
        'PATCH',
        { sectionKind: 'content' },
      )
    ).status,
  ).toBe(404);
});

it('cancels in-progress chapter prep when the chapter is switched to non-content', async () => {
  const {
    db,
    request,
    upload,
    inspect,
    finishPrep,
    setClassifyResponder,
    setPrepResponder,
  } = await setup();
  setClassifyResponder(setAiSectionKinds(() => ({})));
  const pdf = buildValidPdfFixture({
    outlines: [
      { title: '第一章', pageNumber: 1 },
      { title: '致谢', pageNumber: 2 },
    ],
    pages: [
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });
  const bookId = await upload(pdf);
  await finishPrep(bookId);
  const detail = await bookDetail(request, bookId);
  const firstChapter = detail.chapters.find(
    (chapter) => chapter.title === '第一章',
  )!;
  const ackChapter = detail.chapters.find(
    (chapter) => chapter.title === '致谢',
  )!;
  expect(firstChapter.sectionKind).toBe('content');
  expect(ackChapter.sectionKind).toBe('back_matter');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let blocked = false;
  setPrepResponder(async (prompt) => {
    if (
      prompt.includes('Task prep-extract') &&
      prompt.includes('Chapter: 致谢')
    ) {
      blocked = true;
      await gate;
    }
    return prepAnswer(prompt);
  });
  const patch = (chapterId: string, sectionKind: string) =>
    request(`/v1/books/${bookId}/chapters/${chapterId}/section-kind`, 'PATCH', {
      sectionKind,
    });

  const enabling = await patch(ackChapter.id, 'content');
  expect(enabling.status).toBe(200);
  const enablingBody = (await enabling.json()) as ChapterSectionKindResponse;
  expect(enablingBody.job).not.toBeNull();
  const jobId = enablingBody.job!.id;
  await vi.waitFor(() => expect(blocked).toBe(true));

  const canceling = await patch(ackChapter.id, 'back_matter');
  expect(canceling.status).toBe(200);
  const cancelingBody = (await canceling.json()) as ChapterSectionKindResponse;
  expect(cancelingBody.chapter).toMatchObject({
    id: ackChapter.id,
    sectionKind: 'back_matter',
    kindSource: 'user',
  });
  expect(cancelingBody.job).toMatchObject({ id: jobId, status: 'canceled' });
  expect(
    db.prepare('SELECT status FROM async_jobs WHERE id=?').get(jobId),
  ).toEqual({ status: 'canceled' });
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get(ackChapter.id),
  ).toEqual({ status: 'not_started' });
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(
    db.prepare('SELECT status FROM async_jobs WHERE id=?').get(jobId),
  ).toEqual({ status: 'canceled' });
  const hidden = await inspect(bookId);
  expect(
    hidden.chapters.find((chapter) => chapter.chapterId === ackChapter.id),
  ).toMatchObject({ sectionKind: 'back_matter', kindSource: 'user' });
});

it('restarts a running whole-book prep job without the chapter switched to non-content', async () => {
  const {
    db,
    request,
    upload,
    inspect,
    setClassifyResponder,
    setPrepResponder,
  } = await setup();
  setClassifyResponder(setAiSectionKinds(() => ({})));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let blocked = false;
  setPrepResponder(async (prompt) => {
    if (
      prompt.includes('Task prep-extract') &&
      prompt.includes('Chapter: 第二章')
    ) {
      blocked = true;
      await gate;
    }
    return prepAnswer(prompt);
  });
  const pdf = buildValidPdfFixture({
    outlines: [
      { title: '第一章', pageNumber: 1 },
      { title: '第二章', pageNumber: 2 },
    ],
    pages: [
      { lines: [{ text: sourceText, y: 700 }] },
      { lines: [{ text: sourceText, y: 700 }] },
    ],
  });
  const bookId = await upload(pdf);
  await vi.waitFor(() => expect(blocked).toBe(true));
  const detail = await bookDetail(request, bookId);
  const firstChapter = detail.chapters.find(
    (chapter) => chapter.title === '第一章',
  )!;
  const secondChapter = detail.chapters.find(
    (chapter) => chapter.title === '第二章',
  )!;
  expect(firstChapter.sectionKind).toBe('content');
  expect(secondChapter.sectionKind).toBe('content');
  const running = await inspect(bookId);
  const jobId = running.latestPrepJob!.id;
  expect(running.latestPrepJob?.status).toBe('running');
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get(secondChapter.id),
  ).toEqual({ status: 'extracting' });

  const patching = await request(
    `/v1/books/${bookId}/chapters/${secondChapter.id}/section-kind`,
    'PATCH',
    { sectionKind: 'back_matter' },
  );
  expect(patching.status).toBe(200);
  const body = (await patching.json()) as ChapterSectionKindResponse;
  expect(body.chapter).toMatchObject({
    id: secondChapter.id,
    sectionKind: 'back_matter',
    kindSource: 'user',
  });
  expect(body.job).toMatchObject({ id: jobId, status: 'queued' });

  release();
  await vi.waitFor(
    async () => {
      const snapshot = await inspect(bookId);
      expect(snapshot.latestPrepJob?.id).toBe(jobId);
      expect(snapshot.latestPrepJob?.status).toBe('succeeded');
    },
    { timeout: 5_000 },
  );
  const finished = await inspect(bookId);
  expect(finished.prepStatus).toBe('completed');
  expect(
    finished.chapters.find((chapter) => chapter.chapterId === firstChapter.id)
      ?.chapterPrepState.status,
  ).toBe('ready');
  expect(
    finished.chapters.find((chapter) => chapter.chapterId === secondChapter.id),
  ).toMatchObject({
    sectionKind: 'back_matter',
    chapterPrepState: { status: 'not_started' },
    objectCount: 0,
    clusterCount: 0,
  });
  expect(
    db
      .prepare('SELECT count(*) AS n FROM knowledge_objects WHERE chapter_id=?')
      .get(secondChapter.id)?.n,
  ).toBe(0);
  const graphResponse = await request(`/v1/books/${bookId}/graph`);
  expect(graphResponse.status).toBe(200);
  const graph = (await graphResponse.json()) as BookGraphResponse;
  expect(graph.objects.map((object) => object.chapterId)).toContain(
    firstChapter.id,
  );
  expect(graph.objects.map((object) => object.chapterId)).not.toContain(
    secondChapter.id,
  );
});
