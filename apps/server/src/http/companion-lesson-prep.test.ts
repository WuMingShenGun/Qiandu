import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import {
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  createManualClock,
  type BookPrepResponse,
  type CompanionThreadResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { createQianduServer } from './server.ts';

const NOW = '2026-12-29T00:00:00.000Z';
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function inputOf(prompt: string): Record<string, unknown> {
  const raw = prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!;
  return JSON.parse(raw) as Record<string, unknown>;
}

interface LessonClusterInput {
  readonly clusterKey: string;
  readonly claim: string;
  readonly unitIds: readonly string[];
  readonly anchors: readonly {
    readonly physicalPage: number;
    readonly quote: string;
  }[];
}

function lessonDraftFor(
  input: Record<string, unknown>,
  teaserPrefix = '先别翻页：这里为什么会出现反直觉的结果？',
): Record<string, unknown> {
  const clusters = input.orderedClusters as readonly LessonClusterInput[];
  const readingUnits = input.readingUnits as readonly {
    readonly unitId: string;
    readonly startAnchor: {
      readonly physicalPage: number;
      readonly quote: string;
    };
  }[];
  const firstAnchor = clusters[0]?.anchors[0] ?? {
    physicalPage: 1,
    quote: sourceText,
  };
  const fallbackQuote = readingUnits[0]?.startAnchor.quote ?? firstAnchor.quote;
  return {
    contradictionMap: {
      coreQuestion: '怎样让学过的东西真正留在长期记忆里？',
      targetMisconception: '读起来顺畅就说明已经掌握了。',
    },
    priorHook: {
      question: '要记住一段新材料，你平时更常怎么做？',
      options: [
        { key: 'A', label: '反复重读同一段' },
        { key: 'B', label: '合上书试着回想' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
    clusters: clusters.map((cluster, index) => ({
      clusterKey: cluster.clusterKey,
      teaser: `${teaserPrefix}${index + 1}`,
      dilemmaCase: {
        prompt: `合上书后，为什么有些内容隔几天还能脱口而出？请先凭直觉猜猜看。`,
        anchor: {
          physicalPage: firstAnchor.physicalPage,
          quote: fallbackQuote,
        },
        antiSpoilerCheckNote: '隐去了主动提取促成长期保持的机制。',
      },
      commonMisconceptions: ['以为读得顺就等于记得牢。'],
      boundaryStressTests: ['如果只在考前突击一次，这个说法还站得住吗？'],
      unitBeatGuides: cluster.unitIds.map((unitId) => ({
        unitId,
        focusHint: '留意每次尝试回想时脑中浮现的线索。',
        anchor: {
          physicalPage: firstAnchor.physicalPage,
          quote: fallbackQuote,
        },
      })),
    })),
  };
}

function qcOutputFor(
  input: Record<string, unknown>,
  options: {
    readonly dilemmaNoSpoiler?: (clusterKey: string, index: number) => boolean;
    readonly priorHookNoLeak?: boolean;
  } = {},
): Record<string, unknown> {
  const lessonDraft = input.lessonDraft as {
    readonly priorHook: unknown;
    readonly clusters: readonly { readonly clusterKey: string }[];
  };
  const clusters = lessonDraft.clusters;
  return {
    priorHookVerdict: lessonDraft.priorHook
      ? {
          answerableFromBook: true,
          noAnswerLeakage: options.priorHookNoLeak ?? true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason:
            options.priorHookNoLeak === false
              ? 'option leaks conclusion'
              : 'ok',
        }
      : null,
    clusterVerdicts: clusters.map((cluster, index) => ({
      clusterKey: cluster.clusterKey,
      answerableFromBook: true,
      noAnswerLeakage: true,
      dilemmaNoSpoiler:
        options.dilemmaNoSpoiler?.(cluster.clusterKey, index) ?? true,
      textAnswerable: true,
      reason:
        options.dilemmaNoSpoiler?.(cluster.clusterKey, index) === false
          ? 'dilemma prompt spoils the author conclusion'
          : 'ok',
    })),
  };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-lesson-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = createManualClock('2026-12-29T12:00:00.000Z');
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    clock,
    gateway: { maxRetries: 0 },
    purgeSweepIntervalMs: 0,
  });
  cleanup.push(() => server.stop());
  const { url } = await server.start();
  const db = server.getDatabase()!.db;
  function request(path: string, method = 'GET', body?: unknown) {
    return fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function stubModel(respond: (prompt: string) => unknown) {
    const prompts: string[] = [];
    const upstream = createServer(async (req, res) => {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as {
        readonly messages?: readonly { readonly content?: string }[];
      };
      const prompt = String(body.messages?.[0]?.content ?? '');
      prompts.push(prompt);
      if (prompt.includes('# Companion coach v1')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '先凭直觉猜猜看。' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      const answer = await respond(prompt);
      const content =
        typeof answer === 'string' ? answer : JSON.stringify(answer);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content }, finish_reason: 'stop' },
          ],
        }),
      );
    });
    await new Promise<void>((ready) => upstream.listen(0, '127.0.0.1', ready));
    cleanup.push(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const address = upstream.address();
    if (!address || typeof address === 'string')
      throw new Error('missing stub port');
    const registered = await request('/v1/providers', 'POST', {
      id: 'loop',
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'loop-secret',
    });
    expect(registered.status).toBe(201);
    const model = await request('/v1/models', 'POST', {
      providerId: 'loop',
      modelId: 'deep',
      tier: 'deep',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    });
    expect(model.status).toBe(201);
    const chatModel = await request('/v1/models', 'POST', {
      providerId: 'loop',
      modelId: 'chat',
      tier: 'standard',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    });
    expect(chatModel.status).toBe(201);
    return prompts;
  }
  async function upload(
    query = 'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
  ) {
    const bytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: sourceText, y: 700 }] }],
      outlines: [{ title: 'Topic 1', pageNumber: 1 }],
    });
    const response = await fetch(`${url}/v1/books?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': 'Recall.pdf',
      },
      body: Uint8Array.from(bytes),
    });
    expect(response.status).toBe(201);
    const { book, job } = (await response.json()) as UploadBookResponse;
    await waitJob(job!.id);
    return book.id;
  }
  async function waitJob(jobId: string) {
    const response = await request(`/v1/jobs/${jobId}/events`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('"status":"succeeded"');
  }
  async function finishPrep(bookId: string) {
    const first = (await (
      await request(`/v1/books/${bookId}/prep`)
    ).json()) as BookPrepResponse;
    expect(first.latestPrepJob).toBeTruthy();
    await waitJob(first.latestPrepJob!.id);
    return (await (
      await request(`/v1/books/${bookId}/prep`)
    ).json()) as BookPrepResponse;
  }
  return { server, db, url, request, stubModel, upload, waitJob, finishPrep };
}

function seedOldCognitiveBook(db: DatabaseSync) {
  const bookId = 'old-book';
  const chapterId = 'old-ch1';
  const unitId = 'old-u1';
  const clusterId = 'old-c1';
  const objects = [
    { id: 'old-o1', statement: '主动回忆能巩固记忆' },
    { id: 'old-o2', statement: '间隔提取能延长保持' },
    { id: 'old-o3', statement: '及时反馈能纠正错误' },
  ];
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,archetype_confirmed,reading_goal)
     VALUES (?, 'hash-old', '旧版备课书', 'old.pdf', 1, 'books/old-book/old.pdf', 'cognitive', 'undecided', 1, 1, 'readable', ?, ?, 'zh', 'zh', 'system_tech', 1, '验证无损升级')`,
  ).run(bookId, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES (?, ?, 0, '第一章 记忆提取', 1, 1, 1, '1', '1', 'outline', 1, ?, 'content', 1, 1, 1)`,
  ).run(chapterId, bookId, NOW);
  db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, 600, 800, ?)`,
  ).run(bookId, sourceText, sourceText.length, NOW);
  const anchor = {
    kind: 'quote' as const,
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: sourceText.length,
    quote: sourceText,
    contextBefore: '',
    contextAfter: '',
  };
  const primedMap = {
    schemaVer: 1,
    promptVersion: 'prep-questions.v5',
    generatedAt: NOW,
    questions: [
      {
        questionKey: 'legacy-q',
        stem: '怎样让学过的东西留下来？',
        whyItMatters: '旧版读前直觉。',
        evidenceAnchors: [anchor],
      },
    ],
    stance: {
      questionKey: 'legacy-stance',
      stem: '旧版读前的核心问题是什么？',
      options: [
        { key: 'A', label: '旧版选项甲' },
        { key: 'B', label: '旧版选项乙' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
  };
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,qa_language_used,total_clusters,usable_clusters,total_objects,pre_reading_map_json,prepared_at,updated_at)
     VALUES (?, ?, 'ready', 'full', 'zh', 1, 1, 3, ?, ?, ?)`,
  ).run(chapterId, bookId, JSON.stringify(primedMap), NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES (?, ?, ?, 0, ?, ?, 1, 1, ?, ?)`,
  ).run(
    unitId,
    bookId,
    chapterId,
    JSON.stringify(anchor),
    JSON.stringify(anchor),
    sourceText.length,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, ?, ?, ?, 'claim', ?, ?, 'candidate', 4, 0, 1, ?, ?)`,
  );
  objects.forEach((object, index) =>
    insertObject.run(
      object.id,
      bookId,
      chapterId,
      index,
      object.statement,
      JSON.stringify([anchor]),
      NOW,
      NOW,
    ),
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES (?, ?, ?, 1, '主动回忆能巩固记忆', ?, ?, ?, '[]', 5, 0, 0, ?, ?)`,
  ).run(
    clusterId,
    bookId,
    chapterId,
    JSON.stringify([anchor]),
    JSON.stringify([unitId]),
    JSON.stringify(objects.map((object) => object.id)),
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
     VALUES ('old-edge', ?, 'l2', 'old-o1', 'old-o2', 'support', ?, ?)`,
  ).run(bookId, JSON.stringify(anchor), NOW);
  db.prepare(
    `INSERT INTO notes (id,book_id,chapter_id,type,body,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,created_at,updated_at)
     VALUES ('old-note', ?, ?, 'margin', '我的锚定笔记', 'quote', 1, '1', 'native', 0, ?, ?, ?, ?)`,
  ).run(bookId, chapterId, sourceText.length, sourceText, NOW, NOW);
  db.prepare(
    `UPDATE knowledge_objects SET status='scheduled', state_version=7 WHERE id='old-o1'`,
  ).run();
  db.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES ('old-review','old-book','old-o1','{"reps":3,"stability":4.5,"difficulty":5}','2027-01-01T00:00:00.000Z','hit','good',3,?,?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO learning_events (id,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,answer_mode,confirmed_at,state_write,started_at,local_day,created_at)
     VALUES ('old-event', ?, ?, ?, '["old-o1"]', 'checkpoint', 'cluster_end', '{}', '已确认的回答', 'free_text', ?, 1, ?, '2026-12-29', ?)`,
  ).run(bookId, chapterId, clusterId, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO review_logs (id,book_id,review_item_id,learning_event_id,rating,rating_source,scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
     VALUES ('old-log', ?, 'old-review', 'old-event', 'good', 'user_confirmed', '{"reps":2}', '{"reps":3}', '2026-12-29', ?)`,
  ).run(bookId, NOW);
  db.prepare(
    `INSERT INTO graph_corrections (id,book_id,action_type,target_layer,target_id,anchor_fingerprint_json,statement_snapshot,payload_json,review_status,created_at)
     VALUES ('old-correction', ?, 'hide_node', 'l1', 'ghost-cluster', '{}', NULL, '{}', 'applied', ?)`,
  ).run(bookId, NOW);
  return {
    bookId,
    chapterId,
    unitId,
    clusterId,
    objectIds: objects.map((o) => o.id),
  };
}

const PRESERVED_TABLES = [
  'reading_units',
  'knowledge_objects',
  'argument_clusters',
  'knowledge_edges',
  'notes',
  'review_items',
  'review_logs',
  'learning_events',
  'graph_corrections',
] as const;

function snapshotRows(db: DatabaseSync, bookId: string) {
  return Object.fromEntries(
    PRESERVED_TABLES.map((table) => [
      table,
      db
        .prepare(`SELECT * FROM ${table} WHERE book_id=? ORDER BY rowid`)
        .all(bookId),
    ]),
  );
}

function variantCount(db: DatabaseSync, chapterId: string) {
  return Number(
    (
      db
        .prepare(
          "SELECT count(*) AS n FROM questions WHERE chapter_id=? AND question_type='variant'",
        )
        .get(chapterId) as { n: number }
    ).n,
  );
}

function lessonPromptModels(prompts: readonly string[]) {
  const lesson = prompts.filter(
    (prompt) =>
      prompt.includes('Task prep-companion-lesson') &&
      !prompt.includes('Task prep-qc-companion-lesson'),
  );
  const qc = prompts.filter((prompt) =>
    prompt.includes('Task prep-qc-companion-lesson'),
  );
  return { lesson, qc };
}

it('generates and persists gated companion lesson assets during full cognitive prep with archetype and QA language injected', async () => {
  const { db, request, stubModel, upload, finishPrep } = await setup();
  const prompts = await stubModel((prompt) => {
    if (prompt.includes('Task prep-qc-companion-lesson'))
      return qcOutputFor(inputOf(prompt));
    if (prompt.includes('Task prep-companion-lesson'))
      return lessonDraftFor(inputOf(prompt));
    return prepAnswer(prompt);
  });
  const bookId = await upload(
    'readingMode=reflective&allowOutboundContent=true',
  );
  const patched = await request(`/v1/books/${bookId}`, 'PATCH', {
    readingMode: 'cognitive',
    cognitiveArchetype: 'system_tech',
  });
  expect(patched.status).toBe(200);
  const prep = await finishPrep(bookId);
  const chapterId = prep.chapters[0]!.chapterId;
  const { lesson, qc } = lessonPromptModels(prompts);
  expect(lesson.length).toBeGreaterThan(0);
  expect(qc.length).toBeGreaterThan(0);
  const lessonInput = inputOf(lesson[0]!);
  expect(lessonInput).toMatchObject({
    cognitiveArchetype: 'system_tech',
    qaLanguage: 'zh',
  });
  expect(
    (inputOf(qc[0]!).lessonDraft as { clusters: unknown[] }).clusters.length,
  ).toBeGreaterThan(0);

  const row = db
    .prepare(
      'SELECT companion_lesson_json, status, qa_language_used FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get(chapterId) as {
    companion_lesson_json: string | null;
    status: string;
    qa_language_used: string;
  };
  expect(row.status).toBe('ready');
  expect(row.companion_lesson_json).toBeTruthy();
  const asset = JSON.parse(row.companion_lesson_json!) as {
    lessonVersion: number;
    cognitiveArchetype: string;
    qaLanguage: string;
    contradictionMap: { coreQuestion: string };
    priorHook: { options: Array<{ key: string; label: string }> };
    orderedClusterIds: string[];
    clusters: Record<
      string,
      {
        teaser: string;
        dilemmaCase: {
          prompt: string;
          anchor: { startOffset: number; endOffset: number };
        } | null;
      }
    >;
  };
  expect(asset).toMatchObject({
    lessonVersion: 1,
    cognitiveArchetype: 'system_tech',
    qaLanguage: 'zh',
    contradictionMap: { coreQuestion: '怎样让学过的东西真正留在长期记忆里？' },
  });
  expect(asset.priorHook.options[2]).toEqual({ key: 'C', label: '暂无直觉' });
  const clusterIds = (
    db
      .prepare(
        'SELECT id FROM argument_clusters WHERE chapter_id=? ORDER BY id',
      )
      .all(chapterId) as Array<{ id: string }>
  ).map((row) => row.id);
  expect(clusterIds.length).toBeGreaterThan(0);
  expect(asset.orderedClusterIds).toEqual(clusterIds);
  for (const clusterId of clusterIds) {
    expect(asset.clusters[clusterId]?.teaser).toBeTruthy();
    expect(asset.clusters[clusterId]?.dilemmaCase?.prompt).toBeTruthy();
    expect(
      asset.clusters[clusterId]?.dilemmaCase?.anchor.endOffset,
    ).toBeGreaterThan(
      asset.clusters[clusterId]?.dilemmaCase?.anchor.startOffset ?? -1,
    );
  }
  const objectCount = Number(
    (
      db
        .prepare(
          'SELECT count(*) AS n FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0',
        )
        .get(chapterId) as { n: number }
    ).n,
  );
  expect(variantCount(db, chapterId)).toBe(objectCount);
  expect(objectCount).toBeGreaterThan(0);
  // A freshly prepared book no longer needs a lesson upgrade.
  const threadsResponse = await request(
    buildCompanionThreadsRoute(bookId),
    'POST',
    { chapterId },
  );
  expect(threadsResponse.status).toBe(201);
  const created = (await threadsResponse.json()) as CompanionThreadResponse;
  expect(created.detail.needsLessonUpgrade).toBe(false);
});

it('triggers one targeted repair after a spoiler QC verdict and stores the repaired lesson', async () => {
  const { db, stubModel, upload, finishPrep } = await setup();
  let lessonCalls = 0;
  let qcCalls = 0;
  let repairTargetsSeen: unknown = null;
  const prompts = await stubModel((prompt) => {
    if (prompt.includes('Task prep-qc-companion-lesson')) {
      qcCalls += 1;
      return qcOutputFor(inputOf(prompt), {
        dilemmaNoSpoiler: (_key, index) => qcCalls > 1 || index !== 0,
      });
    }
    if (prompt.includes('Task prep-companion-lesson')) {
      lessonCalls += 1;
      const input = inputOf(prompt);
      if (input.repairTargets) {
        repairTargetsSeen = input.repairTargets;
        const repaired = lessonDraftFor(input);
        const targets = (
          input.repairTargets as {
            clusters?: Array<{ clusterKey: string }>;
          }
        ).clusters;
        const clusters = (
          repaired.clusters as Array<{
            clusterKey: string;
            dilemmaCase: { prompt: string };
          }>
        ).map((cluster) => ({
          ...cluster,
          dilemmaCase: {
            ...cluster.dilemmaCase,
            prompt: '如果只读一遍就合上，隔天你觉得自己还能想起什么？',
          },
        }));
        return {
          contradictionMap: null,
          priorHook: null,
          clusters: targets
            ? clusters.filter((cluster) =>
                targets.some(
                  (target) => target.clusterKey === cluster.clusterKey,
                ),
              )
            : clusters,
        };
      }
      return lessonDraftFor(input);
    }
    return prepAnswer(prompt);
  });
  const bookId = await upload();
  const prep = await finishPrep(bookId);
  const chapterId = prep.chapters[0]!.chapterId;
  expect(lessonCalls).toBe(2);
  expect(qcCalls).toBe(2);
  expect(repairTargetsSeen).toMatchObject({
    clusters: [
      {
        clusterKey: expect.any(String),
        reason: expect.stringContaining(
          'dilemma prompt spoils the author conclusion',
        ),
      },
    ],
  });
  const { lesson, qc } = lessonPromptModels(prompts);
  expect(lesson).toHaveLength(2);
  expect(qc).toHaveLength(2);
  const row = db
    .prepare(
      'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get(chapterId) as { companion_lesson_json: string };
  const asset = JSON.parse(row.companion_lesson_json) as {
    clusters: Record<string, { dilemmaCase: { prompt: string } | null }>;
  };
  const clusterId = Object.keys(asset.clusters)[0]!;
  expect(asset.clusters[clusterId]?.dilemmaCase?.prompt).toBe(
    '如果只读一遍就合上，隔天你觉得自己还能想起什么？',
  );
});

it('degrades failing lesson items after repair without blocking L1 clusters or L2 variant questions', async () => {
  const { db, stubModel, upload, finishPrep } = await setup();
  const prompts = await stubModel((prompt) => {
    if (prompt.includes('Task prep-qc-companion-lesson')) {
      return qcOutputFor(inputOf(prompt), {
        dilemmaNoSpoiler: () => false,
      });
    }
    if (prompt.includes('Task prep-companion-lesson'))
      return lessonDraftFor(inputOf(prompt));
    return prepAnswer(prompt);
  });
  const bookId = await upload();
  const prep = await finishPrep(bookId);
  const chapterId = prep.chapters[0]!.chapterId;
  const { lesson, qc } = lessonPromptModels(prompts);
  expect(lesson).toHaveLength(2);
  expect(qc).toHaveLength(2);
  const clusterCount = Number(
    (
      db
        .prepare(
          'SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?',
        )
        .get(chapterId) as { n: number }
    ).n,
  );
  expect(clusterCount).toBeGreaterThan(0);
  const objectCount = Number(
    (
      db
        .prepare(
          'SELECT count(*) AS n FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0',
        )
        .get(chapterId) as { n: number }
    ).n,
  );
  expect(objectCount).toBeGreaterThan(0);
  expect(variantCount(db, chapterId)).toBe(objectCount);
  const row = db
    .prepare(
      'SELECT status, companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get(chapterId) as { status: string; companion_lesson_json: string | null };
  expect(row.status).toBe('ready');
  expect(row.companion_lesson_json).toBeTruthy();
  const asset = JSON.parse(row.companion_lesson_json!) as {
    orderedClusterIds: string[];
    clusters: Record<string, { teaser: string; dilemmaCase: unknown | null }>;
  };
  expect(asset.orderedClusterIds.length).toBe(clusterCount);
  for (const clusterId of asset.orderedClusterIds) {
    expect(asset.clusters[clusterId]?.teaser).toBeTruthy();
    expect(asset.clusters[clusterId]?.dilemmaCase).toBeNull();
  }
});

it('keeps the structure_only reflective boundary free of companion lesson generation', async () => {
  const { db, url, stubModel, upload, waitJob } = await setup();
  const prompts = await stubModel((prompt) => {
    if (prompt.includes('Task prep-companion-lesson'))
      return lessonDraftFor(inputOf(prompt));
    if (prompt.includes('Task prep-qc-companion-lesson'))
      return qcOutputFor(inputOf(prompt));
    return prepAnswer(prompt);
  });
  const bookId = await upload(
    'readingMode=reflective&allowOutboundContent=true',
  );
  const started = await fetch(`${url}/v1/books/${bookId}/prep/structure`, {
    method: 'POST',
  });
  expect(started.status).toBe(202);
  const { job } = (await started.json()) as { job: { id: string } };
  await waitJob(job.id);
  const precip = await fetch(`${url}/v1/books/${bookId}/prep`);
  const prep = (await precip.json()) as BookPrepResponse;
  expect(prep.chapters[0]?.prepMode).toBe('structure_only');
  expect(lessonPromptModels(prompts)).toEqual({ lesson: [], qc: [] });
  const row = db
    .prepare(
      'SELECT companion_lesson_json, prep_mode FROM chapter_prep_states WHERE book_id=?',
    )
    .get(bookId) as { companion_lesson_json: string | null; prep_mode: string };
  expect(row).toEqual({
    companion_lesson_json: null,
    prep_mode: 'structure_only',
  });
});

it('opens legacy books with fallback and losslessly upgrades the lesson via questions_only', async () => {
  const { db, url, request, stubModel, waitJob } = await setup();
  const seeded = seedOldCognitiveBook(db);
  const prompts = await stubModel((prompt) => {
    if (prompt.includes('Task prep-qc-companion-lesson'))
      return qcOutputFor(inputOf(prompt));
    if (prompt.includes('Task prep-companion-lesson'))
      return lessonDraftFor(inputOf(prompt));
    return prepAnswer(prompt);
  });
  // Legacy book opens without error and reports needsLessonUpgrade.
  const legacyCreated = await request(
    buildCompanionThreadsRoute(seeded.bookId),
    'POST',
    { chapterId: seeded.chapterId },
  );
  expect(legacyCreated.status).toBe(201);
  const legacyDetail = ((await legacyCreated.json()) as CompanionThreadResponse)
    .detail;
  expect(legacyDetail.needsLessonUpgrade).toBe(true);
  const legacyOpening = legacyDetail.messages[0]!;
  expect(legacyOpening.structuredPayload?.contradictionMap).toEqual({
    coreQuestion: '旧版读前的核心问题是什么？',
    targetMisconception: '旧版读前直觉。',
  });
  expect(legacyOpening.structuredPayload?.stancePrompt?.question).toBe(
    '旧版读前的核心问题是什么？',
  );

  const before = snapshotRows(db, seeded.bookId);
  const rerun = await request(
    `/v1/books/${seeded.bookId}/chapters/${seeded.chapterId}/prep/rerun`,
    'POST',
    { strategy: 'questions_only' },
  );
  expect(rerun.status).toBe(202);
  const { job } = (await rerun.json()) as { job: { id: string } };
  await waitJob(job.id);

  expect(snapshotRows(db, seeded.bookId)).toEqual(before);
  const lessonPrompt = prompts.find(
    (prompt) =>
      prompt.includes('Task prep-companion-lesson') &&
      !prompt.includes('Task prep-qc-companion-lesson'),
  );
  expect(lessonPrompt).toBeDefined();
  expect(inputOf(lessonPrompt!)).toMatchObject({
    cognitiveArchetype: 'system_tech',
    qaLanguage: 'zh',
  });
  const qcPrompt = prompts.find((prompt) =>
    prompt.includes('Task prep-qc-companion-lesson'),
  );
  expect(qcPrompt).toBeDefined();
  const row = db
    .prepare(
      'SELECT status, prep_mode, companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get(seeded.chapterId) as {
    status: string;
    prep_mode: string;
    companion_lesson_json: string | null;
  };
  expect(row.status).toBe('ready');
  expect(row.prep_mode).toBe('full');
  expect(row.companion_lesson_json).toBeTruthy();
  const asset = JSON.parse(row.companion_lesson_json!) as {
    lessonVersion: number;
    contradictionMap: { coreQuestion: string };
    priorHook: { question: string };
    orderedClusterIds: string[];
    clusters: Record<string, { teaser: string; dilemmaCase: unknown }>;
  };
  expect(asset.lessonVersion).toBe(1);
  expect(asset.orderedClusterIds).toEqual([seeded.clusterId]);
  expect(asset.clusters[seeded.clusterId]?.dilemmaCase).not.toBeNull();
  expect(variantCount(db, seeded.chapterId)).toBe(seeded.objectIds.length);

  const upgraded = await request(
    buildCompanionThreadRoute(seeded.bookId, legacyDetail.thread.id),
  );
  expect(upgraded.status).toBe(200);
  const upgradedDetail = ((await upgraded.json()) as CompanionThreadResponse)
    .detail;
  expect(upgradedDetail.needsLessonUpgrade).toBe(false);
  expect(upgradedDetail.messages).toEqual(legacyDetail.messages);

  const created = await request(
    buildCompanionThreadsRoute(seeded.bookId),
    'POST',
    { chapterId: seeded.chapterId },
  );
  expect(created.status).toBe(201);
  const createdDetail = ((await created.json()) as CompanionThreadResponse)
    .detail;
  const lessonOpening = createdDetail.messages[0]!;
  expect(lessonOpening.structuredPayload?.contradictionMap).toEqual(
    asset.contradictionMap,
  );
  expect(lessonOpening.structuredPayload?.stancePrompt?.question).toBe(
    asset.priorHook.question,
  );
  expect(
    lessonOpening.structuredPayload?.argumentTeasers?.map(
      (teaser) => teaser.claim,
    ),
  ).toEqual(
    asset.orderedClusterIds.map(
      (clusterId) => asset.clusters[clusterId]!.teaser,
    ),
  );
  const turn = await fetch(
    `${url}/v1/books/${seeded.bookId}/companion/threads/${createdDetail.thread.id}/turn`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        requestId: randomUUID(),
        action: 'select_stance',
        stanceKey: 'A',
      }),
    },
  );
  expect(turn.status).toBe(200);
  expect(await turn.text()).toContain('event: done');
  const coachPrompt = prompts.find((prompt) =>
    prompt.includes('# Companion coach v1'),
  );
  expect(coachPrompt).toBeDefined();
  const coachInput = inputOf(coachPrompt!);
  const lessonContext = coachInput.companionLesson as {
    readonly dilemmaCase: { readonly prompt: string } | null;
    readonly commonMisconceptions: readonly string[];
    readonly boundaryStressTests: readonly string[];
    readonly unitBeatGuides: readonly unknown[];
  };
  expect(lessonContext.dilemmaCase?.prompt).toContain('合上书后');
  expect(lessonContext.commonMisconceptions.length).toBeGreaterThan(0);
  expect(lessonContext.boundaryStressTests.length).toBeGreaterThan(0);
  expect(lessonContext.unitBeatGuides.length).toBeGreaterThan(0);
});

it('does not offer the lesson upgrade banner for an unprepared chapter', async () => {
  const { db, request } = await setup();
  const seeded = seedOldCognitiveBook(db);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('old-unprepared', ?, 2, '未备课章节', 1, 1, 1, '1', '1', 'outline', 1, ?, 'content', 1, 1, 1)`,
  ).run(seeded.bookId, NOW);
  const created = await request(
    buildCompanionThreadsRoute(seeded.bookId),
    'POST',
    { chapterId: 'old-unprepared' },
  );
  expect(created.status).toBe(201);
  const detail = ((await created.json()) as CompanionThreadResponse).detail;
  expect(detail.needsLessonUpgrade).toBe(false);
});

