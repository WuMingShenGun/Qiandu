import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  buildChatMessagesRoute,
  buildChatThreadRoute,
  buildReflectiveDialogueRoute,
  MODEL_API_ROUTES,
  createManualClock,
  type ApiErrorBody,
  type CapabilitiesResponse,
  type GatewayStreamEvent,
  type ModelInvokeResponse,
  type ModelPresetsResponse,
  type ModelResponse,
  type ModelsListResponse,
  type ProtocolProbeResponse,
  type ProviderResponse,
  type ProviderTestResponse,
  type ProvidersListResponse,
  type UpstreamModelsResponse,
  type UsageLogsResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const upstreamServers: Server[] = [];
let chatRequestHits = 0;
let latestChatPayload: unknown = null;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startUpstreamStub(
  handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void,
): Promise<{ url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown = null;
      if (raw.length > 0) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      handler(req, res, parsed);
    });
  });
  upstreamServers.push(server);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${addr.port}` };
}

function parseSseEvents(rawSse: string): GatewayStreamEvent[] {
  const events: GatewayStreamEvent[] = [];
  const blocks = rawSse.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (dataLines.length > 0) {
      events.push(JSON.parse(dataLines.join('\n')) as GatewayStreamEvent);
    }
  }
  return events;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (upstreamServers.length > 0) {
    const srv = upstreamServers.pop();
    if (srv) {
      await new Promise<void>((resolveClose) => {
        srv.closeAllConnections?.();
        srv.close(() => resolveClose());
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('HTTP model gateway endpoints, auth/CSRF guards, capabilities, probe, SSE streaming, and usage logs', () => {
  it('enforces auth & CSRF guards, manages encrypted providers/models, updates /v1/capabilities immediately, and supports capability confirmation + reorder + probe + 4-protocol SSE invoke', async () => {
    const secretKey = 'sk-e2e-top-secret-key-8842';
    const upstream = await startUpstreamStub((req, res, body) => {
      if (req.url === '/openai/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'gpt-4o',
                context_length: 128_000,
                max_output_tokens: 16_384,
              },
              { id: 'claude-sonnet-4' },
            ],
          }),
        );
        return;
      }

      if (req.url === '/openai/v1/chat/completions') {
        chatRequestHits += 1;
        latestChatPayload = body;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'chat-thought' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'chat-answer' } }], usage: { prompt_tokens: 40, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }

      if (req.url === '/openai/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'responses-answer' })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 33, output_tokens: 11 } } })}\n\n`,
        );
        res.end();
        return;
      }

      if (req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 8 } } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'claude-thought' } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'claude-answer' } })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 15 } })}\n\n`,
        );
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        return;
      }

      if (req.url?.includes('/google/v1beta/models/')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'gemini-thought', thought: true },
                    { text: 'gemini-answer' },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 60,
              candidatesTokenCount: 18,
              cachedContentTokenCount: 12,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `Unknown route with secret ${secretKey}` },
        }),
      );
    });

    const clock = createManualClock('2026-12-14T18:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-models-http-data-'),
      webDistDir: makeTempDir('qiandu-models-http-web-'),
      authMode: 'password',
      ownerPassword: 'models-owner-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Unauthenticated requests fail closed with 401.
    expect((await fetch(`${url}${MODEL_API_ROUTES.presets}`)).status).toBe(401);
    expect((await fetch(`${url}${MODEL_API_ROUTES.providers}`)).status).toBe(
      401,
    );
    expect((await fetch(`${url}${MODEL_API_ROUTES.usageLogs}`)).status).toBe(
      401,
    );

    // Log in.
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'models-owner-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // 2. Cross-site mutating request rejected by existing CSRF/Origin guard (403).
    const csrfBlocked = await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ displayName: 'Evil' }),
    });
    expect(csrfBlocked.status).toBe(403);

    // 3. Built-in editable presets available via GET /v1/models/presets.
    const presetsRes = await fetch(`${url}${MODEL_API_ROUTES.presets}`, {
      headers: { cookie },
    });
    expect(presetsRes.status).toBe(200);
    const presetsBody = (await presetsRes.json()) as ModelPresetsResponse;
    expect(presetsBody.presets.map((p) => p.id)).toContain('opencode-go');
    expect(presetsBody.presets).toHaveLength(8);

    // 4. Create multi-protocol provider with secret API key -> response exposes ONLY tail-4 mask.
    const createProvRes = await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        id: 'opencode-go',
        displayName: 'OpenCode Go',
        preset: 'opencode-go',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/openai/v1`,
        protocolBaseUrls: {
          'openai-chat': `${upstream.url}/openai/v1`,
          'openai-responses': `${upstream.url}/openai/v1`,
          'anthropic-messages': `${upstream.url}/anthropic/v1`,
          gemini: `${upstream.url}/google/v1beta`,
        },
        apiKey: secretKey,
      }),
    });
    expect(createProvRes.status).toBe(201);
    const createProvText = await createProvRes.text();
    expect(createProvText).not.toContain(secretKey);
    const createdProv = (JSON.parse(createProvText) as ProviderResponse)
      .provider;
    expect(createdProv.hasApiKey).toBe(true);
    expect(createdProv.apiKeyMasked).toBe('****8842');

    // Test provider connectivity & fetch upstream models.
    const testProvRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/opencode-go/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({}),
      },
    );
    expect(testProvRes.status).toBe(200);
    const testProvBody = (await testProvRes.json()) as ProviderTestResponse;
    expect(testProvBody.ok).toBe(true);
    expect(testProvBody.modelCount).toBe(2);

    const upstreamModelsRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/opencode-go/upstream-models`,
      { headers: { cookie } },
    );
    expect(upstreamModelsRes.status).toBe(200);
    const upstreamModelsBody =
      (await upstreamModelsRes.json()) as UpstreamModelsResponse;
    expect(upstreamModelsBody.supported).toBe(true);
    expect(upstreamModelsBody.models.map((m) => m.id)).toEqual([
      'gpt-4o',
      'claude-sonnet-4',
    ]);

    const d9Res = await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        providerId: 'opencode-go',
        modelId: 'gpt-4o',
      }),
    });
    expect(d9Res.status).toBe(201);
    const d9Model = ((await d9Res.json()) as ModelResponse).model;
    expect(d9Model.id).toBe('opencode-go/gpt-4o');
    expect(d9Model.capabilitySource).toBe('known');
    expect(d9Model.enabled).toBe(true);
    expect(d9Model.contextWindow).toBe(128_000);
    expect(d9Model.maxOutput).toBe(16_384);

    const capsBeforeConfirm = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(capsBeforeConfirm.features.prep).toEqual({
      available: true,
      reason: null,
    });

    const blockedEnable = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(d9Model.id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(blockedEnable.status).toBe(200);
    expect(((await blockedEnable.json()) as ModelResponse).model.enabled).toBe(
      true,
    );

    const confirmRes = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(d9Model.id)}/confirm-capabilities`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ enable: true }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmedModel = ((await confirmRes.json()) as ModelResponse).model;
    expect(confirmedModel.capabilitySource).toBe('manual');
    expect(confirmedModel.enabled).toBe(true);

    const capsAfterConfirm = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(capsAfterConfirm.features.prep).toEqual({
      available: true,
      reason: null,
    });
    expect(capsAfterConfirm.models[0]).toMatchObject({
      id: 'opencode-go/gpt-4o',
      available: true,
      reason: null,
    });

    // Add 3 more heterogeneous models under the SAME provider (responses, anthropic, gemini).
    const extraModels = [
      { modelId: 'o3-mini', protocol: 'openai-responses' },
      { modelId: 'claude-sonnet-4', protocol: 'anthropic-messages' },
      { modelId: 'gemini-2.5-pro', protocol: 'gemini' },
    ] as const;

    for (const item of extraModels) {
      const res = await fetch(`${url}${MODEL_API_ROUTES.models}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          providerId: 'opencode-go',
          modelId: item.modelId,
          protocol: item.protocol,
          contextWindow: 200_000,
          maxOutput: 16_384,
          enabled: true,
        }),
      });
      expect(res.status).toBe(201);
    }

    // Reorder models.
    const reorderRes = await fetch(`${url}${MODEL_API_ROUTES.modelsReorder}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        orderedIds: [
          'opencode-go/gemini-2.5-pro',
          'opencode-go/claude-sonnet-4',
          'opencode-go/o3-mini',
          'opencode-go/gpt-4o',
        ],
      }),
    });
    expect(reorderRes.status).toBe(200);
    const reordered = ((await reorderRes.json()) as ModelsListResponse).models;
    expect(reordered.map((m) => m.modelId)).toEqual([
      'gemini-2.5-pro',
      'claude-sonnet-4',
      'o3-mini',
      'gpt-4o',
    ]);

    // 6. Read-only 4-protocol probe flags 4/4 translation gateway warning without mutating stored model.
    const probeRes = await fetch(`${url}${MODEL_API_ROUTES.modelsProbe}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        providerId: 'opencode-go',
        modelId: 'claude-sonnet-4',
      }),
    });
    expect(probeRes.status).toBe(200);
    const probeBody = (await probeRes.json()) as ProtocolProbeResponse;
    expect(probeBody.possibleTranslationGateway).toBe(true);
    expect(probeBody.warning).toContain('可能是转译网关');
    expect(probeBody.results.every((r) => r.ok)).toBe(true);

    const db = server.getDatabase()!.db;
    const now = clock.toIsoString();
    db.prepare(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,
        reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at)
       VALUES ('chat-http-book','chat-http-hash','HTTP 体悟书','chat-http.pdf',1,'books/chat-http.pdf',
        'reflective','literature',1,1,'readable',?,?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,
        start_printed_page,end_printed_page,source,confidence,created_at)
       VALUES ('chat-http-chapter','chat-http-book',0,'第一章',1,1,1,'1','1','outline',1,?)`,
    ).run(now);
    const passage = '读者真实读到的这段文字，足以作为体悟对话的停顿位置。';
    db.prepare(
      `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,
        paragraphs_json,has_native_text,char_count,extracted_at,height)
       VALUES ('chat-http-book',1,'native','1',?,?,1,?,?,850)`,
    ).run(
      passage,
      JSON.stringify([
        {
          index: 0,
          text: passage,
          startOffset: 0,
          endOffset: passage.length,
          yTop: 800,
          yBottom: 700,
          fontSize: 12,
          lineCount: 1,
        },
      ]),
      passage.length,
      now,
    );
    const savedProgress = await fetch(
      `${url}/v1/books/chat-http-book/progress`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          currentPhysicalPage: 1,
          currentChapterId: 'chat-http-chapter',
          scrollRatio: 0.05,
          zoom: 1,
        }),
      },
    );
    expect(savedProgress.status).toBe(200);
    const savedProgressBody = (await savedProgress.json()) as {
      progress: { pausePoint: { firstSentence: string } };
    };
    expect(savedProgressBody.progress.pausePoint.firstSentence).toContain(
      '读者真实读到',
    );

    const hitsBeforeDialogue = chatRequestHits;
    const dialogueRes = await fetch(
      `${url}${buildReflectiveDialogueRoute('chat-http-book')}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ chapterId: 'chat-http-chapter' }),
      },
    );
    expect(dialogueRes.status).toBe(200);
    const dialogue = (await dialogueRes.json()) as {
      isEmptyState: boolean;
      openingText: string;
      thread: { id: string };
    };
    expect(dialogue.isEmptyState).toBe(false);
    expect(dialogue.openingText).toContain('读者真实读到');
    expect(chatRequestHits).toBe(hitsBeforeDialogue);
    const chatTurn = {
      requestId: 'http-reflective-turn-1',
      content: '我读到这里想起了自己的经历。',
      model: 'gpt-4o',
    };
    const chatRes = await fetch(
      `${url}${buildChatMessagesRoute(dialogue.thread.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(chatTurn),
      },
    );
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get('content-type')).toContain('text/event-stream');
    const chatRaw = await chatRes.text();
    expect(chatRaw).toContain('event: text_delta');
    const chatFrames = chatRaw
      .replace(/\r\n/g, '\n')
      .split('\n\n')
      .filter((frame) => frame.includes('data: '))
      .map(
        (frame) =>
          JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as {
            type: string;
            message?: {
              content: string;
              modelMeta: { modelId: string };
              usage: {
                inputTokens: number;
                outputTokens: number;
                cacheHitTokens: number;
                cacheWriteTokens: number;
              };
            };
          },
      );
    const chatDone = chatFrames.find((frame) => frame.type === 'done')!;
    expect(chatDone.message).toMatchObject({
      content: 'chat-answer',
      modelMeta: { modelId: 'gpt-4o' },
      usage: { inputTokens: 40, outputTokens: 10, cacheHitTokens: 5 },
    });
    expect(chatDone.message?.usage.cacheWriteTokens).toBe(0);
    expect(chatRequestHits).toBe(hitsBeforeDialogue + 1);
    expect(latestChatPayload).toMatchObject({
      model: 'gpt-4o',
      stream: true,
      max_tokens: 16_384,
    });
    expect(latestChatPayload).not.toHaveProperty('tools');
    const resumed = await fetch(
      `${url}${buildChatThreadRoute(dialogue.thread.id)}`,
      {
        headers: { cookie },
      },
    );
    const resumedBody = (await resumed.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(resumedBody.messages.map((message) => message.role)).toEqual([
      'assistant',
      'user',
      'assistant',
    ]);
    expect(
      db.prepare('SELECT count(*) AS count FROM learning_events').get()?.count,
    ).toBe(0);
    const replay = await fetch(
      `${url}${buildChatMessagesRoute(dialogue.thread.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(chatTurn),
      },
    );
    expect((await replay.text()).match(/event: done/g)).toHaveLength(1);
    expect(chatRequestHits).toBe(hitsBeforeDialogue + 1);

    // 7. Invoke over SSE streaming for Anthropic & Gemini, and non-streaming JSON for Chat & Responses.
    const sseRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        requestId: 'http-sse-claude-1',
        model: 'claude-sonnet-4',
        taskType: 'chat',
        stream: true,
        messages: [{ role: 'user', content: 'Hello Claude' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseRaw = await sseRes.text();
    expect(sseRaw).not.toContain(secretKey);
    const sseEvents = parseSseEvents(sseRaw);
    expect(sseEvents.map((e) => e.type)).toEqual([
      'thought_delta',
      'text_delta',
      'done',
    ]);
    const doneEvent = sseEvents[2]!;
    if (doneEvent.type === 'done') {
      expect(doneEvent.usage).toEqual({
        inputTokens: 50,
        outputTokens: 15,
        cacheHitTokens: 20,
        cacheWriteTokens: 8,
        usageEstimated: false,
      });
      expect(doneEvent.execution?.protocol).toBe('anthropic-messages');
    }

    // Non-streaming JSON invoke on Gemini model under the SAME provider.
    const geminiRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        requestId: 'http-json-gemini-1',
        model: 'gemini-2.5-pro',
        taskType: 'learn',
        stream: false,
        messages: [{ role: 'user', content: 'Hello Gemini' }],
      }),
    });
    expect(geminiRes.status).toBe(200);
    const geminiBody = (await geminiRes.json()) as ModelInvokeResponse;
    expect(geminiBody.text).toBe('gemini-answer');
    expect(geminiBody.thought).toBe('gemini-thought');
    expect(geminiBody.execution.protocol).toBe('gemini');
    expect(geminiBody.usage.cacheHitTokens).toBe(12);

    // Same requestId with different payload -> 409 SUBMISSION_CONFLICT.
    const conflictRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        requestId: 'http-json-gemini-1',
        model: 'gemini-2.5-pro',
        taskType: 'learn',
        stream: false,
        messages: [{ role: 'user', content: 'Changed payload' }],
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as ApiErrorBody).error.code).toBe(
      'SUBMISSION_CONFLICT',
    );

    // 8. Query recorded usage logs via GET /v1/usage/logs.
    const usageRes = await fetch(`${url}${MODEL_API_ROUTES.usageLogs}`, {
      headers: { cookie },
    });
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as UsageLogsResponse;
    expect(usageBody.logs).toHaveLength(3);
    expect(usageBody.logs.map((l) => l.modelId).sort()).toEqual([
      'claude-sonnet-4',
      'gemini-2.5-pro',
      'gpt-4o',
    ]);
    // bookId query filter returns only logs matching that bookId (empty here since none had bookId).
    const filteredUsageRes = await fetch(
      `${url}${MODEL_API_ROUTES.usageLogs}?bookId=nonexistent-book`,
      { headers: { cookie } },
    );
    expect(filteredUsageRes.status).toBe(200);
    const filteredUsageBody =
      (await filteredUsageRes.json()) as UsageLogsResponse;
    expect(filteredUsageBody.logs).toHaveLength(0);

    // 9. Verify provider list never exposes plaintext key and DELETE cascades cleanly.
    const listProvRes = await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      headers: { cookie },
    });
    const listProvText = await listProvRes.text();
    expect(listProvText).not.toContain(secretKey);
    expect(
      (JSON.parse(listProvText) as ProvidersListResponse).providers,
    ).toHaveLength(1);

    const deleteProvRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/opencode-go`,
      { method: 'DELETE', headers: { cookie } },
    );
    expect(deleteProvRes.status).toBe(200);

    // Capabilities immediately drops back to provider_not_configured!
    const capsAfterDelete = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(capsAfterDelete.models).toEqual([]);
    expect(capsAfterDelete.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
  });

  it('emits sanitized SSE error events on mid-stream upstream error, refuses silent model swap with canSwitchModel=true, and executes explicit allowFallback failover over live HTTP', async () => {
    const leakedKey = 'sk-stream-leak-test-5511';

    const upstream = await startUpstreamStub((req, res) => {
      if (req.url === '/stream-err/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ error: { message: `upstream crashed using ${leakedKey}` } })}\n\n`,
        );
        res.end();
        return;
      }
      if (req.url === '/p1/chat/completions') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: `bad request with key ${leakedKey}` },
          }),
        );
        return;
      }
      if (req.url === '/p2/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'fallback-provider-ok' } }],
            usage: { prompt_tokens: 15, completion_tokens: 8 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const clock = createManualClock('2026-12-14T19:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-models-err-data-'),
      webDistDir: makeTempDir('qiandu-models-err-web-'),
      authMode: 'none',
      clock,
      gateway: { maxRetries: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-stream-err',
        displayName: 'StreamErr',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/stream-err`,
        apiKey: leakedKey,
      }),
    });
    await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-stream-err',
        modelId: 'err-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      }),
    });

    // Mid-stream SSE error emits sanitized error event with zero API key leakage.
    const sseErrRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'sse-err-1',
        model: 'err-model',
        taskType: 'chat',
        stream: true,
        messages: [{ role: 'user', content: 'trigger error' }],
      }),
    });
    expect(sseErrRes.status).toBe(200);
    const sseErrRaw = await sseErrRes.text();
    expect(sseErrRaw).not.toContain(leakedKey);
    const sseErrEvents = parseSseEvents(sseErrRaw);
    expect(sseErrEvents.map((e) => e.type)).toEqual(['text_delta', 'error']);
    const errEv = sseErrEvents[1]!;
    if (errEv.type === 'error') {
      expect(errEv.code).toBe('MODEL_UNAVAILABLE');
      expect(errEv.canSwitchModel).toBe(true);
      expect(errEv.message).not.toContain(leakedKey);
    }

    // Explicit allowFallback=true routes to second provider for same logical modelId.
    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-p1',
        displayName: 'Primary One',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/p1`,
        apiKey: leakedKey,
        allowFallback: false,
        sortOrder: 0,
      }),
    });
    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-p2',
        displayName: 'Backup Two',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/p2`,
        sortOrder: 1,
      }),
    });
    for (const pid of ['prov-p1', 'prov-p2']) {
      await fetch(`${url}${MODEL_API_ROUTES.models}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId: pid,
          modelId: 'failover-model',
          contextWindow: 128_000,
          maxOutput: 8_192,
        }),
      });
    }

    // With allowFallback=false -> 503 MODEL_UNAVAILABLE with canSwitchModel=true & zero key leak.
    const noFbRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'http-no-fb',
        model: 'failover-model',
        taskType: 'chat',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(noFbRes.status).toBe(503);
    const noFbText = await noFbRes.text();
    expect(noFbText).not.toContain(leakedKey);
    const noFbBody = JSON.parse(noFbText) as ApiErrorBody;
    expect(noFbBody.error.code).toBe('MODEL_UNAVAILABLE');
    expect(noFbBody.error.category).toBe('model_unavailable');
    expect(noFbBody.error.canSwitchModel).toBe(true);

    // Enable allowFallback=true -> succeeds via Backup Two with fallbackUsed=true!
    await fetch(`${url}${MODEL_API_ROUTES.providers}/prov-p1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowFallback: true }),
    });
    const fbRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'http-yes-fb',
        model: 'failover-model',
        taskType: 'chat',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(fbRes.status).toBe(200);
    const fbBody = (await fbRes.json()) as ModelInvokeResponse;
    expect(fbBody.text).toBe('fallback-provider-ok');
    expect(fbBody.execution).toMatchObject({
      providerId: 'prov-p2',
      providerName: 'Backup Two',
      modelId: 'failover-model',
      fallbackUsed: true,
    });
  });

  it('preserves benign prose like password=/token: in LLM output while redacting registered secrets, and keeps full pattern redaction on errors', async () => {
    const registeredKey = 'sk-real-provider-secret-6543';
    const proseText = `Explain auth safely: password=demo123 and token: sample_abc should be rotated; key=${registeredKey}`;
    const proseThought = 'Consider password=example and token: conceptual';

    const upstream = await startUpstreamStub((req, res) => {
      if (req.url === '/prose/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: proseThought } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: proseText } }], usage: { prompt_tokens: 10, completion_tokens: 20 } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      if (req.url === '/err/chat/completions') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Auth failure password=upstreamSecret99 token: rawUpstreamTok ${registeredKey}`,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-prose-redaction-data-'),
      webDistDir: makeTempDir('qiandu-prose-redaction-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T20:00:00.000Z'),
      gateway: { maxRetries: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-prose',
        displayName: 'ProseProvider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/prose`,
        apiKey: registeredKey,
      }),
    });
    await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-prose',
        modelId: 'prose-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      }),
    });

    // 1. Non-streaming JSON invoke preserves benign prose but redacts registered key.
    const jsonRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'prose-json-1',
        model: 'prose-model',
        taskType: 'chat',
        stream: false,
        messages: [{ role: 'user', content: 'explain password= and token:' }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as ModelInvokeResponse;
    expect(jsonBody.text).toContain('password=demo123');
    expect(jsonBody.text).toContain('token: sample_abc');
    expect(jsonBody.text).not.toContain(registeredKey);
    expect(jsonBody.thought).toContain('password=example');
    expect(jsonBody.thought).toContain('token: conceptual');

    // 2. Idempotent replay also preserves benign prose and never leaks registered key.
    const replayRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'prose-json-1',
        model: 'prose-model',
        taskType: 'chat',
        stream: false,
        messages: [{ role: 'user', content: 'explain password= and token:' }],
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as ModelInvokeResponse;
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.text).toContain('password=demo123');
    expect(replayBody.text).toContain('token: sample_abc');
    expect(replayBody.text).not.toContain(registeredKey);

    // 3. Streaming SSE invoke preserves benign prose while redacting registered key.
    const sseRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'prose-sse-1',
        model: 'prose-model',
        taskType: 'chat',
        stream: true,
        messages: [{ role: 'user', content: 'stream prose' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('password=demo123');
    expect(sseText).toContain('token: sample_abc');
    expect(sseText).not.toContain(registeredKey);

    // 4. Error responses STILL apply full pattern + value redaction.
    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-err',
        displayName: 'ErrProvider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/err`,
        apiKey: registeredKey,
      }),
    });
    await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-err',
        modelId: 'err-pattern-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      }),
    });

    const errRes = await fetch(`${url}${MODEL_API_ROUTES.modelsInvoke}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'prose-err-1',
        model: 'err-pattern-model',
        taskType: 'chat',
        stream: false,
        messages: [{ role: 'user', content: 'fail' }],
      }),
    });
    expect(errRes.status).toBe(503);
    const errText = await errRes.text();
    expect(errText).not.toContain('upstreamSecret99');
    expect(errText).not.toContain('rawUpstreamTok');
    expect(errText).not.toContain(registeredKey);
  });

  it('keeps GET upstream-models strictly read-only, exposes CSRF-protected POST sync-capabilities, and returns 400 VALIDATION_ERROR on malformed body types instead of 500', async () => {
    const upstream = await startUpstreamStub((req, res) => {
      if (req.url === '/openai/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'sync-target',
                context_length: 131_072,
                max_output_tokens: 16_384,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-sync-val-data-'),
      webDistDir: makeTempDir('qiandu-sync-val-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T21:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-sync',
        displayName: 'Sync Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/openai/v1`,
      }),
    });

    const createdRes = await fetch(`${url}${MODEL_API_ROUTES.models}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'prov-sync',
        modelId: 'sync-target',
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdModel = ((await createdRes.json()) as ModelResponse).model;
    expect(createdModel.capabilitySource).toBe('default');

    // 1. GET /v1/providers/:id/upstream-models?sync=true MUST remain strictly read-only!
    const getUpstreamRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/prov-sync/upstream-models?sync=true`,
    );
    expect(getUpstreamRes.status).toBe(200);
    const modelAfterGet = (
      (await (
        await fetch(
          `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(createdModel.id)}`,
        )
      ).json()) as ModelResponse
    ).model;
    expect(modelAfterGet.capabilitySource).toBe('default');
    expect(modelAfterGet.contextWindow).toBe(262_144);

    // 2. POST /v1/providers/:id/sync-capabilities rejects cross-site Origin with 403.
    const csrfSyncRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/prov-sync/sync-capabilities`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example.com',
        },
        body: JSON.stringify({}),
      },
    );
    expect(csrfSyncRes.status).toBe(403);

    // 3. Explicit POST /v1/providers/:id/sync-capabilities syncs capabilities cleanly!
    const syncRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/prov-sync/sync-capabilities`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as UpstreamModelsResponse & {
      updatedCount: number;
    };
    expect(syncBody.supported).toBe(true);
    expect(syncBody.updatedCount).toBe(1);

    const modelAfterPost = (
      (await (
        await fetch(
          `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(createdModel.id)}`,
        )
      ).json()) as ModelResponse
    ).model;
    expect(modelAfterPost.capabilitySource).toBe('synced');
    expect(modelAfterPost.contextWindow).toBe(131_072);
    expect(modelAfterPost.maxOutput).toBe(16_384);

    // 4. Non-string / malformed field types across endpoints return 400 VALIDATION_ERROR (never 500!).
    const malformedRequests: Array<{
      path: string;
      method: string;
      body: unknown;
    }> = [
      {
        path: MODEL_API_ROUTES.providers,
        method: 'POST',
        body: {
          id: 123,
          displayName: 'NumId',
          defaultProtocol: 'openai-chat',
          baseUrl: `${upstream.url}/openai/v1`,
        },
      },
      {
        path: `${MODEL_API_ROUTES.providers}/prov-sync`,
        method: 'PATCH',
        body: { apiKey: 999 },
      },
      {
        path: `${MODEL_API_ROUTES.providers}/prov-sync`,
        method: 'PATCH',
        body: { preset: { bad: true } },
      },
      {
        path: `${MODEL_API_ROUTES.providers}/prov-sync/test`,
        method: 'POST',
        body: { modelId: 12345 },
      },
      {
        path: MODEL_API_ROUTES.models,
        method: 'POST',
        body: { id: 999, providerId: 'prov-sync', modelId: 'ok-model' },
      },
      {
        path: MODEL_API_ROUTES.modelsProbe,
        method: 'POST',
        body: { baseUrl: 123, modelId: 'sync-target' },
      },
      {
        path: MODEL_API_ROUTES.modelsReorder,
        method: 'POST',
        body: { orderedIds: 'not-an-array' },
      },
      {
        path: MODEL_API_ROUTES.modelsInvoke,
        method: 'POST',
        body: {
          requestId: 'req-bad-stream',
          model: 'sync-target',
          taskType: 'chat',
          stream: 'yes',
          messages: [{ role: 'user', content: 'hi' }],
        },
      },
    ];

    for (const reqCase of malformedRequests) {
      const res = await fetch(`${url}${reqCase.path}`, {
        method: reqCase.method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqCase.body),
      });
      expect(res.status, `${reqCase.method} ${reqCase.path}`).toBe(400);
      const errBody = (await res.json()) as ApiErrorBody;
      expect(errBody.error.code).toBe('VALIDATION_ERROR');
    }

    // 5. POST /v1/providers/reorder persists provider sortOrder and is CSRF-protected.
    await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'prov-second',
        displayName: 'Second Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${upstream.url}/openai/v1`,
      }),
    });

    const csrfReorderProv = await fetch(`${url}/v1/providers/reorder`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ orderedIds: ['prov-second', 'prov-sync'] }),
    });
    expect(csrfReorderProv.status).toBe(403);

    const reorderProvRes = await fetch(`${url}/v1/providers/reorder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderedIds: ['prov-second', 'prov-sync'] }),
    });
    expect(reorderProvRes.status).toBe(200);
    const reorderedProvs = (
      (await reorderProvRes.json()) as ProvidersListResponse
    ).providers;
    expect(reorderedProvs.map((p) => p.id)).toEqual([
      'prov-second',
      'prov-sync',
    ]);
  });

  it('returns providerDisplayName and providerSortOrder on /v1/models and aggregates models by provider priority then model priority', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-models-order-data-'),
      webDistDir: makeTempDir('qiandu-models-order-web-'),
      authMode: 'none',
    });
    runningServers.push(server);
    const { url } = await server.start();

    const postJson = (path: string, body: unknown, method = 'POST') =>
      fetch(`${url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect(
      (
        await postJson(MODEL_API_ROUTES.providers, {
          id: 'prov-alpha',
          displayName: 'Alpha Cloud',
          defaultProtocol: 'openai-chat',
          baseUrl: 'http://127.0.0.1:9001/v1',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await postJson(MODEL_API_ROUTES.providers, {
          id: 'prov-beta',
          displayName: 'Beta Studio',
          defaultProtocol: 'anthropic-messages',
          baseUrl: 'http://127.0.0.1:9002/v1',
        })
      ).status,
    ).toBe(201);

    const createModel = async (
      providerId: string,
      modelId: string,
      displayName: string,
    ) => {
      const res = await postJson(MODEL_API_ROUTES.models, {
        providerId,
        modelId,
        displayName,
        tier: 'standard',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as ModelResponse).model;
    };

    // Interleave creation order across providers so Beta models receive lower
    // model sortOrder values (0, 2) than Alpha models (1, 3). Provider priority
    // must still aggregate Alpha models first, then Beta models.
    const betaFirst = await createModel(
      'prov-beta',
      'beta-first',
      'Beta First',
    );
    const alphaFirst = await createModel(
      'prov-alpha',
      'alpha-first',
      'Alpha First',
    );
    const betaSecond = await createModel(
      'prov-beta',
      'beta-second',
      'Beta Second',
    );
    const alphaSecond = await createModel(
      'prov-alpha',
      'alpha-second',
      'Alpha Second',
    );

    const initialRes = await fetch(`${url}${MODEL_API_ROUTES.models}`);
    expect(initialRes.status).toBe(200);
    const initialModels = ((await initialRes.json()) as ModelsListResponse)
      .models;
    expect(
      initialModels.map((entry) => ({
        id: entry.id,
        providerDisplayName: entry.providerDisplayName,
        providerSortOrder: entry.providerSortOrder,
        sortOrder: entry.sortOrder,
      })),
    ).toEqual([
      {
        id: alphaFirst.id,
        providerDisplayName: 'Alpha Cloud',
        providerSortOrder: 0,
        sortOrder: 1,
      },
      {
        id: alphaSecond.id,
        providerDisplayName: 'Alpha Cloud',
        providerSortOrder: 0,
        sortOrder: 3,
      },
      {
        id: betaFirst.id,
        providerDisplayName: 'Beta Studio',
        providerSortOrder: 1,
        sortOrder: 0,
      },
      {
        id: betaSecond.id,
        providerDisplayName: 'Beta Studio',
        providerSortOrder: 1,
        sortOrder: 2,
      },
    ]);

    // Single-model endpoint also exposes providerDisplayName and providerSortOrder.
    const singleRes = await fetch(
      `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(betaFirst.id)}`,
    );
    expect(singleRes.status).toBe(200);
    const singleModel = ((await singleRes.json()) as ModelResponse).model;
    expect(singleModel.providerDisplayName).toBe('Beta Studio');
    expect(singleModel.providerSortOrder).toBe(1);

    // Reordering providers + renaming provider immediately updates ordering and metadata.
    expect(
      (
        await postJson('/v1/providers/reorder', {
          orderedIds: ['prov-beta', 'prov-alpha'],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postJson(
          `${MODEL_API_ROUTES.providers}/prov-beta`,
          { displayName: 'Beta Renamed' },
          'PATCH',
        )
      ).status,
    ).toBe(200);

    // Reordering models inside prov-alpha swaps only within prov-alpha while keeping
    // Beta (now providerSortOrder 0) aggregated ahead of Alpha (providerSortOrder 1).
    const reorderedRes = await postJson(MODEL_API_ROUTES.modelsReorder, {
      orderedIds: [alphaSecond.id, alphaFirst.id],
    });
    expect(reorderedRes.status).toBe(200);
    const afterReorder = ((await reorderedRes.json()) as ModelsListResponse)
      .models;
    expect(
      afterReorder.map((entry) => ({
        id: entry.id,
        providerDisplayName: entry.providerDisplayName,
        providerSortOrder: entry.providerSortOrder,
        sortOrder: entry.sortOrder,
      })),
    ).toEqual([
      {
        id: betaFirst.id,
        providerDisplayName: 'Beta Renamed',
        providerSortOrder: 0,
        sortOrder: 0,
      },
      {
        id: betaSecond.id,
        providerDisplayName: 'Beta Renamed',
        providerSortOrder: 0,
        sortOrder: 2,
      },
      {
        id: alphaSecond.id,
        providerDisplayName: 'Alpha Cloud',
        providerSortOrder: 1,
        sortOrder: 0,
      },
      {
        id: alphaFirst.id,
        providerDisplayName: 'Alpha Cloud',
        providerSortOrder: 1,
        sortOrder: 1,
      },
    ]);
  });
});
