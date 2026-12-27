import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  createInitialFsrsCardState,
  createManualClock,
  type QuoteAnchor,
} from '@qiandu/shared';
import { createServer as createViteServer } from 'vite';
import { expect, it } from 'vitest';
import { createQianduServer } from '../../server/src/http/server.ts';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

const NOW_ISO = '2026-12-20T12:00:00.000Z';
const COGNITIVE_BOOK_ID = 'book-quiz-e2e-cog';
const REFLECTIVE_BOOK_ID = 'book-quiz-e2e-refl';

const CH1_QUOTE =
  'Consistency guarantees depend on quorum overlap between reads and writes.';
const CH1_PAGE = `${CH1_QUOTE} When nodes fail or partition, availability trades off against strict linearizability.`;
const CH2_QUOTE =
  'Replication lag creates stale reads unless causal tokens track dependencies.';
const CH2_PAGE = `${CH2_QUOTE} Systems use vector clocks or Raft log indices to order concurrent updates.`;
const CH3_SPOILER_QUOTE =
  'SECRET_CHAPTER_3_SPOILER distributed snapshot consensus.';

function hasBrowser(): boolean {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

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

interface StubStats {
  generateCalls: number;
  gradeCalls: number;
}

async function startStubModelServer(): Promise<{
  server: Server;
  url: string;
  stats: StubStats;
}> {
  const stats: StubStats = { generateCalls: 0, gradeCalls: 0 };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    const parsed = JSON.parse(raw) as {
      stream?: boolean;
      messages?: { role: string; content: string }[];
    };
    const prompt = parsed.messages?.map((m) => m.content).join('\n') ?? '';

    const sendSse = (chunks: { reasoning?: string; content?: string }[]) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      for (const chunk of chunks) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-quiz-e2e',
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
          id: 'chatcmpl-quiz-e2e',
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
          id: 'chatcmpl-quiz-e2e',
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

    if (prompt.includes('qiandu-quiz-verdict')) {
      stats.gradeCalls += 1;
      const verdictJson = JSON.stringify({
        groundedVerdict: 'partial',
        reasoningVerdict: 'coherent',
        matchedObjectIds: [],
        weakObjectIds: ['obj-e2e-1'],
        evidenceAnchors: [
          { physicalPage: 1, quote: CH1_QUOTE },
          // Out-of-fence spoiler page must be stripped by server
          { physicalPage: 21, quote: CH3_SPOILER_QUOTE },
        ],
        followupPrompt: '如果节点发生网络分区，读仲裁集该如何取舍？',
      });
      const contentPrefix = '你准确指出了仲裁集交集条件被破坏的问题。\n\n';
      const fenceStart = '```qiandu-quiz-verdict\n';
      const fenceEnd = `${verdictJson}\n\`\`\``;
      if (parsed.stream) {
        sendSse([
          { reasoning: 'Checking stance against quorum overlap... ' },
          { content: contentPrefix },
          { content: fenceStart },
          { content: fenceEnd },
        ]);
      } else {
        sendJson(contentPrefix + fenceStart + fenceEnd);
      }
      return;
    }

    stats.generateCalls += 1;
    const payload = JSON.stringify({
      items: [
        {
          itemIndex: 0,
          lens: 'fallacy_trap',
          title: 'Quorum overlap trap',
          prompt:
            'If reads touch only one replica while writes touch a majority, strong consistency still holds.',
          requiresStanceChoice: true,
          hiddenTruthStance: 'flawed',
          trapExplanation:
            'Read and write quorums must intersect (R + W > N) to guarantee overlap.',
          referencePoints: ['必须满足 R + W > N 的仲裁交集前提'],
          evidenceAnchors: [
            { physicalPage: 1, quote: CH1_QUOTE },
            { physicalPage: 21, quote: CH3_SPOILER_QUOTE },
          ],
        },
        {
          itemIndex: 1,
          lens: 'boundary_failure',
          title: 'Causal token boundary',
          prompt:
            'Under which condition does replication lag stop being hidden by causal tokens?',
          requiresStanceChoice: false,
          hiddenTruthStance: null,
          trapExplanation: null,
          referencePoints: ['缺少依赖追踪或并发分支时会出现陈旧读'],
          evidenceAnchors: [{ physicalPage: 1, quote: CH1_QUOTE }],
        },
      ],
    });
    if (parsed.stream) sendSse([{ content: payload }]);
    else sendJson(payload);
  });
  await new Promise<void>((resolveListen) =>
    server.listen(0, '127.0.0.1', resolveListen),
  );
  const address = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${address.port}/v1`, stats };
}

it.skipIf(!hasBrowser())(
  'runs the quiz workshop end-to-end flow with sandbox isolation and explicit one-way review sync',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-quiz-e2e-'));
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-quiz-vite-'));
    const clock = createManualClock(NOW_ISO);
    const stub = await startStubModelServer();
    const qianduServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock,
      appVersion: 'test',
    });
    const { url: apiUrl } = await qianduServer.start();
    const vite = await createViteServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir,
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        proxy: { '/v1': { target: apiUrl, changeOrigin: false } },
      },
    });
    let browser: CdpBrowser | undefined;
    try {
      const db = qianduServer.getDatabase()!.db;
      db.exec(`
        INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, page_count, original_pdf_path, allow_outbound_content, reading_mode, cognitive_archetype, import_status, created_at, updated_at)
        VALUES
          ('${COGNITIVE_BOOK_ID}', 'hash-quiz-e2e-cog', 'Distributed Systems', 'ds.pdf', 100, 30, 'books/ds.pdf', 1, 'cognitive', 'system_tech', 'readable', '${NOW_ISO}', '${NOW_ISO}'),
          ('${REFLECTIVE_BOOK_ID}', 'hash-quiz-e2e-refl', 'Poetry Book', 'poetry.pdf', 100, 10, 'books/poetry.pdf', 1, 'reflective', 'general', 'readable', '${NOW_ISO}', '${NOW_ISO}');

        INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, prep_enabled, created_at)
        VALUES
          ('ch-e2e-1', '${COGNITIVE_BOOK_ID}', 0, 'Quorums', 1, 1, 10, '1', '10', 'outline', 1, 'content', 1, '${NOW_ISO}'),
          ('ch-e2e-2', '${COGNITIVE_BOOK_ID}', 1, 'Replication', 1, 11, 20, '11', '20', 'outline', 1, 'content', 1, '${NOW_ISO}'),
          ('ch-e2e-3', '${COGNITIVE_BOOK_ID}', 2, 'Snapshots', 1, 21, 30, '21', '30', 'outline', 1, 'content', 1, '${NOW_ISO}');

        INSERT INTO book_pages (book_id, physical_page, printed_page, layer_type, canonical_text, paragraphs_json, has_native_text, extracted_at)
        VALUES
          ('${COGNITIVE_BOOK_ID}', 1, '1', 'native', '${CH1_PAGE}', '[]', 1, '${NOW_ISO}'),
          ('${COGNITIVE_BOOK_ID}', 11, '11', 'native', '${CH2_PAGE}', '[]', 1, '${NOW_ISO}'),
          ('${COGNITIVE_BOOK_ID}', 21, '21', 'native', '${CH3_SPOILER_QUOTE}', '[]', 1, '${NOW_ISO}');

        INSERT INTO reading_progress (book_id, current_physical_page, current_chapter_id, last_stage, scroll_ratio, zoom, chapter_states_json, updated_at)
        VALUES ('${COGNITIVE_BOOK_ID}', 12, 'ch-e2e-2', 'reading', 0, 1, '{}', '${NOW_ISO}');
      `);

      db.prepare(
        `INSERT INTO knowledge_objects (
          id, book_id, chapter_id, chapter_seq, object_type, statement,
          anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at
        ) VALUES (?, ?, ?, 0, 'claim', ?, ?, 'scheduled', ?, 0, 1, ?, ?)`,
      ).run(
        'obj-e2e-1',
        COGNITIVE_BOOK_ID,
        'ch-e2e-1',
        '一致性取决于读写仲裁集的交集。',
        JSON.stringify([makeAnchor(1, CH1_QUOTE)]),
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
        ) VALUES ('ri-e2e-1', ?, 'obj-e2e-1', ?, '2026-12-10T00:00:00.000Z', 'again', 'missed', 1, ?, ?)`,
      ).run(COGNITIVE_BOOK_ID, fsrsState, NOW_ISO, NOW_ISO);

      const provRes = await fetch(`${apiUrl}/v1/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-quiz-e2e',
          displayName: 'QuizE2EStub',
          baseUrl: stub.url,
          defaultProtocol: 'openai-chat',
          apiKey: 'stub-secret-key-for-quiz-e2e',
        }),
      });
      expect(provRes.status).toBe(201);
      const modelRes = await fetch(`${apiUrl}/v1/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-quiz-e2e',
          modelId: 'quiz-e2e-model',
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
          tier: 'standard',
        }),
      });
      expect(modelRes.status).toBe(201);
      db.exec(
        "UPDATE runtime_settings SET ai_enabled=1, allow_ai_read_notes=0, timezone='UTC', daily_new=10, daily_total=20",
      );

      await vite.listen();
      const rootUrl = vite.resolvedUrls!.local[0]!;
      browser = await CdpBrowser.launch({ width: 1280, height: 860 });

      // 1. Reflective book detail MUST NOT show 「深度测验工坊」
      await browser.navigate(`${rootUrl}#/books/${REFLECTIVE_BOOK_ID}`);
      await browser.waitFor(
        'reflective book detail loaded',
        `document.body.innerText.includes('Poetry Book') && document.body.innerText.includes('进入阅读工作台')`,
        8000,
      );
      expect(
        await browser.evaluate(
          `document.body.innerText.includes('深度测验工坊')`,
        ),
      ).toBe(false);

      // 2. Cognitive book detail renders 「深度测验工坊」 and clicking navigates to #/books/:bookId/quiz
      await browser.evaluate(`location.hash = '#/books/${COGNITIVE_BOOK_ID}'`);
      await browser.waitFor(
        'cognitive book detail loaded with quiz entry',
        `document.body.innerText.includes('Distributed Systems') && [...document.querySelectorAll('a')].some(a => a.innerText.includes('深度测验工坊'))`,
        8000,
      );
      await browser.evaluate(
        `[...document.querySelectorAll('a')].find(a => a.innerText.includes('深度测验工坊')).click()`,
      );
      await browser.waitFor(
        'navigated to quiz workshop view',
        `location.hash === '#/books/${COGNITIVE_BOOK_ID}/quiz' && [...document.querySelectorAll('button')].some(b => b.innerText.includes('开始生成演练') && !b.disabled)`,
        8000,
      );

      // 3. Configure and generate a 2-item quiz session (fallacy_trap + boundary_failure)
      const countSet = await browser.evaluate<boolean>(`(() => {
        const el = document.querySelector('select') ?? document.querySelector('input[type="number"]');
        if (!el) return false;
        if (el.tagName === 'SELECT') {
          const hasTwo = [...el.options].some(o => o.value === '2');
          if (!hasTwo) return false;
          el.value = '2';
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        setter?.call(el, '2');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      expect(countSet, 'quiz config form should allow selecting 2 items').toBe(
        true,
      );

      await browser.evaluate(
        `[...document.querySelectorAll('button')].find(b => b.innerText.includes('开始生成演练')).click()`,
      );
      await browser.waitFor(
        '2-item quiz session generated',
        `document.body.innerText.includes('Quorum overlap trap') && document.querySelectorAll('nav[aria-label="题目导航"] button').length === 2`,
        10000,
      );
      expect(stub.stats.generateCalls).toBe(1);

      // Item numbering should be 1-based (1, 2)
      expect(
        await browser.evaluate<string[]>(
          `[...document.querySelectorAll('nav[aria-label="题目导航"] button')].map(b => b.innerText.trim())`,
        ),
      ).toEqual(['1 ·', '2 ·']);

      // 4. Unanswered fallacy_trap requires selecting a stance before submit is enabled
      await browser.evaluate(`(() => {
        const textarea = document.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value').set;
        setter.call(textarea, '读仲裁集和写仲裁集没有交集，无法保证强一致性。');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      expect(
        await browser.evaluate<boolean>(
          `[...document.querySelectorAll('button')].find(b => b.innerText.includes('提交回答')).disabled`,
        ),
      ).toBe(true);

      // Switching to item 2 must NOT leak item 1's draft answer
      await browser.evaluate(
        `document.querySelectorAll('nav[aria-label="题目导航"] button')[1].click()`,
      );
      await browser.waitFor(
        'switched to item 2',
        `document.body.innerText.includes('Causal token boundary')`,
        5000,
      );
      expect(
        await browser.evaluate<string>(
          `document.querySelector('textarea').value`,
        ),
      ).toBe('');
      await browser.evaluate(
        `document.querySelectorAll('nav[aria-label="题目导航"] button')[0].click()`,
      );
      await browser.waitFor(
        'switched back to item 1',
        `document.body.innerText.includes('Quorum overlap trap')`,
        5000,
      );

      // Re-enter answer and select stance 「存在隐蔽漏洞」
      await browser.evaluate(`(() => {
        const textarea = document.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value').set;
        setter.call(textarea, '读仲裁集和写仲裁集没有交集，无法保证强一致性。');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        [...document.querySelectorAll('label')].find(l => l.innerText.includes('存在隐蔽漏洞')).querySelector('input').click();
      })()`);
      expect(
        await browser.evaluate<boolean>(
          `[...document.querySelectorAll('button')].find(b => b.innerText.includes('提交回答')).disabled`,
        ),
      ).toBe(false);

      // Snapshot review_items & review_logs before grading (sandbox guarantee)
      const reviewItemsBefore = JSON.stringify(
        db.prepare('SELECT * FROM review_items ORDER BY id').all(),
      );
      const reviewLogsBefore = JSON.stringify(
        db.prepare('SELECT * FROM review_logs ORDER BY id').all(),
      );

      // 5. Submit and wait for SSE dual verdicts rendered in QuizVerdictCard
      await browser.evaluate(
        `[...document.querySelectorAll('button')].find(b => b.innerText.includes('提交回答')).click()`,
      );
      await browser.waitFor(
        'dual verdicts rendered',
        `document.body.innerText.includes('原书原理锚定') && document.body.innerText.includes('部分到位') && document.body.innerText.includes('推演逻辑自洽') && document.body.innerText.includes('自洽')`,
        10000,
      );
      expect(stub.stats.gradeCalls).toBe(1);

      const verdictText = await browser.evaluate<string>(
        'document.body.innerText',
      );
      expect(verdictText).toContain('你准确指出了仲裁集交集条件被破坏的问题');
      expect(verdictText).toContain('第 1 页');
      expect(verdictText).not.toContain('SECRET_CHAPTER_3_SPOILER');
      expect(verdictText).not.toContain('qiandu-quiz-verdict');

      // Verify ZERO mutations to review_items & review_logs after grading
      expect(
        JSON.stringify(
          db.prepare('SELECT * FROM review_items ORDER BY id').all(),
        ),
      ).toBe(reviewItemsBefore);
      expect(
        JSON.stringify(
          db.prepare('SELECT * FROM review_logs ORDER BY id').all(),
        ),
      ).toBe(reviewLogsBefore);

      // 6. Click 「加入近期复习」 for explicit one-way sync
      await browser.evaluate(
        `[...document.querySelectorAll('button')].find(b => b.innerText.includes('加入近期复习')).click()`,
      );
      await browser.waitFor(
        'button locked to synced state',
        `[...document.querySelectorAll('button')].some(b => b.innerText.includes('✓ 已同步至复习进度') && b.disabled)`,
        8000,
      );

      const syncedRow = db
        .prepare(
          'SELECT fsrs_synced_at FROM quiz_items WHERE item_index = 0 AND book_id = ?',
        )
        .get(COGNITIVE_BOOK_ID) as
        { fsrs_synced_at: string | null } | undefined;
      expect(syncedRow?.fsrs_synced_at).toBeTruthy();

      const reviewItemAfter = db
        .prepare(
          'SELECT state_version, last_rating FROM review_items WHERE id = ?',
        )
        .get('ri-e2e-1') as { state_version: number; last_rating: string };
      expect(reviewItemAfter.state_version).toBe(2);
      expect(reviewItemAfter.last_rating).toBe('hard');

      const reviewLogCount = db
        .prepare('SELECT COUNT(*) AS n FROM review_logs')
        .get() as { n: number };
      expect(reviewLogCount.n).toBe(1);
    } finally {
      await browser?.close();
      await vite.close();
      await qianduServer.stop();
      await new Promise<void>((resolveClose) =>
        stub.server.close(() => resolveClose()),
      );
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  60000,
);