it('keeps the old lesson on questions_only reuse but clears it on clear_history when regeneration fails', async () => {
  const { db, request, stubModel, upload, finishPrep, waitJob } = await setup();
  let lessonMode: 'valid' | 'invalid' = 'valid';
  await stubModel((prompt) => {
    if (prompt.includes('Task prep-qc-companion-lesson'))
      return qcOutputFor(inputOf(prompt));
    if (prompt.includes('Task prep-companion-lesson')) {
      if (lessonMode === 'invalid') return '不是合法的教案 JSON';
      return lessonDraftFor(inputOf(prompt));
    }
    return prepAnswer(prompt);
  });
  const bookId = await upload();
  const prep = await finishPrep(bookId);
  const chapterId = prep.chapters[0]!.chapterId;
  const readLesson = () =>
    (
      db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(chapterId) as { companion_lesson_json: string | null }
    ).companion_lesson_json;
  const oldLesson = readLesson();
  expect(oldLesson).toBeTruthy();

  lessonMode = 'invalid';
  const reuse = await request(
    `/v1/books/${bookId}/chapters/${chapterId}/prep/rerun`,
    'POST',
    { strategy: 'questions_only' },
  );
  expect(reuse.status).toBe(202);
  await waitJob(((await reuse.json()) as { job: { id: string } }).job.id);
  expect(readLesson()).toBe(oldLesson);

  const fresh = await request(
    `/v1/books/${bookId}/chapters/${chapterId}/prep/rerun`,
    'POST',
    { strategy: 'clear_history' },
  );
  expect(fresh.status).toBe(202);
  await waitJob(((await fresh.json()) as { job: { id: string } }).job.id);
  expect(readLesson()).toBeNull();
  const created = await request(buildCompanionThreadsRoute(bookId), 'POST', {
    chapterId,
  });
  expect(created.status).toBe(201);
  const detail = ((await created.json()) as CompanionThreadResponse).detail;
  expect(detail.needsLessonUpgrade).toBe(true);
  const opening = detail.messages[0]!;
  expect(opening.structuredPayload?.stancePrompt?.question).toBeTruthy();
  expect(opening.structuredPayload?.stancePrompt?.question ?? '').not.toBe(
    '要记住一段新材料，你平时更常怎么做？',
  );
});
