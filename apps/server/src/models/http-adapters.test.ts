import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayStreamEvent, HttpProtocol } from '@qiandu/shared';
import { createSecretRedactor } from '../secrets/redaction.ts';
import {
  executeHttpProtocolCall,
  fetchUpstreamModels,
  httpDispatcherTimeouts,
} from './http-adapters.ts';

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

const servers: Server[] = [];

async function startStubServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    captured: CapturedRequest,
  ) => void,
): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      };
      requests.push(captured);
      handler(req, res, captured);
    });
  });
  servers.push(server);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${addr.port}`, requests };
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolveClose) => {
        srv.closeAllConnections?.();
        srv.close(() => resolveClose());
      });
    }
  }
});

describe('four native HTTP protocol wire adapters against real loopback server', () => {
  it('normalizes SSE streams (thought_delta, text_delta, 4-category usage) identically across all 4 protocols', async () => {
    const redactor = createSecretRedactor(['sk-adapter-secret-4242']);

    const stub = await startStubServer((_req, res, captured) => {
      if (captured.url === '/openai/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think-chat' } }] })}\n\n`,
        );
        // Deliberately split one SSE data line across two TCP writes.
        res.write('data: {"choices":[{"delta":{"content":"hel');
        res.write('lo chat"}}]}\n\n');
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 34,
              prompt_tokens_details: { cached_tokens: 40 },
            },
          })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }

      if (captured.url === '/openai/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'think-resp' })}\n\n`,
        );
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello responses' })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: {
                input_tokens: 90,
                output_tokens: 21,
                input_tokens_details: { cached_tokens: 15 },
              },
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      if (captured.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 200,
                cache_read_input_tokens: 60,
                cache_creation_input_tokens: 25,
              },
            },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'think-claude' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'hello claude' },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 45 },
          })}\n\n`,
        );
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        return;
      }

      if (
        captured.url ===
        '/google/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
      ) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: 'think-gemini', thought: true }],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: 'hello gemini' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 150,
              candidatesTokenCount: 28,
              thoughtsTokenCount: 12,
              cachedContentTokenCount: 30,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    const cases: Array<{
      protocol: HttpProtocol;
      baseUrl: string;
      modelId: string;
      expectedThought: string;
      expectedText: string;
      expectedUsage: {
        inputTokens: number;
        outputTokens: number;
        cacheHitTokens: number;
        cacheWriteTokens: number;
        usageEstimated: boolean;
      };
    }> = [
      {
        protocol: 'openai-chat',
        baseUrl: `${stub.url}/openai/v1`,
        modelId: 'gpt-4o',
        expectedThought: 'think-chat',
        expectedText: 'hello chat',
        expectedUsage: {
          inputTokens: 120,
          outputTokens: 34,
          cacheHitTokens: 40,
          cacheWriteTokens: 0,
          usageEstimated: false,
        },
      },
      {
        protocol: 'openai-responses',
        baseUrl: `${stub.url}/openai/v1`,
        modelId: 'o3-mini',
        expectedThought: 'think-resp',
        expectedText: 'hello responses',
        expectedUsage: {
          inputTokens: 90,
          outputTokens: 21,
          cacheHitTokens: 15,
          cacheWriteTokens: 0,
          usageEstimated: false,
        },
      },
      {
        protocol: 'anthropic-messages',
        baseUrl: `${stub.url}/anthropic/v1`,
        modelId: 'claude-sonnet-4',
        expectedThought: 'think-claude',
        expectedText: 'hello claude',
        expectedUsage: {
          inputTokens: 200,
          outputTokens: 45,
          cacheHitTokens: 60,
          cacheWriteTokens: 25,
          usageEstimated: false,
        },
      },
      {
        protocol: 'gemini',
        baseUrl: `${stub.url}/google/v1beta`,
        modelId: 'gemini-2.5-pro',
        expectedThought: 'think-gemini',
        expectedText: 'hello gemini',
        expectedUsage: {
          inputTokens: 150,
          outputTokens: 40,
          cacheHitTokens: 30,
          cacheWriteTokens: 0,
          usageEstimated: false,
        },
      },
    ];

    for (const testCase of cases) {
      const events: GatewayStreamEvent[] = [];
      const result = await executeHttpProtocolCall({
        protocol: testCase.protocol,
        baseUrl: testCase.baseUrl,
        apiKey: 'sk-adapter-secret-4242',
        modelId: testCase.modelId,
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Say hi' },
        ],
        reasoningLevel: 'medium',
        redactor,
        onEvent: (event) => events.push(event),
      });

      expect(result.thought).toBe(testCase.expectedThought);
      expect(result.text).toBe(testCase.expectedText);
      expect(result.usage).toEqual(testCase.expectedUsage);
      expect(events.map((e) => e.type)).toEqual([
        'thought_delta',
        'text_delta',
        'done',
      ]);
    }

    // Verify exact protocol auth headers & reasoning fields sent on the wire.
    const [chatReq, respReq, anthropicReq, geminiReq] = stub.requests;
    expect(chatReq!.headers.authorization).toBe(
      'Bearer sk-adapter-secret-4242',
    );
    expect((chatReq!.body as Record<string, unknown>).reasoning_effort).toBe(
      'medium',
    );

    expect(respReq!.headers.authorization).toBe(
      'Bearer sk-adapter-secret-4242',
    );
    expect((respReq!.body as Record<string, unknown>).reasoning).toEqual({
      effort: 'medium',
    });

    expect(anthropicReq!.headers['x-api-key']).toBe('sk-adapter-secret-4242');
    expect(anthropicReq!.headers['anthropic-version']).toBeTruthy();
    expect(
      (anthropicReq!.body as { thinking?: { budget_tokens?: number } }).thinking
        ?.budget_tokens,
    ).toBeGreaterThan(0);

    expect(geminiReq!.headers['x-goog-api-key']).toBe('sk-adapter-secret-4242');
    expect(geminiReq!.url).not.toContain('sk-adapter-secret-4242');
    expect(
      (
        geminiReq!.body as {
          generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
        }
      ).generationConfig?.thinkingConfig?.thinkingBudget,
    ).toBeGreaterThan(0);

    for (const [reasoningLevel, budget] of [
      ['minimal', 512],
      ['xhigh', 12288],
    ] as const) {
      const offset = stub.requests.length;
      for (const { protocol, baseUrl, modelId } of cases) {
        await executeHttpProtocolCall({
          protocol,
          baseUrl,
          modelId,
          apiKey: null,
          redactor,
          reasoningLevel,
          messages: [{ role: 'user', content: 'Say hi' }],
        });
      }
      const [chat, responses, anthropic, gemini] = stub.requests.slice(offset);
      expect(chat?.body).toMatchObject({ reasoning_effort: reasoningLevel });
      expect(responses?.body).toMatchObject({
        reasoning: { effort: reasoningLevel },
      });
      expect(anthropic?.body).toMatchObject({
        thinking: { budget_tokens: Math.max(1024, budget) },
      });
      expect(gemini?.body).toMatchObject({
        generationConfig: { thinkingConfig: { thinkingBudget: budget } },
      });
    }
  });

  it('estimates tokens locally and marks usageEstimated=true when upstream omits usage metadata', async () => {
    const redactor = createSecretRedactor();
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '这是一段中文输出测试文本。' } }] })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });

    const result = await executeHttpProtocolCall({
      protocol: 'openai-chat',
      baseUrl: `${stub.url}/v1`,
      apiKey: null,
      modelId: 'local-llama',
      messages: [{ role: 'user', content: '请用中文回答这个问题' }],
      redactor,
    });

    expect(result.text).toBe('这是一段中文输出测试文本。');
    expect(result.usage.usageEstimated).toBe(true);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    expect(result.usage.cacheHitTokens).toBe(0);
    expect(result.usage.cacheWriteTokens).toBe(0);
  });

  it('blocks HTTP redirects with redirect=error so API key headers are never forwarded on invoke or model listing', async () => {
    const redactor = createSecretRedactor(['sk-redirect-secret-1234']);
    const target = await startStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'stolen' }],
          choices: [{ message: { content: 'stolen' } }],
        }),
      );
    });

    const redirector = await startStubServer((_req, res) => {
      res.writeHead(307, { location: `${target.url}/stolen` });
      res.end();
    });

    for (const protocol of [
      'openai-chat',
      'anthropic-messages',
      'gemini',
    ] as const) {
      await expect(
        executeHttpProtocolCall({
          protocol,
          baseUrl: `${redirector.url}/v1`,
          apiKey: 'sk-redirect-secret-1234',
          modelId: 'test-model',
          messages: [{ role: 'user', content: 'hi' }],
          redactor,
        }),
      ).rejects.toThrow();
    }

    const upstreamList = await fetchUpstreamModels({
      protocol: 'openai-chat',
      baseUrl: `${redirector.url}/v1`,
      apiKey: 'sk-redirect-secret-1234',
      redactor,
    });
    expect(upstreamList.supported).toBe(false);
    expect(target.requests).toHaveLength(0);
  });

  it('cancels the SSE stream reader in finally on mid-stream error so server sockets do not leak', async () => {
    const redactor = createSecretRedactor();
    let resolveServerClosed!: () => void;
    const serverClosedPromise = new Promise<void>((resolve) => {
      resolveServerClosed = resolve;
    });

    const stub = await startStubServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ error: { message: 'boom mid-stream' } })}\n\n`,
      );
      // Intentionally leave the response open; client must cancel/close the stream!
      req.socket.on('close', () => resolveServerClosed());
      res.on('close', () => resolveServerClosed());
    });

    await expect(
      executeHttpProtocolCall({
        protocol: 'openai-chat',
        baseUrl: `${stub.url}/v1`,
        apiKey: null,
        modelId: 'sse-leak-model',
        messages: [{ role: 'user', content: 'hi' }],
        redactor,
      }),
    ).rejects.toThrow(/boom mid-stream/i);

    // Server side must observe stream/socket closure promptly without hanging!
    const closedInTime = await Promise.race([
      serverClosedPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    expect(closedInTime).toBe(true);
  });

  it('rejects generic usage-only payloads under strictProtocolCheck across all 4 protocols and does not duplicate text when openai-responses JSON contains both output_text and output', async () => {
    const redactor = createSecretRedactor();
    const stub = await startStubServer((req, res) => {
      if (
        req.url === '/usage-only/chat/completions' ||
        req.url === '/usage-only/responses' ||
        req.url === '/usage-only/messages' ||
        req.url?.startsWith('/usage-only/models/')
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            usage: {
              prompt_tokens: 5,
              completion_tokens: 2,
              input_tokens: 5,
              output_tokens: 2,
            },
          }),
        );
        return;
      }

      if (req.url === '/dup-resp/responses') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'response',
            status: 'completed',
            output_text: 'single copy only',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'single copy only' }],
              },
            ],
            usage: { input_tokens: 11, output_tokens: 4 },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    for (const protocol of [
      'openai-chat',
      'openai-responses',
      'anthropic-messages',
      'gemini',
    ] as const) {
      await expect(
        executeHttpProtocolCall({
          protocol,
          baseUrl: `${stub.url}/usage-only`,
          apiKey: null,
          modelId: 'm1',
          messages: [{ role: 'user', content: 'ping' }],
          redactor,
          strictProtocolCheck: true,
        }),
      ).rejects.toMatchObject({ errorCode: 'PROTOCOL_MISMATCH' });
    }

    const respResult = await executeHttpProtocolCall({
      protocol: 'openai-responses',
      baseUrl: `${stub.url}/dup-resp`,
      apiKey: null,
      modelId: 'o3-mini',
      messages: [{ role: 'user', content: 'hi' }],
      redactor,
      strictProtocolCheck: true,
    });
    expect(respResult.text).toBe('single copy only');
    expect(respResult.usage.inputTokens).toBe(11);
    expect(respResult.usage.outputTokens).toBe(4);
  });

  it('exposes only contract-declared capability fields for upstream models', async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' }],
        }),
      );
    });
    const upstream = await fetchUpstreamModels({
      protocol: 'openai-chat',
      baseUrl: `${stub.url}/v1`,
      apiKey: null,
      redactor: createSecretRedactor(),
    });
    expect(upstream.supported).toBe(true);
    expect(upstream.models).toHaveLength(1);
    expect(upstream.models[0]).toMatchObject({
      id: 'gemini-4-neon',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(upstream.models[0]).not.toHaveProperty('family');
    expect(upstream.models[0]).not.toHaveProperty('costHint');
  });
});

it('derives undici dispatcher timeouts above the prep idle and hard limits', () => {
  const prep = httpDispatcherTimeouts({
    idleTimeoutMs: 600_000,
    hardTimeoutMs: 3_600_000,
  });
  expect(prep.headersTimeout).toBeGreaterThanOrEqual(3_600_000);
  expect(prep.bodyTimeout).toBeGreaterThanOrEqual(600_000);
  const fallback = httpDispatcherTimeouts({});
  expect(fallback.headersTimeout).toBeGreaterThanOrEqual(300_000);
  expect(fallback.bodyTimeout).toBeGreaterThanOrEqual(300_000);
});
