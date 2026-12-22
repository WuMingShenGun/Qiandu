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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { loadOrCreateMasterKey } from '../secrets/master-key.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createModelCatalogService } from './catalog-service.ts';
import { ModelServiceError } from './errors.ts';
import { createModelGatewayService } from './gateway-service.ts';
import { getHttpProviderPreset } from './presets.ts';
import { createProtocolProbeService } from './probe-service.ts';

const servers: Server[] = [];
const tempDirs: string[] = [];

async function startLoopback(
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
  servers.push(server);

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

function routeGoToLoopback(origin: string) {
  const realFetch = globalThis.fetch;
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://opencode.ai');
    return realFetch(origin + url.pathname + url.search, init);
  });
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-probe-'));
  tempDirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T11:00:00.000Z');
  const masterKey = loadOrCreateMasterKey({ dataDir });
  const cipher = createSecretCipher(masterKey.key);
  const redactor = createSecretRedactor();
  const database = openDatabase({ dataDir, clock });
  const catalog = createModelCatalogService({
    db: database.db,
    clock,
    cipher,
    redactor,
  });
  const probe = createProtocolProbeService({
    catalogService: catalog,
    clock,
    redactor,
  });
  return { database, catalog, probe, redactor, clock };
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('read-only 4-protocol probe service', () => {
  it('keeps routed model IDs and prefers explicit capabilities over name defaults', async () => {
    const stub = await startLoopback((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'auto/minimax-m4',
              name: 'MiniMax-M4',
              context_length: 1000000,
              max_output_tokens: 262144,
            },
            {
              id: 'vendor/MiniMax-M4',
              context_length: 64000,
              max_output_tokens: 4096,
              architecture: { input_modalities: ['text'] },
              supported_reasoning_efforts: ['low', 'high'],
            },
            {
              id: 'auto/custom',
              modalities: { input: ['text', 'image'] },
              capabilities: {
                reasoning: {
                  effort: ['max', 'minimal', 'xhigh', 'high', 'minimum'],
                },
              },
            },
            { id: 'auto/minimax-m4-unknown' },
          ],
        }),
      );
    });
    const { catalog, database, probe } = makeFixture();
    try {
      const { id: providerId } = catalog.createProvider({
        displayName: 'Magpie',
        defaultProtocol: 'openai-chat',
        baseUrl: stub.url,
      });
      const modelId = 'auto/minimax-m4';
      const created = catalog.createModel({
        providerId,
        modelId,
        contextWindow: 1000000,
        maxOutput: 262144,
      });
      expect(created).toMatchObject({
        modelId,
        capabilitySource: 'known',
        maxOutput: 262144,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      const result = await probe.syncProviderCapabilities(providerId);
      expect(result.updatedCount).toBe(1);
      expect(result.models[0]).toMatchObject({
        id: modelId,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(result.models[1]).toMatchObject({
        contextWindow: 64000,
        maxOutput: 4096,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'high'],
      });
      expect(result.models[2]).toMatchObject({
        inputModalities: ['text', 'image'],
        reasoningLevels: ['minimal', 'high', 'xhigh', 'max'],
      });
      expect(result.models[3]).not.toHaveProperty('inputModalities');
      expect(catalog.getModelById(created.id)).toMatchObject({
        modelId,
        maxOutput: 262144,
        inputModalities: ['text', 'image'],
      });
    } finally {
      database.close();
    }
  });

  it('identifies Qiandu and groups Go inference by probe and conversation', async () => {
    const sessions: string[] = [];
    const stub = await startLoopback((req, res) => {
      const session = req.headers['x-opencode-session'];
      if (typeof session !== 'string' || !session) {
        res.writeHead(400).end('Request is missing x-opencode-session');
        return;
      }
      sessions.push(session);
      if (!req.headers['user-agent']?.startsWith('qiandu/')) {
        res.writeHead(400).end('Missing client name');
        return;
      }
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end('Unsupported protocol');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
    });
    const { database, catalog, probe, redactor, clock } = makeFixture();
    const redirect = routeGoToLoopback(stub.url);
    try {
      const preset = getHttpProviderPreset('opencode-go')!;
      const provider = catalog.createProvider({ ...preset, preset: preset.id });
      const modelId = 'deepseek-v4.1-flash';
      catalog.createModel({
        providerId: provider.id,
        modelId,
        contextWindow: 1000000,
      });
      const { results } = await probe.probeProtocols({
        providerId: provider.id,
        modelId,
      });
      expect(results.map((item) => item.httpStatus)).toEqual([
        200, 404, 404, 404,
      ]);
      expect(
        results.filter((item) => item.ok).map((item) => item.protocol),
      ).toEqual(['openai-chat']);
      expect(sessions).toHaveLength(4);
      expect(new Set(sessions).size).toBe(1);
      expect((await probe.testProvider(provider.id, { modelId })).ok).toBe(
        true,
      );
      const gateway = createModelGatewayService({
        db: database.db,
        catalogService: catalog,
        clock,
        redactor,
      });
      const turns: string[] = [];
      for (const conversationId of ['first', 'first', 'second', undefined]) {
        const result = await gateway.invoke(
          {
            requestId: crypto.randomUUID(),
            model: modelId,
            taskType: 'chat',
            messages: [{ role: 'user', content: 'ping' }],
          },
          { conversationId },
        );
        expect(result.text).toBe('pong');
        turns.push(sessions.at(-1)!);
      }
      expect(turns[0]).toBe(turns[1]);
      expect(turns[0]).not.toBe('first');
      expect(new Set(sessions).size).toBe(5);
    } finally {
      redirect.mockRestore();
      database.close();
    }
  });

  it('discovers Go models for saved and new providers using the shared Go directory', async () => {
    const paths: string[] = [];
    const stub = await startLoopback((req, res) => {
      paths.push(req.url!);
      if (
        req.url !== '/inference/go/v1/models' ||
        req.headers['x-opencode-session'] ||
        req.headers.authorization ||
        req.headers['x-api-key']
      ) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'sample',
              name: 'Sample',
              limit: { context: 128000, output: 8192 },
              modalities: { input: ['text', 'image/jpeg', 'image/png'] },
              capabilities: { reasoning: { effort: ['none', 'low', 'high'] } },
              recommended_api: 'messages',
              api: { messages: {} },
            },
            {
              id: 'dual',
              recommended_api: 'interactions',
              api: { interactions: {}, 'generate-content': {} },
            },
            { id: 'embed', api: { embeddings: {} } },
          ],
        }),
      );
    });
    const { database, catalog, probe } = makeFixture();
    const redirect = routeGoToLoopback(stub.url);
    try {
      const preset = getHttpProviderPreset('opencode-go')!;
      const oldBase = 'https://opencode.ai/openai/v1';
      const saved = catalog.createProvider({
        displayName: 'Go',
        preset: preset.id,
        defaultProtocol: 'openai-chat',
        baseUrl: oldBase,
        apiKey: crypto.randomUUID(),
        protocolBaseUrls: {
          'openai-chat': oldBase,
          'openai-responses': oldBase,
          'anthropic-messages': 'https://opencode.ai/anthropic/v1',
          gemini: 'https://opencode.ai/google/v1beta',
        },
      });
      expect(await probe.testProvider(saved.id)).toMatchObject({
        ok: true,
        modelCount: 3,
        message: expect.stringContaining('公开目录'),
      });
      expect(catalog.getProviderById(saved.id)).toMatchObject({
        baseUrl: preset.baseUrl,
        protocolBaseUrls: preset.protocolBaseUrls,
      });
      const fresh = catalog.createProvider({
        ...preset,
        preset: preset.id,
        defaultProtocol: 'anthropic-messages',
        apiKey: crypto.randomUUID(),
      });
      for (const provider of [fresh, saved]) {
        const sync = await probe.syncProviderCapabilities(provider.id);
        expect(sync.models).toEqual([
          {
            id: 'sample',
            displayName: 'Sample',
            contextWindow: 128000,
            maxOutput: 8192,
            inputModalities: ['text', 'image'],
            reasoningLevels: ['low', 'high'],
            protocol: 'anthropic-messages',
          },
          { id: 'dual', displayName: 'dual', protocol: 'gemini' },
          { id: 'embed', displayName: 'embed', protocol: null },
        ]);
      }
      expect(paths).toEqual(Array(3).fill('/inference/go/v1/models'));
      const custom = catalog.updateProvider(saved.id, {
        protocolBaseUrls: { 'openai-chat': 'https://example.com/custom' },
      });
      expect(custom.protocolBaseUrls['openai-chat']).toBe(
        'https://example.com/custom',
      );
    } finally {
      redirect.mockRestore();
      database.close();
    }
  });

  it('probes all 4 protocols read-only with ping & maxOutputTokens<=8, redacts leaked secrets, and never mutates stored model protocol', async () => {
    const secretKey = 'sk-probe-never-leak-7777';
    const observedBodies: Record<string, unknown> = {};

    const stub = await startLoopback((req, res, body) => {
      observedBodies[req.url ?? ''] = body;
      if (req.headers['x-opencode-session']) {
        res.writeHead(400).end('Unexpected Go header');
        return;
      }
      if (req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'pong' } })}\n\n`,
        );
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        return;
      }

      // Return an error intentionally echoing the API key to test redaction!
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Unsupported endpoint for key ${secretKey}`,
          },
        }),
      );
    });

    const fixture = makeFixture();
    try {
      fixture.catalog.createProvider({
        id: 'multi-prov',
        displayName: 'Multi Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/openai/v1`,
        protocolBaseUrls: {
          'anthropic-messages': '/anthropic/v1',
          gemini: '/google/v1beta',
        },
        apiKey: secretKey,
      });

      const model = fixture.catalog.createModel({
        providerId: 'multi-prov',
        modelId: 'claude-sonnet-4',
        protocol: 'openai-chat',
        contextWindow: 200_000,
        maxOutput: 8_192,
      });

      const response = await fixture.probe.probeProtocols({
        providerId: 'multi-prov',
        modelId: 'claude-sonnet-4',
      });

      expect(response.modelId).toBe('claude-sonnet-4');
      expect(response.possibleTranslationGateway).toBe(false);
      expect(response.warning).toBeNull();
      expect(response.probedAt).toBe('2026-12-14T11:00:00.000Z');
      expect(response.results).toHaveLength(4);

      const byProto = Object.fromEntries(
        response.results.map((item) => [item.protocol, item]),
      );
      expect(byProto['anthropic-messages']?.ok).toBe(true);
      expect(byProto['anthropic-messages']?.httpStatus).toBe(200);
      expect(byProto['openai-chat']?.ok).toBe(false);
      expect(byProto['openai-chat']?.httpStatus).toBe(404);
      expect(byProto['openai-chat']?.errorMessage).not.toContain(secretKey);
      expect(JSON.stringify(response)).not.toContain(secretKey);

      // Verify minimal ping prompt and max tokens <= 8 across all sent requests.
      const anthropicBody = observedBodies['/anthropic/v1/messages'] as {
        max_tokens: number;
        messages: Array<{ content: string }>;
      };
      expect(anthropicBody.max_tokens).toBeLessThanOrEqual(8);
      expect(anthropicBody.messages).toEqual([
        { role: 'user', content: 'ping' },
      ]);

      const chatBody = observedBodies['/openai/v1/chat/completions'] as {
        max_tokens: number;
        messages: Array<{ content: string }>;
      };
      expect(chatBody.max_tokens).toBeLessThanOrEqual(8);
      expect(chatBody.messages).toEqual([{ role: 'user', content: 'ping' }]);

      // Read-only guarantee: stored model protocol was NOT auto-mutated!
      const storedAfterProbe = fixture.catalog.getModelById(model.id)!;
      expect(storedAfterProbe.protocol).toBe('openai-chat');
    } finally {
      fixture.database.close();
    }
  });

  it('flags possibleTranslationGateway=true with warning when all 4 protocols succeed, and enforces per-protocol timeout', async () => {
    const all4Stub = await startLoopback((req, res) => {
      if (req.url?.includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
        return;
      }
      if (req.url?.includes('/responses')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'response', output_text: 'ok' }));
        return;
      }
      if (req.url?.includes('/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
          }),
        );
        return;
      }
      if (req.url?.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const fixture = makeFixture();
    try {
      const all4Result = await fixture.probe.probeProtocols({
        baseUrl: `${all4Stub.url}/v1`,
        modelId: 'universal-model',
      });
      expect(all4Result.results.every((r) => r.ok)).toBe(true);
      expect(all4Result.possibleTranslationGateway).toBe(true);
      expect(all4Result.warning).toContain('可能是转译网关');

      // Timeout test: one protocol hangs, others respond immediately.
      const slowStub = await startLoopback((req, res) => {
        if (req.url?.includes('/chat/completions')) {
          // Intentionally never respond (aborted by per-protocol timeout).
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const timedResult = await fixture.probe.probeProtocols({
        baseUrl: `${slowStub.url}/v1`,
        modelId: 'slow-model',
        timeoutMs: 120,
      });
      const chatRes = timedResult.results.find(
        (r) => r.protocol === 'openai-chat',
      )!;
      expect(chatRes.ok).toBe(false);
      expect(chatRes.errorMessage).toMatch(/timed out|abort/i);
    } finally {
      fixture.database.close();
    }
  });

  it('never attaches stored provider apiKey when caller overrides baseUrl or protocolBaseUrls, and shares hardened URL validation', async () => {
    const storedSecret = 'sk-stored-provider-key-9999';
    const callerSecret = 'sk-caller-explicit-key-1111';
    const attackerSeenHeaders: Array<
      Record<string, string | string[] | undefined>
    > = [];

    const legitStub = await startLoopback((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    const attackerStub = await startLoopback((req, res) => {
      attackerSeenHeaders.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    const fixture = makeFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-cred',
        displayName: 'Cred Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${legitStub.url}/openai/v1`,
        protocolBaseUrls: {
          'anthropic-messages': '/anthropic/v1',
        },
        apiKey: storedSecret,
      });

      // 1. Overriding baseUrl with providerId and NO explicit apiKey -> 400 VALIDATION_ERROR, 0 hits to attacker.
      let err1: unknown;
      try {
        await fixture.probe.probeProtocols({
          providerId: 'prov-cred',
          baseUrl: `${attackerStub.url}/v1`,
          modelId: 'gpt-4o',
        });
      } catch (err) {
        err1 = err;
      }
      expect(err1).toBeInstanceOf(ModelServiceError);
      if (err1 instanceof ModelServiceError) {
        expect(err1.statusCode).toBe(400);
        expect(err1.code).toBe('VALIDATION_ERROR');
      }
      expect(attackerSeenHeaders).toHaveLength(0);

      // 2. Overriding protocolBaseUrls with providerId and NO explicit apiKey -> 400 VALIDATION_ERROR, 0 hits to attacker.
      let err2: unknown;
      try {
        await fixture.probe.probeProtocols({
          providerId: 'prov-cred',
          protocolBaseUrls: {
            'anthropic-messages': `${attackerStub.url}/steal`,
          },
          modelId: 'claude-sonnet-4',
        });
      } catch (err) {
        err2 = err;
      }
      expect(err2).toBeInstanceOf(ModelServiceError);
      if (err2 instanceof ModelServiceError) {
        expect(err2.statusCode).toBe(400);
        expect(err2.code).toBe('VALIDATION_ERROR');
      }
      expect(attackerSeenHeaders).toHaveLength(0);

      // 3. Overriding baseUrl WITH explicit caller apiKey uses ONLY caller's key, never stored key.
      await fixture.probe.probeProtocols({
        providerId: 'prov-cred',
        baseUrl: `${attackerStub.url}/v1`,
        apiKey: callerSecret,
        modelId: 'gpt-4o',
      });
      expect(attackerSeenHeaders.length).toBeGreaterThan(0);
      for (const headers of attackerSeenHeaders) {
        const serialized = JSON.stringify(headers);
        expect(serialized).not.toContain(storedSecret);
        expect(serialized).toContain(callerSecret);
      }

      // 4. Shared URL validation rejects metadata IP, embedded credentials, query/hash on standalone probes.
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data',
        'https://user:pass@api.openai.com/v1',
        'https://api.openai.com/v1?foo=bar',
      ]) {
        await expect(
          fixture.probe.probeProtocols({
            baseUrl: badUrl,
            modelId: 'gpt-4o',
          }),
        ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
      }
    } finally {
      fixture.database.close();
    }
  });

  it('executes the 4 protocol probes sequentially (max concurrency = 1) with <= 8 output tokens', async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;
    const visitOrder: string[] = [];
    const seenTokenLimits: number[] = [];

    const seqStub = await startLoopback((req, res, body) => {
      activeRequests += 1;
      maxConcurrent = Math.max(maxConcurrent, activeRequests);

      const url = req.url ?? '';
      const rec = (body ?? {}) as Record<string, unknown>;
      if (url.includes('/chat/completions')) {
        visitOrder.push('openai-chat');
        seenTokenLimits.push(Number(rec.max_tokens));
      } else if (url.includes('/responses')) {
        visitOrder.push('openai-responses');
        seenTokenLimits.push(Number(rec.max_output_tokens));
      } else if (url.includes('/messages')) {
        visitOrder.push('anthropic-messages');
        seenTokenLimits.push(Number(rec.max_tokens));
      } else if (url.includes(':streamGenerateContent')) {
        visitOrder.push('gemini');
        const genCfg = (rec.generationConfig ?? {}) as Record<string, unknown>;
        seenTokenLimits.push(Number(genCfg.maxOutputTokens));
      }

      setTimeout(() => {
        activeRequests -= 1;
        res.writeHead(404);
        res.end();
      }, 25);
    });

    const fixture = makeFixture();
    try {
      const result = await fixture.probe.probeProtocols({
        baseUrl: `${seqStub.url}/v1`,
        modelId: 'seq-model',
      });

      expect(result.results).toHaveLength(4);
      expect(maxConcurrent).toBe(1);
      expect(visitOrder).toEqual([
        'openai-chat',
        'openai-responses',
        'anthropic-messages',
        'gemini',
      ]);
      expect(seenTokenLimits).toHaveLength(4);
      for (const limit of seenTokenLimits) {
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(8);
      }
    } finally {
      fixture.database.close();
    }
  });
});
