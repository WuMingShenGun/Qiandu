import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { prepAnswer, sourceText } from '../../apps/server/test/prep-model.ts';

export async function p2Fixture(url: string, resources: AsyncDisposableStack) {
  const key = randomUUID();
  const failureMarker = randomUUID();
  const prompts: string[] = [];
  const vectors: string[] = [];
  const searches: string[] = [];
  const failedEmbeddings: { input: string; model: string }[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end();
      return;
    }
    const body = JSON.parse(raw);
    const json = (data: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(data));
    if (req.url === '/v1/embeddings') {
      vectors.push(body.input);
      if (body.model === 'fail-probe') {
        failedEmbeddings.push({ input: body.input, model: body.model });
        return res.writeHead(503).end(`${key}:${failureMarker}`);
      }
      return json({ data: [{ embedding: Array(64).fill(1) }] });
    }
    if (req.url === '/v1/tools/search') {
      searches.push(body.query);
      return json({
        results: [
          {
            title: 'Memory journal',
            url: 'https://example.org/recall',
            snippet: 'Recall study',
          },
        ],
      });
    }
    if (req.url !== '/v1/chat/completions' || body.tools)
      return res.writeHead(400).end();
    const prompt: string = body.messages[0].content;
    prompts.push(raw);
    const answer = prompt.includes('Task prep-')
      ? prepAnswer(prompt)
      : prompt.includes('Task reflective-infer')
        ? { subGenre: 'memoir' }
        : prompt.includes('Task reflective-entry')
          ? { facts: ['这是一段回忆叙事。', '这段文字涉及练习。'] }
          : prompt.includes('批注分类')
            ? { substantial: true, category: 'question' }
            : prompt.includes('整理本书')
              ? {
                  summary: '作者提到了练习。可以留意这里的条件。',
                  citations: [{ physicalPage: 1, quote: sourceText }],
                }
              : null;
    const content = answer
      ? JSON.stringify(answer)
      : '读后回应 [B1] [B2] [N1] [W1] [B99]';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, '127.0.0.1', resolve),
  );
  resources.defer(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  async function api<Result>(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    status = 200,
  ) {
    const pdf = body instanceof Uint8Array;
    const response = await fetch(`${url}/v1/${path}`, {
      method,
      headers: pdf
        ? { 'content-type': 'application/pdf', 'x-filename': 'Practice.pdf' }
        : { 'content-type': 'application/json' },
      body: pdf ? Uint8Array.from(body) : JSON.stringify(body),
    });
    const text = await response.text();
    assert(!text.includes(key));
    assert.equal(response.status, status, `${path}: ${text}`);
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      assert(
        text.includes(
          path.endsWith('/events') ? '"status":"succeeded"' : 'event: done',
        ),
        text,
      );
      return text as Result;
    }
    return JSON.parse(text) as Result;
  }
  await api(
    'providers',
    {
      id: 'loop',
      displayName: 'Loop',
      baseUrl: baseUrl + '/v1',
      defaultProtocol: 'openai-chat',
      apiKey: key,
    },
    'POST',
    201,
  );
  const { model } = await api<{ model: { id: string } }>(
    'models',
    {
      providerId: 'loop',
      modelId: 'loop-model',
      tier: 'fast',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    },
    'POST',
    201,
  );
  await api(
    'models/routing-defaults',
    {
      slots: ['fast', 'standard', 'deep'].map((tier) => ({
        tier,
        catalogModelId: model.id,
      })),
    },
    'PUT',
  );
  return {
    api,
    baseUrl,
    key,
    failureMarker,
    prompts,
    vectors,
    searches,
    failedEmbeddings,
  };
}
