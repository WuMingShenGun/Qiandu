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
import { httpDispatcherTimeouts } from './http-adapters.ts';
import { estimateMessagesTokens } from './token-estimator.ts';

const createdAgents = vi.hoisted(
  () => [] as Array<{ headersTimeout?: number; bodyTimeout?: number }>,
);
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class RecordingAgent extends actual.Agent {
    constructor(options?: { headersTimeout?: number; bodyTimeout?: number }) {
      super(options);
      createdAgents.push({
        headersTimeout: options?.headersTimeout,
        bodyTimeout: options?.bodyTimeout,
      });
    }
  }
  return { ...actual, Agent: RecordingAgent };
});

const servers: Server[] = [];
const tempDirs: string[] = [];

async function startStub(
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

function makeGatewayFixture(opts?: {
  readonly defaultTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly defaultTaskTypeLimit?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-gateway-'));
  tempDirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T12:00:00.000Z');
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
  const gateway = createModelGatewayService({
    db: database.db,
    catalogService: catalog,
    clock,
    redactor,
    defaultTimeoutMs: opts?.defaultTimeoutMs,
    maxRetries: opts?.maxRetries,
    sleep: opts?.sleep,
    defaultTaskTypeLimit: opts?.defaultTaskTypeLimit,
  });
  return { database, clock, catalog, gateway, redactor };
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

describe('unified HTTP model gateway service', () => {
  it('limits a one-shot fast call to one HTTP send despite retries and provider fallback', async () => {
    const requests: string[] = [];
    const stub = await startStub((req, res) => {
      requests.push(req.url!);
      res.writeHead(503);
      res.end('unavailable');
    });
    const fixture = makeGatewayFixture({
      maxRetries: 2,
      sleep: async () => undefined,
    });
    try {
      for (const [sortOrder, id] of ['primary', 'backup'].entries()) {
        fixture.catalog.createProvider({
          id,
          displayName: id,
          sortOrder,
          baseUrl: `${stub.url}/${id}`,
          defaultProtocol: 'openai-chat',
          allowFallback: true,
        });
        fixture.catalog.createModel({
          providerId: id,
          modelId: 'shared',
          tier: 'fast',
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
        });
      }
      const input = {
        model: 'shared',
        taskType: 'parse',
        messages: [{ role: 'user', content: 'hello' }],
      } as const;
      await expect(
        fixture.gateway.invoke(
          { ...input, requestId: 'one-shot' },
          { singleAttempt: true },
        ),
      ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
      expect(requests).toEqual(['/primary/chat/completions']);
      await expect(
        fixture.gateway.invoke({ ...input, requestId: 'normal' }),
      ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
      expect(requests.filter((path) => path.includes('primary'))).toHaveLength(
        4,
      );
      expect(requests.filter((path) => path.includes('backup'))).toHaveLength(
        3,
      );
    } finally {
      fixture.database.close();
    }
  });
  it('skips disabled providers, unconfirmed models and logged-out ACP in automatic tier routing', () => {
    const fixture = makeGatewayFixture();
    try {
      const { db } = fixture.database;
      fixture.catalog.createProvider({
        id: 'disabled',
        displayName: 'Disabled',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:1',
        enabled: false,
      });
      fixture.catalog.createProvider({
        id: 'healthy',
        displayName: 'Healthy',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:1',
      });
      db.prepare(
        `INSERT INTO model_providers (id,kind,display_name,created_at,updated_at)
        VALUES ('acp','acp','ACP',?,?)`,
      ).run(fixture.clock.toIsoString(), fixture.clock.toIsoString());
      db.prepare(
        `INSERT INTO acp_provider_configs (provider_id,driver,command,auth_home,updated_at)
        VALUES ('acp','agy','unused','/unused',?)`,
      ).run(fixture.clock.toIsoString());
      fixture.catalog.createModel({
        providerId: 'healthy',
        modelId: 'unconfirmed',
        tier: 'fast',
        sortOrder: -1,
      });
      const add = (providerId: string, sortOrder: number) =>
        fixture.catalog.createModel({
          providerId,
          modelId: providerId,
          tier: 'fast',
          sortOrder,
          contextWindow: 4096,
          maxOutput: 1024,
          reasoningLevels: ['low'],
        });
      add('disabled', 0);
      const acp = add('acp', 1);
      const healthy = add('healthy', 2);
      const resolve = () =>
        fixture.gateway.resolver.resolveModelForTask({
          taskType: 'parse',
          requestId: 'health-request',
        });
      expect(resolve().model.id).toBe(healthy.id);
      db.exec("UPDATE acp_provider_configs SET auth_status='logged_in'");
      expect(resolve().model.id).toBe(acp.id);
      fixture.gateway.resolver.updateTierRoutingDefaults({
        slots: [
          { tier: 'fast', catalogModelId: acp.id, reasoningLevel: 'low' },
        ],
      });
      db.exec("UPDATE acp_provider_configs SET auth_status='logged_out'");
      expect(resolve).toThrow(
        expect.objectContaining({
          statusCode: 503,
          canSwitchModel: true,
          requestId: 'health-request',
        }),
      );
    } finally {
      fixture.database.close();
    }
  });

  it('routes heterogeneous models under ONE provider via per-model protocol & protocolBaseUrls and records 4-category usage logs', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/openai/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'from-chat' } }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      if (req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 4 } } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'from-claude' } })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}\n\n`,
        );
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const fixture = makeGatewayFixture();
    try {
      fixture.catalog.createProvider({
        id: 'opencode-go',
        displayName: 'OpenCode Go',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/openai/v1`,
        protocolBaseUrls: {
          'anthropic-messages': '/anthropic/v1',
        },
        apiKey: 'sk-multi-secret-1111',
      });

      fixture.catalog.createModel({
        providerId: 'opencode-go',
        modelId: 'gpt-4o-mini',
        contextWindow: 128_000,
        maxOutput: 16_384,
      });
      fixture.catalog.createModel({
        providerId: 'opencode-go',
        modelId: 'claude-sonnet-4',
        protocol: 'anthropic-messages',
        contextWindow: 200_000,
        maxOutput: 8_192,
      });

      const r1 = await fixture.gateway.invoke({
        requestId: 'req-hetero-1',
        model: 'gpt-4o-mini',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(r1.text).toBe('from-chat');
      expect(r1.execution.protocol).toBe('openai-chat');
      expect(r1.usage).toEqual({
        inputTokens: 10,
        outputTokens: 5,
        cacheHitTokens: 2,
        cacheWriteTokens: 0,
        usageEstimated: false,
      });

      fixture.clock.advanceBy(1000);
      const r2 = await fixture.gateway.invoke({
        requestId: 'req-hetero-2',
        model: 'claude-sonnet-4',
        taskType: 'learn',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(r2.text).toBe('from-claude');
      expect(r2.execution.protocol).toBe('anthropic-messages');
      expect(r2.usage).toEqual({
        inputTokens: 30,
        outputTokens: 7,
        cacheHitTokens: 10,
        cacheWriteTokens: 4,
        usageEstimated: false,
      });

      const logs = fixture.gateway.listUsageLogs();
      expect(logs).toHaveLength(2);
      expect(logs[0]!.modelId).toBe('claude-sonnet-4');
      expect(logs[0]!.createdAt).toBe('2026-12-14T12:00:01.000Z');
      expect(logs[0]!.cacheWriteTokens).toBe(4);
      expect(logs[1]!.modelId).toBe('gpt-4o-mini');
      expect(logs[1]!.createdAt).toBe('2026-12-14T12:00:00.000Z');
    } finally {
      fixture.database.close();
    }
  });

  it('refuses silent swaps, allows same logical model fallback and routes unbound vision tasks', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/primary/chat/completions') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'primary quota exhausted' } }),
        );
        return;
      }
      if (req.url === '/backup/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'served-by-backup' } }],
            usage: { prompt_tokens: 8, completion_tokens: 4 },
          }),
        );
        return;
      }
      if (req.url === '/vision/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'saw-the-page' } }],
            usage: { prompt_tokens: 20, completion_tokens: 6 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      fixture.catalog.createProvider({
        id: 'prov-primary',
        displayName: 'Primary Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/primary`,
        allowFallback: false,
        sortOrder: 0,
      });
      fixture.catalog.createProvider({
        id: 'prov-backup',
        displayName: 'Backup Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/backup`,
        allowFallback: false,
        sortOrder: 1,
      });
      fixture.catalog.createProvider({
        id: 'prov-vision',
        displayName: 'Vision Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/vision`,
        sortOrder: 2,
      });

      const primary = fixture.catalog.createModel({
        providerId: 'prov-primary',
        modelId: 'shared-model',
        tier: 'fast',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium'],
      });
      const backup = fixture.catalog.createModel({
        providerId: 'prov-backup',
        modelId: 'shared-model',
        tier: 'fast',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium'],
      });
      const other = fixture.catalog.createModel({
        providerId: 'prov-backup',
        modelId: 'other-healthy-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium'],
      });
      fixture.catalog.createModel({
        providerId: 'prov-vision',
        modelId: 'text-only',
        tier: 'vision',
        sortOrder: 0,
        contextWindow: 4096,
        maxOutput: 1024,
        inputModalities: ['text'],
      });
      fixture.catalog.createModel({
        providerId: 'prov-vision',
        modelId: 'vision-specialist',
        sortOrder: 1,
        tier: 'vision',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low'],
      });

      // 1. Missing logical model NEVER silently swaps to another enabled model.
      let missingErr: unknown;
      try {
        await fixture.gateway.invoke({
          requestId: 'req-missing-1',
          model: 'non-existent-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'hello' }],
        });
      } catch (err) {
        missingErr = err;
      }
      expect(missingErr).toBeInstanceOf(ModelServiceError);
      if (missingErr instanceof ModelServiceError) {
        expect(missingErr.requestId).toBe('req-missing-1');
        expect(missingErr.code).toBe('MODEL_UNAVAILABLE');
        expect(missingErr.category).toBe('model_unavailable');
        expect(missingErr.canSwitchModel).toBe(true);
      }

      // 2. Unsupported reasoningLevel rejected upfront (no silent downgrade).
      let reasoningErr: unknown;
      try {
        await fixture.gateway.invoke({
          requestId: 'req-bad-reasoning',
          model: 'shared-model',
          reasoningLevel: 'max',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'hello' }],
        });
      } catch (err) {
        reasoningErr = err;
      }
      expect(reasoningErr).toBeInstanceOf(ModelServiceError);
      if (reasoningErr instanceof ModelServiceError) {
        expect(reasoningErr.requestId).toBe('req-bad-reasoning');
        expect(reasoningErr.statusCode).toBe(400);
        expect(reasoningErr.code).toBe('VALIDATION_ERROR');
      }

      // 3. When allowFallback is false on failing primary, DO NOT fall back to backup provider!
      let noFallbackErr: unknown;
      try {
        await fixture.gateway.invoke({
          requestId: 'req-no-fb',
          model: 'shared-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'hello' }],
        });
      } catch (err) {
        noFallbackErr = err;
      }
      expect(noFallbackErr).toBeInstanceOf(ModelServiceError);
      if (noFallbackErr instanceof ModelServiceError) {
        expect(noFallbackErr.code).toBe('MODEL_UNAVAILABLE');
        expect(noFallbackErr.canSwitchModel).toBe(true);
      }

      // 4. Enable allowFallback=true on primary -> falls back to backup for SAME logical modelId!
      fixture.catalog.updateProvider('prov-primary', { allowFallback: true });
      const fallbackRes = await fixture.gateway.invoke({
        requestId: 'req-with-fb',
        model: 'shared-model',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(fallbackRes.text).toBe('served-by-backup');
      expect(fallbackRes.execution).toMatchObject({
        providerId: 'prov-backup',
        providerName: 'Backup Provider',
        modelId: 'shared-model',
        fallbackUsed: true,
      });

      const slot = {
        tier: 'fast',
        catalogModelId: primary.id,
        reasoningLevel: 'low',
      } as const;
      const parse = {
        taskType: 'parse',
        messages: [{ role: 'user', content: 'read image' }],
      } as const;
      fixture.gateway.resolver.updateTierRoutingDefaults({ slots: [slot] });
      const tierResult = await fixture.gateway.invoke({
        ...parse,
        requestId: 'tier-fallback',
      });
      expect(tierResult.execution).toMatchObject({
        catalogModelId: backup.id,
        fallbackUsed: true,
        visionFallbackUsed: false,
      });
      const vision = (requestId: string, model?: string) =>
        fixture.gateway.invoke({
          ...parse,
          requestId,
          model,
          requiresVision: true,
        });
      for (const result of [
        await vision('auto'),
        await vision('explicit', other.id),
      ]) {
        expect(result.execution).toMatchObject({
          modelId: 'vision-specialist',
          visionFallbackUsed: true,
          fallbackUsed: false,
        });
      }
      fixture.catalog.updateModel(backup.id, {
        inputModalities: ['text', 'image'],
      });
      expect((await vision('same-model')).execution).toMatchObject({
        catalogModelId: backup.id,
        visionFallbackUsed: false,
      });
      fixture.catalog.updateProvider('prov-primary', { allowFallback: false });
      fixture.gateway.resolver.updateTierRoutingDefaults({
        slots: [{ ...slot, tier: 'vision', catalogModelId: backup.id }],
      });
      expect((await vision('bound-vision')).execution).toMatchObject({
        catalogModelId: backup.id,
        visionFallbackUsed: true,
      });
      expect(
        (await vision('primary-image', backup.id)).execution,
      ).toMatchObject({
        catalogModelId: backup.id,
        visionFallbackUsed: false,
      });
      fixture.catalog.updateProvider('prov-primary', { enabled: false });
      await expect(vision('disabled-bound')).rejects.toMatchObject({
        statusCode: 503,
        canSwitchModel: true,
      });
      expect(() =>
        fixture.gateway.resolver.updateTierRoutingDefaults({ slots: [slot] }),
      ).toThrow(ModelServiceError);
      fixture.gateway.resolver.updateTierRoutingDefaults({
        slots: [{ ...slot, catalogModelId: null }],
      });
      expect((await vision('healthy-fast')).execution).toMatchObject({
        catalogModelId: backup.id,
        visionFallbackUsed: false,
      });
    } finally {
      fixture.database.close();
    }
  });

  it('deduplicates concurrent and completed identical requestId submissions, rejects payload conflicts with 409, retries 429/5xx with abortable backoff, and frees slots on cancel', async () => {
    let upstreamHits = 0;
    let releaseSlowResponse: (() => void) | null = null;
    const recordedSleeps: number[] = [];

    const stub = await startStub((req, res) => {
      upstreamHits += 1;

      if (req.url === '/idem/chat/completions') {
        const done = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: 'idem-ok' } }],
              usage: { prompt_tokens: 12, completion_tokens: 6 },
            }),
          );
        };
        releaseSlowResponse = done;
        return;
      }

      if (req.url === '/flaky/chat/completions') {
        if (upstreamHits === 2) {
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': '1',
          });
          res.end(JSON.stringify({ error: { message: 'slow down' } }));
          return;
        }
        if (upstreamHits === 3) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'temporary overload' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'recovered-after-retries' } }],
            usage: { prompt_tokens: 14, completion_tokens: 9 },
          }),
        );
        return;
      }

      if (req.url === '/always503/chat/completions') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'down' } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const abortableFastSleep = (
      ms: number,
      signal?: AbortSignal,
    ): Promise<void> => {
      recordedSleeps.push(ms);
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new Error('aborted'));
      }
      return new Promise((resolve, reject) => {
        if (ms === 9999) {
          // Wait for abort signal to prove mid-backoff cancellation works!
          signal?.addEventListener(
            'abort',
            () => reject(signal.reason ?? new Error('aborted')),
            { once: true },
          );
          return;
        }
        resolve();
      });
    };

    const fixture = makeGatewayFixture({
      maxRetries: 2,
      sleep: abortableFastSleep,
    });

    try {
      fixture.catalog.createProvider({
        id: 'prov-idem',
        displayName: 'Idem Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/idem`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-idem',
        modelId: 'idem-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      // 1. Concurrent identical requestId calls coalesce into ONE upstream hit.
      const p1 = fixture.gateway.invoke({
        requestId: 'idem-key-1',
        model: 'idem-model',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'same payload' }],
      });
      const p2 = fixture.gateway.invoke({
        requestId: 'idem-key-1',
        model: 'idem-model',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'same payload' }],
      });

      // Different payload with SAME in-flight requestId -> immediate 409 SUBMISSION_CONFLICT!
      let conflictInFlight: unknown;
      try {
        await fixture.gateway.invoke({
          requestId: 'idem-key-1',
          model: 'idem-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'DIFFERENT payload' }],
        });
      } catch (err) {
        conflictInFlight = err;
      }
      expect(conflictInFlight).toBeInstanceOf(ModelServiceError);
      if (conflictInFlight instanceof ModelServiceError) {
        expect(conflictInFlight.statusCode).toBe(409);
        expect(conflictInFlight.code).toBe('SUBMISSION_CONFLICT');
      }

      // Wait briefly until upstream received the single request, then release it.
      while (!releaseSlowResponse) {
        await new Promise((r) => setImmediate(r));
      }
      (releaseSlowResponse as () => void)();

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(upstreamHits).toBe(1);
      expect(res1.text).toBe('idem-ok');
      expect(res1.idempotentReplay).toBe(false);
      expect(res2.text).toBe('idem-ok');
      expect(res2.idempotentReplay).toBe(true);

      // Completed replay returns cached response without hitting upstream again.
      const res3 = await fixture.gateway.invoke({
        requestId: 'idem-key-1',
        model: 'idem-model',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'same payload' }],
      });
      expect(upstreamHits).toBe(1);
      expect(res3.idempotentReplay).toBe(true);
      expect(res3.text).toBe('idem-ok');

      // Different payload against completed requestId -> 409 SUBMISSION_CONFLICT.
      let conflictCompleted: unknown;
      try {
        await fixture.gateway.invoke({
          requestId: 'idem-key-1',
          model: 'idem-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'mutated payload' }],
        });
      } catch (err) {
        conflictCompleted = err;
      }
      expect(conflictCompleted).toBeInstanceOf(ModelServiceError);
      if (conflictCompleted instanceof ModelServiceError) {
        expect(conflictCompleted.statusCode).toBe(409);
        expect(conflictCompleted.code).toBe('SUBMISSION_CONFLICT');
      }

      // 2. Bounded retry on 429 + 503 succeeds on 3rd attempt.
      fixture.catalog.createProvider({
        id: 'prov-flaky',
        displayName: 'Flaky Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/flaky`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-flaky',
        modelId: 'flaky-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      const flakyRes = await fixture.gateway.invoke({
        requestId: 'req-flaky-1',
        model: 'flaky-model',
        taskType: 'prep',
        messages: [{ role: 'user', content: 'retry me' }],
      });
      expect(flakyRes.text).toBe('recovered-after-retries');
      expect(recordedSleeps.length).toBe(2);
      expect(recordedSleeps[0]).toBe(1000);

      // 3. Cancellation immediately releases concurrency slots and logs status='canceled'.
      fixture.catalog.createProvider({
        id: 'prov-cancel',
        displayName: 'Cancel Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/always503`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-cancel',
        modelId: 'cancel-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      const cancelCtrl = new AbortController();
      cancelCtrl.abort(new Error('client closed connection'));
      await expect(
        fixture.gateway.invoke(
          {
            requestId: 'req-canceled-1',
            model: 'cancel-model',
            taskType: 'chat',
            messages: [{ role: 'user', content: 'cancel me' }],
          },
          { signal: cancelCtrl.signal },
        ),
      ).rejects.toBeDefined();

      // Slots must be completely free!
      expect(fixture.gateway.getQueueSnapshot().activeByProvider).toEqual({});
      expect(fixture.gateway.getQueueSnapshot().activeByTaskType).toEqual({});

      const canceledLogs = fixture.gateway.listUsageLogs({
        status: 'canceled',
      });
      expect(canceledLogs).toHaveLength(1);
      expect(canceledLogs[0]!.modelId).toBe('cancel-model');
      expect(canceledLogs[0]!.usageEstimated).toBe(true);
      expect(canceledLogs[0]!.inputTokens).toBeGreaterThan(0);
    } finally {
      fixture.database.close();
    }
  });

  it('keeps an idle-timed streaming call alive while thought and text deltas keep arriving past the legacy timeout', async () => {
    let hits = 0;
    const stub = await startStub((req, res) => {
      if (req.url !== '/idle-stream/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      hits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let step = 0;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        if (step < 4) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `t${step} ` } }] })}\n\n`,
          );
        } else if (step < 12) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: `c${step} ` } }] })}\n\n`,
          );
        } else {
          clearInterval(timer);
          res.write('data: [DONE]\n\n');
          res.end();
        }
        step += 1;
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    const fixture = makeGatewayFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-idle-stream',
        displayName: 'Idle Stream',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/idle-stream`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-idle-stream',
        modelId: 'idle-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      const result = await fixture.gateway.invoke(
        {
          requestId: 'req-idle-stream',
          model: 'idle-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'stream slowly' }],
        },
        { timeoutMs: 100, idleTimeoutMs: 160, hardTimeoutMs: 5_000 },
      );
      expect(hits).toBe(1);
      expect(result.thought).toBe('t0 t1 t2 t3 ');
      expect(result.text).toBe('c4 c5 c6 c7 c8 c9 c10 c11 ');
      const logs = fixture.gateway.listUsageLogs({ modelId: 'idle-model' });
      expect(logs).toHaveLength(1);
      expect(logs[0]!.status).toBe('succeeded');
    } finally {
      fixture.database.close();
    }
  });

  it('fails an idle-timed call with IDLE_TIMEOUT after output stalls', async () => {
    const stub = await startStub((req, res) => {
      if (req.url !== '/idle-stall/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] })}\n\n`,
      );
    });
    const fixture = makeGatewayFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-idle-stall',
        displayName: 'Idle Stall',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/idle-stall`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-idle-stall',
        modelId: 'idle-timeout-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      const started = Date.now();
      await expect(
        fixture.gateway.invoke(
          {
            requestId: 'req-idle-stall',
            model: 'idle-timeout-model',
            taskType: 'prep',
            messages: [{ role: 'user', content: 'stall after one chunk' }],
          },
          { idleTimeoutMs: 120, hardTimeoutMs: 5_000 },
        ),
      ).rejects.toMatchObject({
        code: 'MODEL_UNAVAILABLE',
        upstreamCode: 'IDLE_TIMEOUT',
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      const logs = fixture.gateway.listUsageLogs({
        modelId: 'idle-timeout-model',
        status: 'failed',
      });
      expect(logs).toHaveLength(1);
      expect(logs[0]!.errorCode).toBe('IDLE_TIMEOUT');
      expect(logs[0]!.outputTokens).toBeGreaterThan(0);
    } finally {
      fixture.database.close();
    }
  });

  it('aborts an active stream at the hard cap without retrying', async () => {
    let hits = 0;
    const stub = await startStub((req, res) => {
      if (req.url !== '/hard-cap/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      hits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'more ' } }] })}\n\n`,
        );
      }, 25);
      res.on('close', () => clearInterval(timer));
    });
    const fixture = makeGatewayFixture({
      maxRetries: 2,
      sleep: async () => undefined,
    });
    try {
      fixture.catalog.createProvider({
        id: 'prov-hard-cap',
        displayName: 'Hard Cap',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/hard-cap`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-hard-cap',
        modelId: 'hard-cap-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      await expect(
        fixture.gateway.invoke(
          {
            requestId: 'req-hard-cap',
            model: 'hard-cap-model',
            taskType: 'prep',
            messages: [{ role: 'user', content: 'stream forever' }],
          },
          { idleTimeoutMs: 120, hardTimeoutMs: 260 },
        ),
      ).rejects.toMatchObject({
        code: 'MODEL_UNAVAILABLE',
        upstreamCode: 'HARD_TIMEOUT',
      });
      expect(hits).toBe(1);
      const logs = fixture.gateway.listUsageLogs({
        modelId: 'hard-cap-model',
        status: 'failed',
      });
      expect(logs).toHaveLength(1);
      expect(logs[0]!.errorCode).toBe('HARD_TIMEOUT');
    } finally {
      fixture.database.close();
    }
  });

  it('allows a slow first packet without tripping the dispatcher headers timeout', async () => {
    createdAgents.length = 0;
    const stub = await startStub((req, res) => {
      if (req.url !== '/slow-start/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'slow-start' } }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }, 180);
    });
    const fixture = makeGatewayFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-slow-start',
        displayName: 'Slow Start',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/slow-start`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-slow-start',
        modelId: 'slow-start-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      const result = await fixture.gateway.invoke(
        {
          requestId: 'req-slow-start',
          model: 'slow-start-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'slow headers' }],
        },
        { idleTimeoutMs: 600_000, hardTimeoutMs: 900_000 },
      );
      expect(result.text).toBe('slow-start');
      expect(createdAgents).toHaveLength(1);
      expect(createdAgents[0]!.headersTimeout).toBeGreaterThanOrEqual(900_000);
      expect(createdAgents[0]!.bodyTimeout).toBeGreaterThanOrEqual(600_000);
    } finally {
      fixture.database.close();
    }
  });

  it('aborts cleanly mid-backoff during 5xx retry and enforces per-call timeout while releasing both concurrency slots immediately', async () => {
    let retryStubHits = 0;
    let enteredSleep!: () => void;
    const sleepEnteredPromise = new Promise<void>((resolve) => {
      enteredSleep = resolve;
    });

    const stub = await startStub((req, res) => {
      if (req.url === '/retry-abort/chat/completions') {
        retryStubHits += 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'overloaded' } }));
        return;
      }
      if (req.url === '/hang/chat/completions') {
        // Never respond — forces per-call timeout abort.
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const controllableSleep = (
      _ms: number,
      signal?: AbortSignal,
    ): Promise<void> => {
      enteredSleep();
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('aborted'));
          return;
        }
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('aborted')),
          { once: true },
        );
      });
    };

    const fixture = makeGatewayFixture({
      defaultTimeoutMs: 120,
      maxRetries: 3,
      sleep: controllableSleep,
    });

    try {
      fixture.catalog.createProvider({
        id: 'prov-retry-abort',
        displayName: 'RetryAbort',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/retry-abort`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-retry-abort',
        modelId: 'retry-abort-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      const midBackoffAbort = new AbortController();
      const pendingRetry = fixture.gateway.invoke(
        {
          requestId: 'req-mid-backoff-abort',
          model: 'retry-abort-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'abort during retry sleep' }],
        },
        { signal: midBackoffAbort.signal },
      );

      await sleepEnteredPromise;
      midBackoffAbort.abort(new Error('canceled during backoff'));
      await expect(pendingRetry).rejects.toMatchObject({
        code: 'TASK_FAILED',
      });

      // Only 1 upstream hit occurred before mid-backoff abort; all slots immediately released.
      expect(retryStubHits).toBe(1);
      expect(fixture.gateway.getQueueSnapshot().activeByProvider).toEqual({});
      expect(fixture.gateway.getQueueSnapshot().activeByTaskType).toEqual({});
      const canceledLogs = fixture.gateway.listUsageLogs({
        modelId: 'retry-abort-model',
        status: 'canceled',
      });
      expect(canceledLogs).toHaveLength(1);

      // Per-call timeout aborts hanging fetch, releases slots, and logs failed + TIMEOUT.
      fixture.catalog.createProvider({
        id: 'prov-hang',
        displayName: 'HangProvider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/hang`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-hang',
        modelId: 'hang-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      await expect(
        fixture.gateway.invoke({
          requestId: 'req-timeout-1',
          model: 'hang-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'hang forever' }],
        }),
      ).rejects.toMatchObject({
        code: 'MODEL_UNAVAILABLE',
        canSwitchModel: true,
      });

      expect(fixture.gateway.getQueueSnapshot().activeByProvider).toEqual({});
      expect(fixture.gateway.getQueueSnapshot().activeByTaskType).toEqual({});

      const timeoutLogs = fixture.gateway.listUsageLogs({
        modelId: 'hang-model',
        status: 'failed',
      });
      expect(timeoutLogs).toHaveLength(1);
      expect(timeoutLogs[0]!.errorCode).toBe('TIMEOUT');
      expect(timeoutLogs[0]!.usageEstimated).toBe(true);
    } finally {
      fixture.database.close();
    }
  });

  it('estimates partial outputTokens accurately on stream=false failure and decouples coalesced idempotency aborts across multiple callers', async () => {
    const pendingReleases = new Map<string, () => void>();
    let upstreamAbortedCount = 0;

    const stub = await startStub((req, res) => {
      if (req.url === '/partial-fail/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking through the chapter argument carefully ' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'This is substantial partial output emitted before upstream crashes.' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ error: { message: 'mid-stream failure' } })}\n\n`,
        );
        res.end();
        return;
      }

      if (req.url?.startsWith('/coalesce/')) {
        const key = req.url;
        res.on('close', () => {
          if (!res.writableFinished) {
            upstreamAbortedCount += 1;
          }
        });
        pendingReleases.set(key, () => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [{ message: { content: 'coalesced-ok' } }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            );
          }
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      // 1. Non-streaming (no onEvent) mid-stream failure STILL estimates partial outputTokens > 0!
      fixture.catalog.createProvider({
        id: 'prov-partial',
        displayName: 'PartialFail',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/partial-fail`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-partial',
        modelId: 'partial-fail-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      await expect(
        fixture.gateway.invoke({
          requestId: 'req-partial-nonstream',
          model: 'partial-fail-model',
          taskType: 'chat',
          stream: false,
          messages: [{ role: 'user', content: 'generate partial then fail' }],
        }),
      ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });

      const partialLogs = fixture.gateway.listUsageLogs({
        modelId: 'partial-fail-model',
        status: 'failed',
      });
      expect(partialLogs).toHaveLength(1);
      expect(partialLogs[0]!.usageEstimated).toBe(true);
      expect(partialLogs[0]!.outputTokens).toBeGreaterThan(0);

      // Setup providers for coalesced abort decoupling tests.
      const makeCoalesceModel = (suffix: string) => {
        fixture.catalog.createProvider({
          id: `prov-coal-${suffix}`,
          displayName: `Coalesce ${suffix}`,
          defaultProtocol: 'openai-chat',
          baseUrl: `${stub.url}/coalesce/${suffix}`,
        });
        fixture.catalog.createModel({
          providerId: `prov-coal-${suffix}`,
          modelId: `coal-model-${suffix}`,
          contextWindow: 128_000,
          maxOutput: 8_192,
        });
      };

      // 2. Scenario A: Caller 1 aborts -> ONLY Caller 1 rejects; Caller 2 completes normally!
      makeCoalesceModel('a');
      const ctrlA1 = new AbortController();
      const ctrlA2 = new AbortController();
      const callA1 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-a',
          model: 'coal-model-a',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared A' }],
        },
        { signal: ctrlA1.signal },
      );
      const callA2 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-a',
          model: 'coal-model-a',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared A' }],
        },
        { signal: ctrlA2.signal },
      );

      while (!pendingReleases.has('/coalesce/a/chat/completions')) {
        await new Promise((r) => setImmediate(r));
      }

      ctrlA1.abort(new Error('caller 1 disconnected'));
      await expect(callA1).rejects.toMatchObject({ code: 'TASK_FAILED' });

      // Release upstream -> Caller 2 succeeds!
      pendingReleases.get('/coalesce/a/chat/completions')!();
      const resA2 = await callA2;
      expect(resA2.text).toBe('coalesced-ok');
      expect(upstreamAbortedCount).toBe(0);

      // 3. Scenario B: Caller 2 aborts -> ONLY Caller 2 rejects; Caller 1 completes normally!
      makeCoalesceModel('b');
      const ctrlB1 = new AbortController();
      const ctrlB2 = new AbortController();
      const callB1 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-b',
          model: 'coal-model-b',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared B' }],
        },
        { signal: ctrlB1.signal },
      );
      const callB2 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-b',
          model: 'coal-model-b',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared B' }],
        },
        { signal: ctrlB2.signal },
      );

      while (!pendingReleases.has('/coalesce/b/chat/completions')) {
        await new Promise((r) => setImmediate(r));
      }

      ctrlB2.abort(new Error('caller 2 disconnected'));
      await expect(callB2).rejects.toMatchObject({ code: 'TASK_FAILED' });

      pendingReleases.get('/coalesce/b/chat/completions')!();
      const resB1 = await callB1;
      expect(resB1.text).toBe('coalesced-ok');
      expect(upstreamAbortedCount).toBe(0);

      // 4. Scenario C: ALL coalesced callers abort -> underlying upstream aborts, slots freed, status='canceled' logged!
      makeCoalesceModel('c');
      const ctrlC1 = new AbortController();
      const ctrlC2 = new AbortController();
      const callC1 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-c',
          model: 'coal-model-c',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared C' }],
        },
        { signal: ctrlC1.signal },
      );
      const callC2 = fixture.gateway.invoke(
        {
          requestId: 'req-coal-c',
          model: 'coal-model-c',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'shared C' }],
        },
        { signal: ctrlC2.signal },
      );

      while (!pendingReleases.has('/coalesce/c/chat/completions')) {
        await new Promise((r) => setImmediate(r));
      }

      ctrlC1.abort(new Error('caller 1 gone'));
      await expect(callC1).rejects.toMatchObject({ code: 'TASK_FAILED' });
      expect(
        fixture.gateway.getQueueSnapshot().activeByProvider['prov-coal-c'],
      ).toBe(1);

      ctrlC2.abort(new Error('caller 2 gone'));
      await expect(callC2).rejects.toMatchObject({ code: 'TASK_FAILED' });
      expect(fixture.gateway.getQueueSnapshot().activeByProvider).toEqual({});
      expect(fixture.gateway.getQueueSnapshot().activeByTaskType).toEqual({});
      const canceledC = fixture.gateway.listUsageLogs({
        modelId: 'coal-model-c',
        status: 'canceled',
      });
      expect(canceledC).toHaveLength(1);
      // Wait briefly for server socket close notification after upstream fetch abort.
      const abortedObserved = await new Promise<boolean>((resolve) => {
        const start = Date.now();
        const poll = () => {
          if (upstreamAbortedCount >= 1) {
            resolve(true);
            return;
          }
          if (Date.now() - start > 300) {
            resolve(false);
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      expect(abortedObserved).toBe(true);
    } finally {
      fixture.database.close();
    }
  });

  it('clamps output limits against matched maxOutput and contextWindow and keeps ACP prompt parameters contract-safe', async () => {
    const postedBodies: Record<string, unknown>[] = [];
    const stub = await startStub((_req, res, body) => {
      postedBodies.push(body as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'budget-ok' }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    const fixture = makeGatewayFixture();
    try {
      fixture.catalog.createProvider({
        id: 'budget-http',
        displayName: 'Budget HTTP',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/budget`,
      });
      fixture.catalog.createModel({
        providerId: 'budget-http',
        modelId: 'gemini-4-hydrogen',
        contextWindow: 4096,
        maxOutput: 512,
      });

      const bounded = await fixture.gateway.invoke({
        requestId: 'budget-max-output-1',
        model: 'gemini-4-hydrogen',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'hello' }],
        maxOutputTokens: 4096,
      });
      expect(bounded.text).toBe('budget-ok');
      expect(postedBodies[0]).toMatchObject({ max_tokens: 512 });

      const longMessages = [
        { role: 'user' as const, content: 'token '.repeat(2600) },
      ];
      const expectedRemaining = 4096 - estimateMessagesTokens(longMessages);
      expect(expectedRemaining).toBeGreaterThan(0);
      expect(expectedRemaining).toBeLessThan(512);
      await fixture.gateway.invoke({
        requestId: 'budget-context-1',
        model: 'gemini-4-hydrogen',
        taskType: 'chat',
        messages: longMessages,
        maxOutputTokens: 4096,
      });
      expect(postedBodies[1]).toMatchObject({
        max_tokens: expectedRemaining,
      });

      await fixture.gateway.invoke({
        requestId: 'budget-overflow-1',
        model: 'gemini-4-hydrogen',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
      });
      expect(postedBodies[2]).toMatchObject({ max_tokens: 1 });

      // ACP models enforce contextWindow through the same budget, but the
      // session/prompt protocol receives no unsupported output/temperature
      // parameters.
      const acpOptions: Array<Record<string, unknown>> = [];
      const acpGateway = createModelGatewayService({
        db: fixture.database.db,
        catalogService: fixture.catalog,
        clock: fixture.clock,
        redactor: fixture.redactor,
        acpExecutor: {
          execute: async (options) => {
            acpOptions.push(options as unknown as Record<string, unknown>);
            return {
              text: 'acp-budget-ok',
              thought: '',
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheHitTokens: 0,
                cacheWriteTokens: 0,
                usageEstimated: true,
              },
            };
          },
        },
      });
      const now = fixture.clock.toIsoString();
      fixture.database.db
        .prepare(
          `INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
           VALUES ('acp-budget', 'acp', 'ACP Budget', ?, ?)`,
        )
        .run(now, now);
      fixture.database.db
        .prepare(
          `INSERT INTO acp_provider_configs (provider_id, driver, command, auth_home, updated_at)
           VALUES ('acp-budget', 'agy', 'unused', '/unused', ?)`,
        )
        .run(now);
      fixture.database.db.exec(
        "UPDATE acp_provider_configs SET auth_status = 'logged_in' WHERE provider_id = 'acp-budget'",
      );
      fixture.catalog.createModel({
        providerId: 'acp-budget',
        modelId: 'gemini-4-carbon',
        contextWindow: 2048,
        maxOutput: 256,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low', 'medium', 'high'],
        enabled: true,
      });

      const acpResult = await acpGateway.invoke({
        requestId: 'budget-acp-1',
        model: 'gemini-4-carbon',
        providerId: 'acp-budget',
        taskType: 'chat',
        reasoningLevel: 'high',
        messages: [{ role: 'user', content: 'hello acp' }],
        maxOutputTokens: 9999,
        temperature: 0.4,
      });
      expect(acpResult.text).toBe('acp-budget-ok');
      expect(acpOptions).toHaveLength(1);
      expect(acpOptions[0]).not.toHaveProperty('maxOutputTokens');
      expect(acpOptions[0]).not.toHaveProperty('temperature');
      expect(acpOptions[0]).toMatchObject({
        providerId: 'acp-budget',
        modelId: 'gemini-4-carbon',
        reasoningLevel: 'high',
      });
    } finally {
      fixture.database.close();
    }
  });

  it('persists bookId, subTask and redacted/truncated errorDetailRedacted without affecting idempotency', async () => {
    let callCount = 0;
    const rawSk = 'sk-test-abcdefghijklmnop';
    const rawBearer = 'xyz123456';
    const stub = await startStub((req, res) => {
      callCount += 1;
      if (callCount === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3 },
          }),
        );
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `bad key ${rawSk}; Authorization: Bearer ${rawBearer}; upstream rejected`,
            code: `ERR_${'C'.repeat(150)}`,
          },
        }),
      );
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      const now = fixture.clock.toIsoString();
      const insertBook = fixture.database.db.prepare(
        `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 100, ?, 'cognitive', 1, 10, 'readable', ?, ?)`,
      );
      insertBook.run(
        'book-a',
        'hash-a',
        'Book A',
        'a.pdf',
        'books/a.pdf',
        now,
        now,
      );
      insertBook.run(
        'book-b',
        'hash-b',
        'Book B',
        'b.pdf',
        'books/b.pdf',
        now,
        now,
      );

      fixture.catalog.createProvider({
        id: 'prov-detail',
        displayName: 'Detail Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: stub.url,
        apiKey: rawSk,
      });
      fixture.catalog.createModel({
        providerId: 'prov-detail',
        modelId: 'detail-model',
        protocol: 'openai-chat',
        contextWindow: 128_000,
        maxOutput: 4_096,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium', 'high'],
        enabled: true,
      });

      const okRes = await fixture.gateway.invoke(
        {
          requestId: 'detail-ok-1',
          bookId: 'book-a',
          model: 'detail-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'hello' }],
        },
        { subTask: 'prep-extract:chunk-1' },
      );
      expect(okRes.text).toBe('ok');

      // Replaying the same requestId with a different subTask must remain an idempotent replay.
      const replayRes = await fixture.gateway.invoke(
        {
          requestId: 'detail-ok-1',
          bookId: 'book-a',
          model: 'detail-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'hello' }],
        },
        { subTask: 'prep-extract:chunk-2' },
      );
      expect(replayRes.idempotentReplay).toBe(true);
      expect(callCount).toBe(1);

      await expect(
        fixture.gateway.invoke(
          {
            requestId: 'detail-err-1',
            bookId: 'book-b',
            model: 'detail-model',
            taskType: 'prep',
            messages: [{ role: 'user', content: 'fail me' }],
          },
          { subTask: 'prep-questions' },
        ),
      ).rejects.toThrow();

      const allLogs = fixture.gateway.listUsageLogs();
      expect(allLogs).toHaveLength(2);

      const bookALogs = fixture.gateway.listUsageLogs({ bookId: 'book-a' });
      expect(bookALogs).toHaveLength(1);
      expect(bookALogs[0]).toMatchObject({
        requestId: 'detail-ok-1',
        bookId: 'book-a',
        subTask: 'prep-extract:chunk-1',
        status: 'succeeded',
        errorDetailRedacted: null,
      });

      const bookBLogs = fixture.gateway.listUsageLogs({ bookId: 'book-b' });
      expect(bookBLogs).toHaveLength(1);
      const errLog = bookBLogs[0]!;
      expect(errLog.requestId).toBe('detail-err-1');
      expect(errLog.bookId).toBe('book-b');
      expect(errLog.subTask).toBe('prep-questions');
      expect(errLog.status).toBe('failed');
      expect(errLog.errorCode?.length).toBeLessThanOrEqual(120);
      expect(errLog.errorDetailRedacted).toBeTruthy();
      expect(errLog.errorDetailRedacted).toContain('[REDACTED]');
      expect(errLog.errorDetailRedacted).not.toContain(rawSk);
      expect(errLog.errorDetailRedacted).not.toContain(rawBearer);

      // Verify 1000-char truncation via a long ACP executor error containing secrets.
      const longGateway = createModelGatewayService({
        db: fixture.database.db,
        catalogService: fixture.catalog,
        clock: fixture.clock,
        redactor: fixture.redactor,
        maxRetries: 0,
        acpExecutor: {
          async execute() {
            throw new Error(
              `ACP failed ${rawSk}; Authorization: Bearer ${rawBearer}; ${'x'.repeat(1200)}`,
            );
          },
        },
      });
      fixture.database.db
        .prepare(
          `INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
           VALUES ('acp-detail', 'acp', 'ACP Detail', ?, ?)`,
        )
        .run(now, now);
      fixture.database.db
        .prepare(
          `INSERT INTO acp_provider_configs (provider_id, driver, command, auth_home, updated_at)
           VALUES ('acp-detail', 'agy', 'unused', '/unused', ?)`,
        )
        .run(now);
      fixture.database.db.exec(
        "UPDATE acp_provider_configs SET auth_status = 'logged_in' WHERE provider_id = 'acp-detail'",
      );
      fixture.catalog.createModel({
        providerId: 'acp-detail',
        modelId: 'acp-detail-model',
        contextWindow: 128_000,
        maxOutput: 4_096,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium', 'high'],
        enabled: true,
      });
      await expect(
        longGateway.invoke(
          {
            requestId: 'detail-long-err',
            bookId: 'book-a',
            model: 'acp-detail-model',
            providerId: 'acp-detail',
            taskType: 'prep',
            messages: [{ role: 'user', content: 'boom' }],
          },
          { subTask: 'prep-extract:chunk-9' },
        ),
      ).rejects.toThrow();

      const acpErrLog = fixture.gateway
        .listUsageLogs({ bookId: 'book-a' })
        .find((l) => l.requestId === 'detail-long-err');
      expect(acpErrLog).toBeDefined();
      expect(acpErrLog!.subTask).toBe('prep-extract:chunk-9');
      expect(acpErrLog!.errorDetailRedacted).toBeTruthy();
      expect(acpErrLog!.errorDetailRedacted!.length).toBe(1000);
      expect(acpErrLog!.errorDetailRedacted).toContain('[REDACTED]');
      expect(acpErrLog!.errorDetailRedacted).not.toContain(rawSk);
      expect(acpErrLog!.errorDetailRedacted).not.toContain(rawBearer);
    } finally {
      fixture.database.close();
    }
  });

  it('holds the SemaphorePermit across all slow SSE chunks, queues competing background work at maxConcurrency=1, and releases idempotently on completion or abort', async () => {
    const createGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    let requestCount = 0;
    let firstGates = { chunk2: createGate(), chunk3: createGate() };
    let secondGates = { chunk2: createGate(), chunk3: createGate() };
    const chunk2AbortObserved = createGate();

    const stub = await startStub(async (_req, res) => {
      requestCount += 1;
      const hit = requestCount;
      const gates = hit === 1 ? firstGates : secondGates;
      let closed = false;
      res.on('close', () => {
        closed = true;
        if (hit === 3) {
          chunk2AbortObserved.release();
        }
      });

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `hit${hit}-c1` } }] })}\n\n`,
      );
      await gates.chunk2.promise;
      if (closed || res.destroyed) return;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `hit${hit}-c2` } }] })}\n\n`,
      );
      await gates.chunk3.promise;
      if (closed || res.destroyed) return;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `hit${hit}-c3` }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3 } })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      fixture.catalog.createProvider({
        id: 'prov-slow',
        displayName: 'Slow SSE Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/slow`,
        maxConcurrency: 1,
      });
      fixture.catalog.createModel({
        providerId: 'prov-slow',
        modelId: 'slow-model',
        contextWindow: 128_000,
        maxOutput: 4_096,
        enabled: true,
      });

      // 1. Slow stream holds slot from chunk 1 through chunk 3 while a 2nd background call stays queued.
      const chunk1Arrived = createGate();
      const receivedChunks: string[] = [];
      const firstCall = fixture.gateway.invoke(
        {
          requestId: 'slow-bg-1',
          model: 'slow-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'slow stream' }],
        },
        {
          onEvent(event) {
            if (event.type === 'text_delta') {
              receivedChunks.push(event.text);
              if (receivedChunks.length === 1) {
                chunk1Arrived.release();
              }
            }
          },
        },
      );

      await chunk1Arrived.promise;
      expect(
        fixture.gateway.getConcurrencySnapshot().activeByProvider['prov-slow'],
      ).toBe(1);

      let secondStarted = false;
      const secondCall = fixture.gateway
        .invoke({
          requestId: 'slow-bg-2',
          model: 'slow-model',
          taskType: 'prep',
          messages: [{ role: 'user', content: 'queued behind slow' }],
        })
        .then((res) => {
          secondStarted = true;
          return res;
        });

      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(1);
      expect(
        fixture.gateway.getConcurrencySnapshot().activeByProvider['prov-slow'],
      ).toBe(1);
      expect(secondStarted).toBe(false);

      // Release chunk 2: slot MUST still be occupied and 2nd request still queued.
      firstGates.chunk2.release();
      while (receivedChunks.length < 2) {
        await new Promise((r) => setImmediate(r));
      }
      expect(
        fixture.gateway.getConcurrencySnapshot().activeByProvider['prov-slow'],
      ).toBe(1);
      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(1);
      expect(secondStarted).toBe(false);

      // Finish first stream -> second call acquires and completes after its gates open.
      firstGates.chunk3.release();
      const firstResult = await firstCall;
      expect(firstResult.text).toBe('hit1-c1hit1-c2hit1-c3');

      secondGates.chunk2.release();
      secondGates.chunk3.release();
      const secondResult = await secondCall;
      expect(secondStarted).toBe(true);
      expect(secondResult.text).toBe('hit2-c1hit2-c2hit2-c3');
      expect(fixture.gateway.getConcurrencySnapshot().activeByProvider).toEqual(
        {},
      );
      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(0);

      // 2. Mid-stream abort releases the permit immediately and idempotently.
      firstGates = { chunk2: createGate(), chunk3: createGate() };
      secondGates = { chunk2: createGate(), chunk3: createGate() };
      const abortCtrl = new AbortController();
      const abortChunk1 = createGate();
      const abortCall = fixture.gateway.invoke(
        {
          requestId: 'slow-abort-1',
          model: 'slow-model',
          taskType: 'chat',
          messages: [{ role: 'user', content: 'abort mid stream' }],
        },
        {
          signal: abortCtrl.signal,
          onEvent(event) {
            if (event.type === 'text_delta') {
              abortChunk1.release();
            }
          },
        },
      );

      await abortChunk1.promise;
      expect(
        fixture.gateway.getConcurrencySnapshot().activeByProvider['prov-slow'],
      ).toBe(1);

      abortCtrl.abort(new Error('client closed'));
      await expect(abortCall).rejects.toMatchObject({ code: 'TASK_FAILED' });
      expect(fixture.gateway.getConcurrencySnapshot().activeByProvider).toEqual(
        {},
      );
      expect(fixture.gateway.getConcurrencySnapshot().activeByTaskType).toEqual(
        {},
      );
      await chunk2AbortObserved.promise;
    } finally {
      fixture.database.close();
    }
  });

  it('routes taskType=classify with lane=interactive into the reserved foreground slot while plain classify queues behind background prep', async () => {
    const createGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    const prepEntered = createGate();
    const prepRelease = createGate();
    const interactiveEntered = createGate();
    const bgClassifyEntered = createGate();
    let bgClassifyStarted = false;

    const stub = await startStub(async (_req, res, body) => {
      const payload = body as {
        messages: Array<{ content: string }>;
      };
      const label = payload.messages[0]?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (label === 'prep-bg') {
        prepEntered.release();
        await prepRelease.promise;
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'prep-done' } }],
          }),
        );
        return;
      }
      if (label === 'classify-interactive') {
        interactiveEntered.release();
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'interactive-done' } }],
          }),
        );
        return;
      }
      bgClassifyStarted = true;
      bgClassifyEntered.release();
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'bg-classify-done' } }],
        }),
      );
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      fixture.catalog.createProvider({
        id: 'prov-lane',
        displayName: 'Lane Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/lane`,
        maxConcurrency: 2,
      });
      fixture.catalog.createModel({
        providerId: 'prov-lane',
        modelId: 'lane-model',
        tier: 'fast',
        contextWindow: 128_000,
        maxOutput: 4_096,
        enabled: true,
      });

      // 1. Occupy the single background slot with prep (1 slot remains reserved for foreground).
      const prepCall = fixture.gateway.invoke({
        requestId: 'lane-prep-1',
        model: 'lane-model',
        taskType: 'prep',
        messages: [{ role: 'user', content: 'prep-bg' }],
      });
      await prepEntered.promise;
      expect(
        fixture.gateway.getConcurrencySnapshot().backgroundActiveByProvider[
          'prov-lane'
        ],
      ).toBe(1);

      // 2. Plain classify (no lane override) MUST stay on background lane and queue.
      const bgClassifyCall = fixture.gateway.invoke({
        requestId: 'lane-classify-bg',
        model: 'lane-model',
        taskType: 'classify',
        messages: [{ role: 'user', content: 'classify-bg' }],
      });
      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(1);
      expect(bgClassifyStarted).toBe(false);

      // 3. classify + lane: 'interactive' MUST immediately take the reserved foreground slot.
      const interactiveCall = fixture.gateway.invoke(
        {
          requestId: 'lane-classify-fg',
          model: 'lane-model',
          taskType: 'classify',
          messages: [{ role: 'user', content: 'classify-interactive' }],
        },
        { lane: 'interactive' },
      );
      await interactiveEntered.promise;
      const interactiveResult = await interactiveCall;
      expect(interactiveResult.text).toBe('interactive-done');
      expect(bgClassifyStarted).toBe(false);
      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(1);

      // 4. Releasing prep frees the background slot for queued plain classify.
      prepRelease.release();
      expect((await prepCall).text).toBe('prep-done');
      await bgClassifyEntered.promise;
      expect((await bgClassifyCall).text).toBe('bg-classify-done');
      expect(fixture.gateway.getConcurrencySnapshot().activeByProvider).toEqual(
        {},
      );
      expect(fixture.gateway.getConcurrencySnapshot().queued).toBe(0);
    } finally {
      prepRelease.release();
      fixture.database.close();
    }
  });

  it('applies runtime_settings.interactive_idle_timeout_seconds by default to foreground SSE streams (keeps active streams past 120s alive and aborts stalled streams)', async () => {
    createdAgents.length = 0;
    const activeResponses: Array<{
      write: (chunk: string) => void;
      end: (chunk?: string) => void;
    }> = [];
    const stub = await startStub((req, res) => {
      if (req.url !== '/fg-idle/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      activeResponses.push({
        write: (chunk) => {
          if (!res.destroyed && !res.writableEnded) res.write(chunk);
        },
        end: (chunk) => {
          if (!res.destroyed && !res.writableEnded) res.end(chunk);
        },
      });
    });

    const fixture = makeGatewayFixture({ maxRetries: 0 });
    try {
      fixture.database.db
        .prepare(
          'UPDATE runtime_settings SET interactive_idle_timeout_seconds = 15 WHERE id = 1',
        )
        .run();
      fixture.catalog.createProvider({
        id: 'prov-fg-idle',
        displayName: 'FG Idle Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: `${stub.url}/fg-idle`,
        maxConcurrency: 2,
      });
      fixture.catalog.createModel({
        providerId: 'prov-fg-idle',
        modelId: 'fg-idle-model',
        tier: 'standard',
        contextWindow: 128_000,
        maxOutput: 8_192,
        enabled: true,
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        // 1. Active stream sending thought_delta/text_delta every 10s for 140s (> old 120s cap) succeeds!
        const events: string[] = [];
        const alivePromise = fixture.gateway.invoke(
          {
            requestId: 'req-fg-alive',
            model: 'fg-idle-model',
            taskType: 'chat',
            messages: [{ role: 'user', content: 'long reasoning stream' }],
          },
          {
            onEvent(event) {
              if (event.type === 'thought_delta')
                events.push(`T:${event.text}`);
              if (event.type === 'text_delta') events.push(`C:${event.text}`);
            },
          },
        );

        await vi.waitFor(() => expect(activeResponses).toHaveLength(1));
        // Assert dispatcher timeouts never undercut slow-thinking first tokens
        // (checked via the pure helper because earlier tests may warm the Agent cache).
        const fgDispatcher = httpDispatcherTimeouts({
          idleTimeoutMs: 15_000,
          hardTimeoutMs: 600_000,
        });
        expect(fgDispatcher.headersTimeout).toBeGreaterThanOrEqual(600_000);
        expect(fgDispatcher.bodyTimeout).toBeGreaterThanOrEqual(600_000);
        if (createdAgents.length > 0) {
          expect(createdAgents[0]!.headersTimeout).toBeGreaterThanOrEqual(
            600_000,
          );
          expect(createdAgents[0]!.bodyTimeout).toBeGreaterThanOrEqual(600_000);
        }

        for (let step = 0; step < 14; step += 1) {
          await vi.advanceTimersByTimeAsync(10_000);
          const delta =
            step < 4
              ? { reasoning_content: `t${step} ` }
              : { content: `c${step} ` };
          activeResponses[0]!.write(
            `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`,
          );
          await vi.waitFor(() => expect(events.length).toBe(step + 1));
        }
        activeResponses[0]!.end('data: [DONE]\n\n');
        const aliveResult = await alivePromise;
        expect(aliveResult.thought).toBe('t0 t1 t2 t3 ');
        expect(aliveResult.text).toContain('c13 ');
        expect(
          fixture.gateway.getConcurrencySnapshot().activeByProvider,
        ).toEqual({});

        // 2. Stalled stream aborts at interactive_idle_timeout_seconds (15s) and frees slot.
        const stallEvents: string[] = [];
        const stallPromise = fixture.gateway.invoke(
          {
            requestId: 'req-fg-stall',
            model: 'fg-idle-model',
            taskType: 'chat',
            messages: [{ role: 'user', content: 'stalled stream' }],
          },
          {
            onEvent(event) {
              if (event.type === 'text_delta') stallEvents.push(event.text);
            },
          },
        );
        const stallExpectation = expect(stallPromise).rejects.toMatchObject({
          code: 'MODEL_UNAVAILABLE',
          upstreamCode: 'IDLE_TIMEOUT',
        });

        await vi.waitFor(() => expect(activeResponses).toHaveLength(2));
        activeResponses[1]!.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi ' } }] })}\n\n`,
        );
        await vi.waitFor(() => expect(stallEvents).toEqual(['hi ']));

        // Advance just past 15s idle timeout.
        await vi.advanceTimersByTimeAsync(15_050);
        await stallExpectation;
        expect(
          fixture.gateway.getConcurrencySnapshot().activeByProvider,
        ).toEqual({});
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fixture.database.close();
    }
  });
});
