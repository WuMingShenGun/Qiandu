import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  type BookSynthesesListResponse,
  type BookSynthesisResponse,
  type BookTakeawaysResponse,
  type CompleteBookSynthesisResponse,
} from '@qiandu/shared';
import { createQianduServer } from './server.ts';

const NOW = '2026-12-27T08:00:00.000Z';
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function startStubModelServer(
  handler: (prompt: string) => string | Promise<string>,
): Promise<{
  url: string;
  prompts: string[];
}> {
  const prompts: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ content?: string }>;
          stream?: boolean;
        };
        const prompt = body.messages?.[0]?.content ?? '';
        prompts.push(prompt);
        const reply = await handler(prompt);
        if (body.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
          });
          // Stream in small chunks so the verdict fence splits across chunk boundaries.
          const step = 18;
          for (let i = 0; i < reply.length; i += step) {
            const slice = reply.slice(i, i + step);
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-stub',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: slice } }],
              })}\n\n`,
            );
          }
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-stub',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-stub',
              object: 'chat.completion',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: reply },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
        }
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/v1`, prompts };
}

function seedBookWithPart(
  db: DatabaseSync,
  options?: { readingMode?: 'cognitive' | 'reflective'; bookId?: string },
) {
  const bookId = options?.bookId ?? 'book-synth';
  const readingMode = options?.readingMode ?? 'cognitive';
  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, allow_outbound_content, reading_mode, created_at, updated_at
     ) VALUES (?, ?, 'Synthesis Test Book', 'synth.pdf', 100, 'books/synth.pdf', 1, ?, ?, ?)`,
  ).run(bookId, `hash-${bookId}`, readingMode, NOW, NOW);

  const chapters = [
    {
      id: `${bookId}-part1`,
      idx: 0,
      title: '第一部 基础',
      level: 1,
      s: 1,
      e: 1,
    },
    {
      id: `${bookId}-ch1`,
      idx: 1,
      title: '第1章 提出问题',
      level: 2,
      s: 2,
      e: 5,
    },
    {
      id: `${bookId}-ch2`,
      idx: 2,
      title: '第2章 核心机制',
      level: 2,
      s: 6,
      e: 10,
    },
  ];
  for (const ch of chapters) {
    db.prepare(
      `INSERT INTO book_chapters (
         id, book_id, chapter_index, title, level,
         start_physical_page, end_physical_page,
         start_printed_page, end_printed_page,
         source, confidence, created_at, section_kind, prep_enabled,
         prep_start_physical_page, prep_end_physical_page
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'outline', 1, ?, 'content', 1, ?, ?)`,
    ).run(
      ch.id,
      bookId,
      ch.idx,
      ch.title,
      ch.level,
      ch.s,
      ch.e,
      String(ch.s),
      String(ch.e),
      NOW,
      ch.s,
      ch.e,
    );
  }

  for (const ch of chapters.slice(1)) {
    db.prepare(
      `INSERT INTO chapter_prep_states (
         book_id, chapter_id, prep_mode, prompt_version, status,
         total_objects, total_clusters, usable_clusters, prepared_at, updated_at
       ) VALUES (?, ?, 'full', 'v4', 'ready', 3, 1, 1, ?, ?)`,
    ).run(bookId, ch.id, NOW, NOW);
    db.prepare(
      `INSERT INTO argument_clusters (
         id, book_id, chapter_id, cluster_seq, claim, anchors_json,
         unit_ids_json, child_object_ids_json, child_snapshots_json,
         importance, created_at, updated_at
       ) VALUES (?, ?, ?, 0, ?, ?, '[]', '[]', '[]', 5, ?, ?)`,
    ).run(
      `${ch.id}-c0`,
      bookId,
      ch.id,
      ch.idx === 1
        ? '「认知负荷」过高会阻碍长期记忆编码'
        : '通过「间隔重复」可以重建稳固的提取路径',
      JSON.stringify([
        {
          physicalPage: ch.s,
          quote:
            ch.idx === 1
              ? 'Working memory is limited.'
              : 'Spacing helps recall.',
        },
      ]),
      NOW,
      NOW,
    );
  }

  db.prepare(
    `INSERT INTO knowledge_edges (
       id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at
     ) VALUES (?, ?, 'l1', ?, ?, 'problem_answer', ?, ?)`,
  ).run(
    `${bookId}-e1`,
    bookId,
    `${bookId}-ch1-c0`,
    `${bookId}-ch2-c0`,
    JSON.stringify({ physicalPage: 6, quote: 'Spacing helps recall.' }),
    NOW,
  );
  return {
    bookId,
    partId: `${bookId}-part1`,
    ch1: `${bookId}-ch1`,
    ch2: `${bookId}-ch2`,
  };
}

function markChapterPostDone(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
) {
  db.prepare(
    `INSERT INTO learning_events (
       id, book_id, chapter_id, event_type, trigger_reason,
       object_ids_json, question_snapshot_json, answer_text, answer_mode,
       confirmed_at, started_at, created_at, local_day, tz_offset
     ) VALUES (?, ?, ?, 'post_free_recall', 'manual', '[]', '{}', 'done', 'free_text', ?, ?, ?, '2026-12-27', 480)`,
  ).run(`ev-post-${chapterId}`, bookId, chapterId, NOW, NOW, NOW);
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n');
      const event =
        lines
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim() ?? '';
      const dataLine = lines.find((line) => line.startsWith('data:'));
      const data = dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
      return { event, data };
    });
}

describe('Book & Part Synthesis Workbench HTTP flow', () => {
  it('supports unlock status -> init -> SSE grade with canonicalTerms -> complete writing book note & synthesis takeaway', async () => {
    const stub = await startStubModelServer((prompt) => {
      if (prompt.includes('book-synthesis-init')) {
        return JSON.stringify({
          overviewPremise: '全书探讨如何在有限工作记忆下建立稳固的长期记忆。',
          skeletonNodes: [
            {
              nodeKey: 'n1',
              chapterId: 'book-synth-ch1',
              clusterIds: ['book-synth-ch1-c0'],
              visibleSummary: '工作记忆存在容量上限，过载会阻塞编码。',
              isBlindBox: false,
              hiddenBridgeAnswer: null,
              evidenceAnchors: [
                { physicalPage: 2, quote: 'Working memory is limited.' },
              ],
            },
            {
              nodeKey: 'n2',
              chapterId: 'book-synth-ch2',
              clusterIds: ['book-synth-ch2-c0'],
              visibleSummary:
                '这里需要补全：从“容量受限”到“长期稳固”的转折机制？',
              isBlindBox: true,
              hiddenBridgeAnswer:
                '通过间隔重复主动提取，把信息从工作记忆转入长期网络。',
              evidenceAnchors: [
                { physicalPage: 6, quote: 'Spacing helps recall.' },
              ],
            },
          ],
          tensionQuestions: [
            {
              questionKey: 'tq1',
              prompt:
                '如果一味减少练习量来降低认知负荷，会不会反而削弱间隔重复的效果？',
              involvedClusterIds: ['book-synth-ch1-c0', 'book-synth-ch2-c0'],
              referencePoints: ['区分外在负荷与必要难度'],
              evidenceAnchors: [
                { physicalPage: 6, quote: 'Spacing helps recall.' },
              ],
            },
          ],
        });
      }
      return [
        '你准确串起了认知负荷上限与间隔提取的转折机制，也点出了必要难度的平衡。',
        '',
        '```qiandu-synthesis-verdict',
        JSON.stringify({
          bridgePass: true,
          tensionVerdicts: [{ questionKey: 'tq1', verdict: 'strong' }],
          distilledTakeawayTitle: '降低外在负荷并保留间隔提取',
          distilledTakeawayBody:
            '工作记忆容量有限，应削减无关信息；同时保留跨时间的间隔重复提取，以必要难度换取长期稳固记忆。',
          evidenceAnchors: [
            { physicalPage: 6, quote: 'Spacing helps recall.' },
          ],
        }),
        '```',
      ].join('\n');
    });

    const root = mkdtempSync(join(tmpdir(), 'qiandu-synth-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const server = createQianduServer({
      clock: createManualClock(NOW),
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir: root,
      webDistDir: root,
    });
    const { url } = await server.start();
    cleanups.push(() => server.stop());
    const db = server.getDatabase()!.db;

    // Register stub provider & model bound to post tier
    const provRes = await fetch(`${url}/v1/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-synth',
        displayName: 'SynthStub',
        baseUrl: stub.url,
        defaultProtocol: 'openai-chat',
        apiKey: 'stub-synth-key-only-for-test',
      }),
    });
    expect(provRes.status).toBe(201);
    for (const tier of ['standard', 'deep'] as const) {
      const modelRes = await fetch(`${url}/v1/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-synth',
          modelId: `synth-model-${tier}`,
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
          tier,
        }),
      });
      expect(modelRes.status).toBe(201);
    }
    db.exec(`UPDATE runtime_settings SET ai_enabled = 1, timezone = 'UTC'`);

    const { bookId, partId, ch1, ch2 } = seedBookWithPart(db);
    seedBookWithPart(db, {
      bookId: 'book-reflective',
      readingMode: 'reflective',
    });

    // 1. Initially locked
    const listBefore = (await (
      await fetch(`${url}/v1/books/${bookId}/syntheses`)
    ).json()) as BookSynthesesListResponse;
    expect(listBefore.scopes).toHaveLength(2);
    expect(listBefore.scopes[0]).toMatchObject({
      scopeKind: 'book',
      unlocked: false,
      completedChapterCount: 0,
      totalChapterCount: 2,
    });
    expect(listBefore.scopes[1]).toMatchObject({
      scopeKind: 'part',
      partChapterId: partId,
      unlocked: false,
    });

    // Attempting create while locked -> 409
    const lockedRes = await fetch(`${url}/v1/books/${bookId}/syntheses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeKind: 'book' }),
    });
    expect(lockedRes.status).toBe(409);

    // Reflective book -> 409 on list, create, grade, and complete
    const reflListRes = await fetch(
      `${url}/v1/books/book-reflective/syntheses`,
    );
    expect(reflListRes.status).toBe(409);
    const reflRes = await fetch(`${url}/v1/books/book-reflective/syntheses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeKind: 'book' }),
    });
    expect(reflRes.status).toBe(409);

    // 2. Complete both chapters -> unlocked: true
    markChapterPostDone(db, bookId, ch1);
    markChapterPostDone(db, bookId, ch2);

    const listUnlocked = (await (
      await fetch(`${url}/v1/books/${bookId}/syntheses`)
    ).json()) as BookSynthesesListResponse;
    expect(listUnlocked.scopes[0]?.unlocked).toBe(true);
    expect(listUnlocked.scopes[1]?.unlocked).toBe(true);

    // 3. Create book synthesis session
    const createRes = await fetch(`${url}/v1/books/${bookId}/syntheses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scopeKind: 'book',
        requestId: 'req-synth-init-1',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as BookSynthesisResponse;
    expect(created.synthesis.status).toBe('active');
    expect(created.synthesis.skeletonNodes).toHaveLength(2);
    expect(created.synthesis.skeletonNodes[1]?.isBlindBox).toBe(true);
    expect(created.synthesis.tensionQuestions).toHaveLength(1);
    expect(stub.prompts[0]).toContain('book-synthesis-init');

    // 4. Stream grade via SSE
    const gradeRes = await fetch(
      `${url}/v1/books/${bookId}/syntheses/${created.synthesis.id}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-synth-grade-1',
          bridgeAttemptText:
            '先减少无关认知富荷，再通过间隔重复主动提取巩固长期记忆。',
          tensionAnswers: [
            {
              questionKey: 'tq1',
              answerText:
                '应该降低外在负荷，但保留间隔重复带来的必要提取难度。',
            },
          ],
        }),
      },
    );
    expect(gradeRes.status).toBe(200);
    expect(gradeRes.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSseEvents(await gradeRes.text());
    const streamedText = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(streamedText).toContain('你准确串起了');
    expect(streamedText).not.toContain('qiandu-synthesis-verdict');
    expect(streamedText).not.toContain('distilledTakeawayTitle');

    const gradePromptJson = JSON.parse(
      stub.prompts[1]!.split('INPUT JSON\n')[1]!,
    );
    expect(gradePromptJson.canonicalTerms).toContain('认知负荷');
    expect(gradePromptJson.canonicalTerms).toContain('间隔重复');

    const doneEvent = events.find((e) => e.event === 'done');
    expect(doneEvent).toBeDefined();
    const graded = (
      doneEvent!.data as { synthesis: BookSynthesisResponse['synthesis'] }
    ).synthesis;
    expect(graded.bridgePass).toBe(true);
    expect(graded.tensionQuestions[0]?.verdict).toBe('strong');
    expect(graded.distilledTakeawayTitle).toBe('降低外在负荷并保留间隔提取');

    // 5. Complete -> creates anchor_kind='book' note + synthesis takeaway in GET /takeaways
    const completeRes = await fetch(
      `${url}/v1/books/${bookId}/syntheses/${created.synthesis.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(completeRes.status).toBe(200);
    const completed =
      (await completeRes.json()) as CompleteBookSynthesisResponse;
    expect(completed.synthesis.status).toBe('completed');
    expect(completed.synthesis.savedNoteId).toBe(completed.noteId);

    const noteRow = db
      .prepare('SELECT anchor_kind, type, body FROM notes WHERE id = ?')
      .get(completed.noteId) as {
      anchor_kind: string;
      type: string;
      body: string;
    };
    expect(noteRow.anchor_kind).toBe('book');
    expect(noteRow.type).toBe('margin');
    expect(noteRow.body).toContain('降低外在负荷并保留间隔提取');

    const takeaways = (await (
      await fetch(`${url}/v1/books/${bookId}/takeaways`)
    ).json()) as BookTakeawaysResponse;
    expect(takeaways.countsByKind.synthesis).toBe(1);
    expect(takeaways.countsByKind.insight).toBe(0);
    expect(takeaways.items[0]).toMatchObject({
      kind: 'synthesis',
      title: '降低外在负荷并保留间隔提取',
      source: {
        noteId: completed.noteId,
        anchorPage: 6,
      },
    });

    // Idempotent replay on complete
    const replayRes = await fetch(
      `${url}/v1/books/${bookId}/syntheses/${created.synthesis.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    const replayed = (await replayRes.json()) as CompleteBookSynthesisResponse;
    expect(replayed.noteId).toBe(completed.noteId);
    expect(replayed.takeawayEventId).toBe(completed.takeawayEventId);

    // Re-grading a completed synthesis MUST return 409
    const regradeRes = await fetch(
      `${url}/v1/books/${bookId}/syntheses/${created.synthesis.id}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-synth-grade-after-complete',
          bridgeAttemptText: '尝试重新批改。',
          tensionAnswers: [{ questionKey: 'tq1', answerText: '尝试。' }],
        }),
      },
    );
    expect(regradeRes.status).toBe(409);

    // Reflective book grade/complete MUST return 409
    const reflGradeRes = await fetch(
      `${url}/v1/books/book-reflective/syntheses/${created.synthesis.id}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-synth-refl-grade',
          bridgeAttemptText: 'test',
          tensionAnswers: [],
        }),
      },
    );
    expect(reflGradeRes.status).toBe(409);
    const reflCompleteRes = await fetch(
      `${url}/v1/books/book-reflective/syntheses/${created.synthesis.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(reflCompleteRes.status).toBe(409);
  });
});
