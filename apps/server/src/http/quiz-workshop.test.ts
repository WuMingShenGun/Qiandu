import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  createInitialFsrsCardState,
  createManualClock,
  type CreateQuizSessionRequest,
  type QuoteAnchor,
  type QuizFollowupStreamEvent,
  type QuizGradeStreamEvent,
  type QuizSessionDetailResponse,
  type QuizSessionListResponse,
  type SaveQuizItemNoteResponse,
  type SyncQuizItemFsrsResponse,
} from '@qiandu/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQianduServer, type QianduServer } from './server.ts';

const NOW_ISO = '2026-12-20T12:00:00.000Z';
const BOOK_ID = 'book-quiz-http';
const REFLECTIVE_BOOK_ID = 'book-quiz-reflective';

const CH1_QUOTE =
  'Consistency guarantees depend on quorum overlap between reads and writes.';
const CH1_PAGE = `${CH1_QUOTE} When nodes fail or partition, availability trades off against strict linearizability. 反向传播与梯度消失同样需要边界条件。`;
const CH2_QUOTE =
  'Replication lag creates stale reads unless causal tokens track dependencies.';
const CH2_PAGE = `${CH2_QUOTE} Systems use vector clocks or Raft log indices to order concurrent updates.`;
const CH3_SPOILER_QUOTE =
  'SECRET_CHAPTER_3_SPOILER distributed snapshot consensus.';

function makeAnchor(page: number, quote: string): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset: 0,
    endOffset: quote.length,
    quote,
    contextBefore: '',
    contextAfter: '',
  };
}

function parseSseEvents<T>(body: string): T[] {
  const events: T[] = [];
  for (const frame of body.split('\n\n')) {
    const dataLine = frame
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    events.push(JSON.parse(dataLine.slice(6)) as T);
  }
  return events;
}

describe('D83 Quiz Workshop HTTP & SSE integration', () => {
  const clock = createManualClock(NOW_ISO);
  let root: string;
  let server: QianduServer;
  let baseUrl: string;
  let db: DatabaseSync;
  let stubServer: Server;
  let stubUrl: string;
  let receivedPrompts: string[];
  let nextStubMode:
    'generate' | 'generate_invalid' | 'grade_ok' | 'followup_ok';
  let onBeforeStubRespond: (() => void) | null = null;

  async function listenStub() {
    receivedPrompts = [];
    stubServer = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk.toString();
      const parsed = JSON.parse(raw) as {
        stream?: boolean;
        messages?: { role: string; content: string }[];
      };
      const prompt = parsed.messages?.map((m) => m.content).join('\n') ?? '';
      receivedPrompts.push(prompt);
      if (onBeforeStubRespond) {
        const hook = onBeforeStubRespond;
        onBeforeStubRespond = null;
        hook();
      }

      const sendSse = (chunks: { reasoning?: string; content?: string }[]) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        for (const chunk of chunks) {
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-stub',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    ...(chunk.reasoning
                      ? { reasoning_content: chunk.reasoning }
                      : {}),
                    ...(chunk.content ? { content: chunk.content } : {}),
                  },
                },
              ],
            })}\n\n`,
          );
        }
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 80,
              total_tokens: 200,
            },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      };

      const sendJson = (content: string) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 80,
              total_tokens: 200,
            },
          }),
        );
      };

      if (nextStubMode === 'generate_invalid') {
        const bad = '{not valid json';
        if (parsed.stream) sendSse([{ content: bad }]);
        else sendJson(bad);
        return;
      }

      if (nextStubMode === 'generate') {
        const payload = JSON.stringify({
          items: [
            {
              itemIndex: 0,
              lens: 'fallacy_trap',
              title: 'Quorum overlap trap',
              prompt:
                'If reads touch only one replica while writes touch majority, strong consistency still holds. Is this valid or flawed?',
              requiresStanceChoice: true,
              hiddenTruthStance: 'flawed',
              trapExplanation:
                'Read and write quorums must intersect (R + W > N) to guarantee overlap.',
              referencePoints: [
                '反向传播与梯度消失需要满足 R + W > N 的仲裁交集前提',
              ],
              evidenceAnchors: [
                { physicalPage: 1, quote: CH1_QUOTE },
                // Out-of-fence spoiler page MUST be stripped by server!
                { physicalPage: 21, quote: CH3_SPOILER_QUOTE },
                // Hallucinated quote MUST be stripped by server!
                {
                  physicalPage: 1,
                  quote: 'THIS QUOTE DOES NOT EXIST ANYWHERE',
                },
              ],
            },
          ],
        });
        if (parsed.stream) sendSse([{ content: payload }]);
        else sendJson(payload);
        return;
      }

      if (nextStubMode === 'grade_ok') {
        const verdictBlock =
          '你准确指出了仲裁集交集条件被破坏的问题。\n\n```qiandu-quiz-verdict\n' +
          JSON.stringify({
            groundedVerdict: 'partial',
            reasoningVerdict: 'coherent',
            matchedObjectIds: [],
            weakObjectIds: ['obj-1'],
            evidenceAnchors: [
              { physicalPage: 1, quote: CH1_QUOTE },
              { physicalPage: 21, quote: CH3_SPOILER_QUOTE },
            ],
            followupPrompt: '如果节点发生网络分区，读仲裁集该如何取舍？',
          }) +
          '\n```';
        if (parsed.stream) {
          sendSse([
            { reasoning: 'Checking stance against quorum overlap... ' },
            { content: '你准确指出了仲裁集' },
            { content: '交集条件被破坏的问题。\n\n```qiandu-quiz-verdict\n' },
            { content: verdictBlock.split('```qiandu-quiz-verdict\n')[1]! },
          ]);
        } else {
          sendJson(verdictBlock);
        }
        return;
      }

      const followupText =
        '这是一个很好的追问：在网络分区时，系统必须在 CP 与 AP 之间做出明确权衡（见 PDF 第 1 页）。';
      if (parsed.stream) {
        sendSse([
          { reasoning: 'Drafting Socratic follow-up... ' },
          { content: followupText },
        ]);
      } else {
        sendJson(followupText);
      }
    });
    await new Promise<void>((resolve) =>
      stubServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = stubServer.address() as { port: number };
    stubUrl = `http://127.0.0.1:${addr.port}/v1`;
  }

  beforeEach(async () => {
    nextStubMode = 'generate';
    await listenStub();
    root = mkdtempSync(join(tmpdir(), 'qiandu-quiz-http-'));
    server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      webDistDir: root,
      authMode: 'none',
      appVersion: '0.5.0',
      clock,
    });
    const info = await server.start();
    baseUrl = info.url;
    db = server.getDatabase()!.db;

    // Seed cognitive book (ch-1 read, ch-2 read, ch-3 unread spoiler) + reflective book
    db.exec(`
      INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, page_count, original_pdf_path, allow_outbound_content, reading_mode, cognitive_archetype, import_status, created_at, updated_at)
      VALUES
        ('${BOOK_ID}', 'hash-quiz-http', 'Distributed Systems', 'ds.pdf', 100, 30, 'books/ds.pdf', 1, 'cognitive', 'system_tech', 'readable', '${NOW_ISO}', '${NOW_ISO}'),
        ('${REFLECTIVE_BOOK_ID}', 'hash-quiz-refl', 'Poetry Book', 'poetry.pdf', 100, 10, 'books/poetry.pdf', 1, 'reflective', 'general', 'readable', '${NOW_ISO}', '${NOW_ISO}');

      INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, prep_enabled, created_at)
      VALUES
        ('ch-1', '${BOOK_ID}', 0, 'Quorums', 1, 1, 10, '1', '10', 'outline', 1, 'content', 1, '${NOW_ISO}'),
        ('ch-2', '${BOOK_ID}', 1, 'Replication', 1, 11, 20, '11', '20', 'outline', 1, 'content', 1, '${NOW_ISO}'),
        ('ch-3', '${BOOK_ID}', 2, 'Snapshots', 1, 21, 30, '21', '30', 'outline', 1, 'content', 1, '${NOW_ISO}');

      INSERT INTO book_pages (book_id, physical_page, printed_page, layer_type, canonical_text, paragraphs_json, has_native_text, extracted_at)
      VALUES
        ('${BOOK_ID}', 1, '1', 'native', '${CH1_PAGE}', '[]', 1, '${NOW_ISO}'),
        ('${BOOK_ID}', 11, '11', 'native', '${CH2_PAGE}', '[]', 1, '${NOW_ISO}'),
        ('${BOOK_ID}', 21, '21', 'native', '${CH3_SPOILER_QUOTE}', '[]', 1, '${NOW_ISO}');

      INSERT INTO reading_progress (book_id, current_physical_page, current_chapter_id, last_stage, scroll_ratio, zoom, chapter_states_json, updated_at)
      VALUES ('${BOOK_ID}', 12, 'ch-2', 'reading', 0, 1, '{}', '${NOW_ISO}');
    `);

    const insertObj = db.prepare(
      `INSERT INTO knowledge_objects (
        id, book_id, chapter_id, chapter_seq, object_type, statement,
        anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at
      ) VALUES (?, ?, ?, 0, 'claim', ?, ?, 'scheduled', ?, 0, 1, ?, ?)`,
    );
    insertObj.run(
      'obj-1',
      BOOK_ID,
      'ch-1',
      '一致性取决于读写仲裁集的交集（反向传播边界条件示例）。',
      JSON.stringify([makeAnchor(1, CH1_QUOTE)]),
      5,
      NOW_ISO,
      NOW_ISO,
    );
    insertObj.run(
      'obj-3',
      BOOK_ID,
      'ch-3',
      'SECRET_CHAPTER_3_SPOILER claim',
      JSON.stringify([makeAnchor(21, CH3_SPOILER_QUOTE)]),
      5,
      NOW_ISO,
      NOW_ISO,
    );

    const fsrsState = JSON.stringify({
      ...createInitialFsrsCardState(NOW_ISO),
      due: '2026-12-10T00:00:00.000Z',
    });
    db.prepare(
      `INSERT INTO review_items (
        id, book_id, knowledge_object_id, fsrs_state_json, due_at,
        last_rating, last_verdict, state_version, created_at, updated_at
      ) VALUES ('ri-obj-1', ?, 'obj-1', ?, '2026-12-10T00:00:00.000Z', 'again', 'missed', 1, ?, ?)`,
    ).run(BOOK_ID, fsrsState, NOW_ISO, NOW_ISO);

    // Register loopback provider + model
    const provRes = await fetch(`${baseUrl}/v1/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-quiz',
        displayName: 'QuizStub',
        baseUrl: stubUrl,
        defaultProtocol: 'openai-chat',
        apiKey: 'stub-secret-key-for-quiz-test',
      }),
    });
    expect(provRes.status).toBe(201);
    const modelRes = await fetch(`${baseUrl}/v1/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-quiz',
        modelId: 'quiz-stub-model',
        contextWindow: 64000,
        maxOutput: 8192,
        enabled: true,
        tier: 'deep',
      }),
    });
    expect(modelRes.status).toBe(201);
    db.exec(
      "UPDATE runtime_settings SET ai_enabled=1, allow_ai_read_notes=0, timezone='UTC', daily_new=10, daily_total=20",
    );
  });

  afterEach(async () => {
    await server?.stop();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects reflective mode books on /quizzes endpoints with 409', async () => {
    const getRes = await fetch(
      `${baseUrl}/v1/books/${REFLECTIVE_BOOK_ID}/quizzes`,
    );
    expect(getRes.status).toBe(409);

    const postRes = await fetch(
      `${baseUrl}/v1/books/${REFLECTIVE_BOOK_ID}/quizzes`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scopeKind: 'read_chapters',
          lenses: ['fallacy_trap'],
          itemCount: 1,
        } satisfies CreateQuizSessionRequest),
      },
    );
    expect(postRes.status).toBe(409);
  });

  it('runs full lifecycle: create -> redact unanswered -> SSE grade (zero FSRS writes) -> followup -> idempotent sync-fsrs -> save-note', async () => {
    // 1. Create quiz session
    nextStubMode = 'generate';
    const createRes = await fetch(`${baseUrl}/v1/books/${BOOK_ID}/quizzes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scopeKind: 'read_chapters',
        lenses: ['fallacy_trap'],
        itemCount: 1,
        providerId: 'prov-quiz',
        model: 'quiz-stub-model',
      } satisfies CreateQuizSessionRequest),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as QuizSessionDetailResponse;
    expect(created.session.status).toBe('active');
    expect(created.session.allowedChapterIds).toEqual(['ch-1']);
    expect(created.items).toHaveLength(1);

    const itemId = created.items[0]!.id;
    const sessionId = created.session.id;

    // Anti-spoiler anchor stripping verified!
    expect(created.items[0]!.evidenceAnchors).toHaveLength(1);
    expect(created.items[0]!.evidenceAnchors[0]!.physicalPage).toBe(1);

    // 2. GET unanswered session MUST redact hiddenTruthStance, trapExplanation, referencePoints!
    const getRes = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}`,
    );
    expect(getRes.status).toBe(200);
    const detail = (await getRes.json()) as QuizSessionDetailResponse;
    expect(detail.items[0]!.revealedKey).toBeNull();
    expect(JSON.stringify(detail)).not.toContain('hiddenTruthStance');
    expect(JSON.stringify(detail)).not.toContain('trapExplanation');
    expect(JSON.stringify(detail)).not.toContain('R + W > N');

    // Follow-up before grading MUST fail with 409
    const earlyFollowup = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/followup`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Too early?' }),
      },
    );
    expect(earlyFollowup.status).toBe(409);

    // Missing userStance on fallacy_trap MUST fail with 400
    const badGrade = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-missing-stance',
          answerText: 'Because R+W must exceed N.',
        }),
      },
    );
    expect(badGrade.status).toBe(400);

    // Snapshot review_items & review_logs BEFORE grading for byte-for-byte zero-pollution assertion!
    const reviewItemsBefore = JSON.stringify(
      db.prepare('SELECT * FROM review_items ORDER BY id').all(),
    );
    const reviewLogsBefore = JSON.stringify(
      db.prepare('SELECT * FROM review_logs ORDER BY id').all(),
    );

    // 3. Stream SSE grade
    nextStubMode = 'grade_ok';
    const gradeRes = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-grade-1',
          userStance: 'flawed',
          answerText:
            '推理假设只需读一个节点即可保持强一致，但忽视了仲裁交集条件。',
          providerId: 'prov-quiz',
          model: 'quiz-stub-model',
        }),
      },
    );
    expect(gradeRes.status).toBe(200);
    expect(gradeRes.headers.get('content-type')).toContain('text/event-stream');
    const gradeBody = await gradeRes.text();
    const gradeEvents = parseSseEvents<QuizGradeStreamEvent>(gradeBody);
    expect(gradeEvents.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(gradeEvents.some((e) => e.type === 'text_delta')).toBe(true);
    // Raw verdict fence MUST NOT leak in text_delta!
    const streamedText = gradeEvents
      .filter(
        (e): e is { type: 'text_delta'; text: string } =>
          e.type === 'text_delta',
      )
      .map((e) => e.text)
      .join('');
    expect(streamedText).not.toContain('qiandu-quiz-verdict');
    expect(streamedText).toContain('仲裁集');

    const verdictEvent = gradeEvents.find((e) => e.type === 'verdict');
    expect(verdictEvent).toBeDefined();
    if (verdictEvent?.type === 'verdict') {
      expect(verdictEvent.sessionStatus).toBe('completed');
      expect(verdictEvent.item.groundedVerdict).toBe('partial');
      expect(verdictEvent.item.reasoningVerdict).toBe('coherent');
      expect(verdictEvent.item.weakObjectIds).toEqual(['obj-1']);
      expect(verdictEvent.item.revealedKey?.hiddenTruthStance).toBe('flawed');
      // Only verified in-fence JumpCard kept (ch-3 spoiler stripped!)
      expect(verdictEvent.item.jumpCards).toHaveLength(1);
      expect(verdictEvent.item.jumpCards[0]!.physicalPage).toBe(1);
    }

    // Verify upstream grade prompt injected canonicalTerms
    const gradePrompt = receivedPrompts[receivedPrompts.length - 1]!;
    expect(gradePrompt).toContain('canonicalTerms');
    expect(gradePrompt).toContain('反向传播');

    // RequestId idempotency returns same graded verdict without calling model again
    const promptsCountAfterGrade = receivedPrompts.length;
    const retryRes = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-grade-1',
          userStance: 'flawed',
          answerText: 'retry',
          providerId: 'prov-quiz',
          model: 'quiz-stub-model',
        }),
      },
    );
    expect(retryRes.status).toBe(200);
    const retryEvents = parseSseEvents<QuizGradeStreamEvent>(
      await retryRes.text(),
    );
    expect(retryEvents.some((e) => e.type === 'verdict')).toBe(true);
    expect(receivedPrompts.length).toBe(promptsCountAfterGrade);

    // 4. Follow-up SSE MUST NOT alter verdict or review_items/review_logs
    nextStubMode = 'followup_ok';
    const followupRes = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/followup`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: '网络分区时该如何取舍？',
          providerId: 'prov-quiz',
          model: 'quiz-stub-model',
        }),
      },
    );
    expect(followupRes.status).toBe(200);
    const followupEvents = parseSseEvents<QuizFollowupStreamEvent>(
      await followupRes.text(),
    );
    const doneFollowup = followupEvents.find((e) => e.type === 'done');
    expect(doneFollowup).toBeDefined();
    if (doneFollowup?.type === 'done') {
      expect(doneFollowup.item.followupMessages).toHaveLength(2);
      expect(doneFollowup.item.groundedVerdict).toBe('partial');
      expect(doneFollowup.item.reasoningVerdict).toBe('coherent');
    }

    // ZERO FSRS pollution assertion (byte-for-byte identical!)
    expect(
      JSON.stringify(
        db.prepare('SELECT * FROM review_items ORDER BY id').all(),
      ),
    ).toBe(reviewItemsBefore);
    expect(
      JSON.stringify(db.prepare('SELECT * FROM review_logs ORDER BY id').all()),
    ).toBe(reviewLogsBefore);

    // 5. Explicit one-way sync-fsrs updates review_items + sets fsrs_synced_at
    const syncRes1 = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/sync-fsrs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(syncRes1.status).toBe(200);
    const sync1 = (await syncRes1.json()) as SyncQuizItemFsrsResponse;
    expect(sync1.alreadySynced).toBe(false);
    expect(sync1.syncedObjectIds).toEqual(['obj-1']);
    expect(sync1.results[0]!.finalRating).toBe('hard'); // partial -> hard
    expect(sync1.fsrsSyncedAt).toBeTruthy();

    const logsAfterSync1 = db
      .prepare('SELECT COUNT(*) AS n FROM review_logs')
      .get() as { n: number };
    expect(logsAfterSync1.n).toBe(1);
    const itemAfterSync1 = db
      .prepare(
        'SELECT state_version, last_rating FROM review_items WHERE id = ?',
      )
      .get('ri-obj-1') as { state_version: number; last_rating: string };
    expect(itemAfterSync1.state_version).toBe(2);
    expect(itemAfterSync1.last_rating).toBe('hard');

    // Duplicate sync-fsrs MUST be idempotent!
    const syncRes2 = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/sync-fsrs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(syncRes2.status).toBe(200);
    const sync2 = (await syncRes2.json()) as SyncQuizItemFsrsResponse;
    expect(sync2.alreadySynced).toBe(true);
    expect(sync2.fsrsSyncedAt).toBe(sync1.fsrsSyncedAt);
    const logsAfterSync2 = db
      .prepare('SELECT COUNT(*) AS n FROM review_logs')
      .get() as { n: number };
    expect(logsAfterSync2.n).toBe(1);

    // 6. Save note is idempotent while note exists
    const noteRes1 = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/save-note`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );
    expect(noteRes1.status).toBe(200);
    const note1 = (await noteRes1.json()) as SaveQuizItemNoteResponse;
    expect(note1.alreadySaved).toBe(false);
    expect(note1.note.body).toContain('Quorum overlap trap');

    const noteRes2 = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${sessionId}/items/${itemId}/save-note`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );
    expect(noteRes2.status).toBe(200);
    const note2 = (await noteRes2.json()) as SaveQuizItemNoteResponse;
    expect(note2.alreadySaved).toBe(true);
    expect(note2.note.id).toBe(note1.note.id);

    // List sessions shows completed session
    const listRes = await fetch(`${baseUrl}/v1/books/${BOOK_ID}/quizzes`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as QuizSessionListResponse;
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]!.status).toBe('completed');
    expect(list.sessions[0]!.answeredCount).toBe(1);
  });

  it('marks session failed with redacted error when generation output is invalid', async () => {
    nextStubMode = 'generate_invalid';
    const res = await fetch(`${baseUrl}/v1/books/${BOOK_ID}/quizzes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scopeKind: 'read_chapters',
        lenses: ['core_skeleton'],
        itemCount: 1,
        providerId: 'prov-quiz',
        model: 'quiz-stub-model',
      } satisfies CreateQuizSessionRequest),
    });
    expect(res.status).toBe(422);

    const listRes = await fetch(`${baseUrl}/v1/books/${BOOK_ID}/quizzes`);
    const list = (await listRes.json()) as QuizSessionListResponse;
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]!.status).toBe('failed');
    expect(list.sessions[0]!.errorMessage).toBeTruthy();
    expect(list.sessions[0]!.errorMessage).not.toContain('stub-secret-key');
  });

  it('refuses to persist quiz grade when the book is soft-deleted while model call is in flight', async () => {
    nextStubMode = 'generate';
    const createRes = await fetch(`${baseUrl}/v1/books/${BOOK_ID}/quizzes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scopeKind: 'read_chapters',
        lenses: ['fallacy_trap'],
        itemCount: 1,
        providerId: 'prov-quiz',
        model: 'quiz-stub-model',
      } satisfies CreateQuizSessionRequest),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as QuizSessionDetailResponse;
    const itemId = created.items[0]!.id;

    nextStubMode = 'grade_ok';
    onBeforeStubRespond = () => {
      db.prepare('UPDATE books SET deleted_at = ? WHERE id = ?').run(
        NOW_ISO,
        BOOK_ID,
      );
    };

    const gradeRes = await fetch(
      `${baseUrl}/v1/books/${BOOK_ID}/quizzes/${created.session.id}/items/${itemId}/grade`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-grade-after-delete',
          userStance: 'flawed',
          answerText: '试图在删书后落库',
          providerId: 'prov-quiz',
          model: 'quiz-stub-model',
        }),
      },
    );
    const contentType = gradeRes.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const events = parseSseEvents<QuizGradeStreamEvent>(
        await gradeRes.text(),
      );
      expect(events.some((e) => e.type === 'error')).toBe(true);
      expect(events.some((e) => e.type === 'verdict')).toBe(false);
    } else {
      expect(gradeRes.status).toBe(404);
    }
    const row = db
      .prepare('SELECT answered_at FROM quiz_items WHERE id = ?')
      .get(itemId) as { answered_at: string | null };
    expect(row.answered_at).toBeNull();
  });
});
