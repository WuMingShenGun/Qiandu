import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelServiceError } from '../models/errors.ts';
import {
  createManualClock,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  type GatewayStreamEvent,
} from '@qiandu/shared';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  discoverAcpModels,
  executeAcpModelCall,
  parseAcpSessionModels,
  runAcpConnectivityTest,
} from './acp-adapter.ts';
import { parseAcpEnv } from './acp-env.ts';
import {
  createAcpProcessManager,
  type AcpProviderRuntimeSpec,
} from './acp-process-manager.ts';
import { resolveAuthHome } from './acp-workspace.ts';

const MOCK_CLI_PATH = resolve(
  fileURLToPath(new URL('../../test/mock-acp-cli.mjs', import.meta.url)),
);

const tempDirs: string[] = [];
const activeManagers: Array<{ shutdownAll(): Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop();
    if (mgr) {
      await mgr.shutdownAll();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ACP real child_process.spawn runtime, guardrails, idle reclamation, cancel, and rebuild', () => {
  it.each([true, false])(
    'checks policy on initial and recovery sends with singleAttempt=%s',
    async (singleAttempt) => {
      const temp = makeTempDir('qiandu-acp-send-');
      const dataDir = initializeDataDir(join(temp, 'data'));
      const marker = join(temp, 'exit-once');
      const promptLog = join(temp, 'prompts');
      const providerId = 'mock-send';
      const manager = createAcpProcessManager({
        dataDir,
        clock: createManualClock('2026-12-14T13:00:00Z'),
        redactor: createSecretRedactor(),
        idleSweepIntervalMs: 0,
        resolveSpec: () => ({
          providerId,
          driver: 'agy',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
          authHome: resolveAuthHome({ dataDir, providerId }),
          parsedEnv: parseAcpEnv(
            `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_CRASH_ONCE_FILE="${marker}"\nMOCK_ACP_PROMPT_LOG="${promptLog}"`,
          ),
          pureChat: true,
          idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
        }),
      });
      activeManagers.push(manager);
      const options = {
        processManager: manager,
        providerId,
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hello' }],
      } as const;
      const acquired = await manager.acquireProcess(providerId);
      const client = acquired.process.client;
      acquired.release();
      const request = vi.spyOn(client, 'request');
      const denied = new ModelServiceError({
        statusCode: 403,
        category: 'auth',
        code: 'FORBIDDEN',
        reason: 'book_not_authorized',
        message: 'Not authorized',
      });
      const reject = vi.fn(() => {
        throw denied;
      });
      await expect(
        executeAcpModelCall({ ...options, beforeSend: reject }),
      ).rejects.toBe(denied);
      expect(reject).toHaveBeenCalledOnce();
      expect(
        request.mock.calls.some(([method]) => method === 'session/new'),
      ).toBe(true);
      expect(
        request.mock.calls.some(([method]) => method === 'session/prompt'),
      ).toBe(false);
      let checks = 0;
      const allow = vi.fn(() => {
        if (++checks > 1) throw denied;
      });
      await expect(
        executeAcpModelCall({ ...options, singleAttempt, beforeSend: allow }),
      ).rejects.toMatchObject(
        singleAttempt
          ? { isProcessExit: true }
          : { code: 'FORBIDDEN', statusCode: 403 },
      );
      expect(allow).toHaveBeenCalledTimes(singleAttempt ? 1 : 2);
      expect(
        request.mock.calls.filter(([method]) => method === 'session/prompt'),
      ).toHaveLength(1);
      expect(readFileSync(promptLog, 'utf8').trim().split('\n')).toHaveLength(
        1,
      );
      expect(existsSync(marker)).toBe(true);
      expect(client.getGuardrailStats().toolCallCount).toBe(0);
    },
  );
  it('supports lazy startup, 15-min ManualClock idle reclamation, envHash graceful restart, and shutdown cleanup', async () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-rt-'));
    const clock = createManualClock('2026-12-14T10:00:00.000Z');
    const redactor = createSecretRedactor();

    let envText =
      'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_ECHO_ENV=CUSTOM_STAGE\nCUSTOM_STAGE=v1\nHOST_VAR_DEL=';
    const makeSpec = (): AcpProviderRuntimeSpec => {
      const parsedEnv = parseAcpEnv(envText);
      const authHome = resolveAuthHome({ dataDir, providerId: 'agy-rt' });
      return {
        providerId: 'agy-rt',
        driver: 'agy',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        authHome,
        parsedEnv,
        pureChat: true,
        idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
      };
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) => (id === 'agy-rt' ? makeSpec() : null),
    });
    activeManagers.push(manager);

    // Lazy startup: zero child processes spawned before first call.
    expect(manager.isRunning('agy-rt')).toBe(false);

    const first = await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-rt',
      modelId: 'gemini-2.5-pro',
      reasoningLevel: 'high',
      messages: [{ role: 'user', content: 'hello-1' }],
    });
    expect(manager.isRunning('agy-rt')).toBe(true);
    const firstPid = manager.getProcessInfo('agy-rt')!.pid;
    expect(first.text).toContain(`pid=${firstPid}`);
    expect(first.text).toContain('model=gemini-2.5-pro');
    expect(first.text).toContain('thought=high');
    expect(first.text).toContain('env:CUSTOM_STAGE=v1');
    expect(first.thought).toContain('thinking(high)');
    expect(first.usage).toEqual({
      inputTokens: 24,
      outputTokens: 18,
      cacheHitTokens: 6,
      cacheWriteTokens: 2,
      usageEstimated: false,
    });

    // Updating acp.env changes envHash and triggers graceful restart with new PID & env.
    envText =
      'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_ECHO_ENV=CUSTOM_STAGE\nCUSTOM_STAGE=v2';
    const restarted = await manager.restartIfRunning('agy-rt');
    expect(restarted).toBe(true);
    expect(manager.isRunning('agy-rt')).toBe(true);
    const secondPid = manager.getProcessInfo('agy-rt')!.pid;
    expect(secondPid).not.toBe(firstPid);

    const second = await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-rt',
      modelId: 'claude-sonnet-4',
      reasoningLevel: 'low',
      messages: [{ role: 'user', content: 'hello-2' }],
    });
    expect(second.text).toContain(`pid=${secondPid}`);
    expect(second.text).toContain('env:CUSTOM_STAGE=v2');
    expect(second.text).toContain('model=claude-sonnet-4');
    expect(second.text).toContain('thought=low');

    // Advancing clock by 14 minutes does NOT reclaim.
    clock.advanceBy(14 * 60 * 1000);
    expect(await manager.sweepIdleProcesses()).toEqual([]);
    expect(manager.isRunning('agy-rt')).toBe(true);

    // Advancing past 15 minutes reclaims idle process cleanly with zero real sleeps.
    clock.advanceBy(60 * 1000);
    expect(await manager.sweepIdleProcesses()).toEqual(['agy-rt']);
    expect(manager.isRunning('agy-rt')).toBe(false);
  });

  it('enforces chat-only protocol guardrails preserving exact string reverse-request IDs, denies permissions, returns -32601 for fs/* and terminal/*, with tool_call = 0', async () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-guard-'));
    const clock = createManualClock('2026-12-14T11:00:00.000Z');
    const redactor = createSecretRedactor();

    const spec: AcpProviderRuntimeSpec = {
      providerId: 'agy-guard',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-guard' }),
      parsedEnv: parseAcpEnv(
        'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_TRIGGER_GUARDRAILS=1',
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) => (id === 'agy-guard' ? spec : null),
    });
    activeManagers.push(manager);

    const testResult = await runAcpConnectivityTest({
      processManager: manager,
      providerId: 'agy-guard',
    });

    expect(testResult.ok).toBe(true);
    expect(testResult.toolCallCount).toBe(0);
    expect(testResult.permissionRequestCount).toBe(1);
    expect(testResult.blockedMethodCount).toBe(2);
    expect(testResult.pingReply).toContain('pong');

    // Parse the mock CLI's recorded responses to verify verbatim string IDs & codes.
    const auditJson = testResult.pingReply!.slice('pong '.length);
    const audit = JSON.parse(auditJson) as {
      perm: {
        id: unknown;
        idType: string;
        result: { outcome: { outcome: string; optionId?: string } } | null;
      };
      fs: { id: unknown; idType: string; errorCode: number };
      terminal: { id: unknown; idType: string; errorCode: number };
    };

    expect(audit.perm.id).toBe('perm-str-1');
    expect(audit.perm.idType).toBe('string');
    expect(
      audit.perm.result?.outcome.outcome === 'cancelled' ||
        audit.perm.result?.outcome.optionId === 'reject-once',
    ).toBe(true);

    expect(audit.fs.id).toBe('fs-str-2');
    expect(audit.fs.idType).toBe('string');
    expect(audit.fs.errorCode).toBe(-32601);

    expect(audit.terminal.id).toBe('term-str-3');
    expect(audit.terminal.idType).toBe('string');
    expect(audit.terminal.errorCode).toBe(-32601);
  });

  it('keeps distinct ACP efforts and the original config values and variant IDs', () => {
    const values = ['max', 'XHigh', 'low', 'minimal', 'minimum', 'med'];
    const parsed = parseAcpSessionModels({
      configOptions: [
        { id: 'model', type: 'select', options: [{ value: 'example' }] },
        {
          id: 'reasoning_effort',
          type: 'select',
          options: values.map((value) => ({ value })),
        },
      ],
    });
    expect(parsed.models[0]?.reasoningLevels).toEqual([
      'minimal',
      'low',
      'medium',
      'xhigh',
      'max',
    ]);
    expect(parsed.rawThoughtValues).toEqual({
      minimal: 'minimal',
      low: 'low',
      medium: 'med',
      xhigh: 'XHigh',
      max: 'max',
    });
    const variants = parseAcpSessionModels({
      availableModels: [
        { modelId: 'example:XHigh', name: 'Example (XHigh)' },
        { modelId: 'example-minimal' },
        { modelId: 'max/example' },
      ],
    });
    expect(variants.models).toEqual([
      {
        modelId: 'example',
        displayName: 'Example',
        configOptionSupported: false,
        reasoningLevels: ['minimal', 'xhigh', 'max'],
        variantMapping: {
          minimal: 'example-minimal',
          xhigh: 'example:XHigh',
          max: 'max/example',
        },
      },
    ]);
  });

  it('decouples configOptions model + thought_level and falls back to variant folding + session/set_model when configOptions is absent', async () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-models-'));
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    const redactor = createSecretRedactor();

    const modernSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-modern',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-modern' }),
      parsedEnv: parseAcpEnv('MOCK_ACP_NO_AUTH=1'),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const legacySpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-legacy',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-legacy' }),
      parsedEnv: parseAcpEnv('MOCK_ACP_NO_AUTH=1\nMOCK_ACP_LEGACY_MODELS=1'),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) =>
        id === 'agy-modern'
          ? modernSpec
          : id === 'agy-legacy'
            ? legacySpec
            : null,
    });
    activeManagers.push(manager);

    const modernDiscovered = await discoverAcpModels({
      processManager: manager,
      providerId: 'agy-modern',
    });
    expect(modernDiscovered.configOptionsSupported).toBe(true);
    expect(modernDiscovered.modelOptionId).toBe('model');
    expect(modernDiscovered.thoughtLevelOptionId).toBe('thought_level');
    expect(modernDiscovered.models).toEqual([
      {
        modelId: 'gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'gemini-helium',
        displayName: 'Gemini Helium',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
      {
        modelId: 'agy-unknown-experimental-model',
        displayName: 'AGY Unknown Experimental Model',
        reasoningLevels: ['low', 'medium', 'high', 'max'],
        configOptionSupported: true,
      },
    ]);

    const legacyDiscovered = await discoverAcpModels({
      processManager: manager,
      providerId: 'agy-legacy',
    });
    expect(legacyDiscovered.configOptionsSupported).toBe(false);
    const sonnet = legacyDiscovered.models.find(
      (m) => m.modelId === 'claude-sonnet-4',
    )!;
    expect(sonnet.reasoningLevels).toEqual(['low', 'medium', 'high']);
    expect(sonnet.variantMapping).toEqual({
      low: 'low/claude-sonnet-4',
      medium: 'medium/claude-sonnet-4',
      high: 'high/claude-sonnet-4',
    });

    // Invoking legacy model with reasoningLevel='high' falls back to prefix folding + session/set_model!
    const legacyReply = await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-legacy',
      modelId: 'claude-sonnet-4',
      reasoningLevel: 'high',
      messages: [{ role: 'user', content: 'hi legacy' }],
    });
    expect(legacyReply.text).toContain('model=high/claude-sonnet-4');

    // Pure parser sanity for suffix variants as well.
    const suffixParsed = parseAcpSessionModels({
      models: {
        availableModels: [
          { modelId: 'o3-mini-low', name: 'o3-mini (Low)' },
          { modelId: 'o3-mini-high', name: 'o3-mini (High)' },
        ],
      },
    });
    expect(suffixParsed.models).toEqual([
      {
        modelId: 'o3-mini',
        displayName: 'o3-mini',
        reasoningLevels: ['low', 'high'],
        configOptionSupported: false,
        variantMapping: {
          low: 'o3-mini-low',
          high: 'o3-mini-high',
        },
      },
    ]);
  });

  it('sends session/cancel on AbortSignal and automatically rebuilds once on unexpected child exit', async () => {
    const temp = makeTempDir('qiandu-acp-cancel-');
    const dataDir = initializeDataDir(join(temp, 'data'));
    const cancelLogPath = join(temp, 'cancel.log');
    const crashMarkerPath = join(temp, 'crashed.flag');
    const clock = createManualClock('2026-12-14T13:00:00.000Z');
    const redactor = createSecretRedactor();

    const cancelSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-cancel',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-cancel' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_CANCEL_LOG="${cancelLogPath}"\nMOCK_ACP_OMIT_USAGE=1`,
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const crashSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-crash',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-crash' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_CRASH_ONCE_FILE="${crashMarkerPath}"`,
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) =>
        id === 'agy-cancel'
          ? cancelSpec
          : id === 'agy-crash'
            ? crashSpec
            : null,
    });
    activeManagers.push(manager);

    // 1. AbortSignal fired deterministically once session/prompt is in flight immediately sends session/cancel and rejects promptly.
    const abortCtrl = new AbortController();
    await expect(
      executeAcpModelCall({
        processManager: manager,
        providerId: 'agy-cancel',
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'HOLD_MS:5000' }],
        signal: abortCtrl.signal,
        onEvent: () => {
          if (!abortCtrl.signal.aborted) {
            abortCtrl.abort(new Error('user canceled'));
          }
        },
      }),
    ).rejects.toThrow();

    // Wait briefly for child to flush cancel log file.
    const deadline = Date.now() + 1000;
    while (!existsSync(cancelLogPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(cancelLogPath)).toBe(true);
    expect(readFileSync(cancelLogPath, 'utf8')).toContain('sess-');

    // Also verify usageEstimated=true when child omits usage.
    const events: GatewayStreamEvent[] = [];
    const estRes = await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-cancel',
      modelId: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'estimate me please' }],
      onEvent: (ev) => events.push(ev),
    });
    expect(estRes.usage.usageEstimated).toBe(true);
    expect(estRes.usage.inputTokens).toBeGreaterThan(0);
    expect(estRes.usage.outputTokens).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);

    // 2. Unexpected child crash triggers exactly one graceful rebuild and succeeds.
    expect(existsSync(crashMarkerPath)).toBe(false);
    const beforeSend = vi.fn();
    const recovered = await executeAcpModelCall({
      beforeSend,
      processManager: manager,
      providerId: 'agy-crash',
      modelId: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'survive crash' }],
    });
    expect(existsSync(crashMarkerPath)).toBe(true);
    expect(recovered.text).toContain('echo=survive crash');
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(manager.getProcessInfo('agy-crash')!.spawnCount).toBe(2);
    writeFileSync(crashMarkerPath, 'kept', 'utf8');
  });

  it('maps (modelId, reasoningLevel) through variantMapping when configOptions has model without thought_level', async () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-model-only-'));
    const clock = createManualClock('2026-12-15T16:00:00.000Z');
    const redactor = createSecretRedactor();

    const spec: AcpProviderRuntimeSpec = {
      providerId: 'agy-model-only-opt',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-model-only-opt' }),
      parsedEnv: parseAcpEnv(
        'MOCK_ACP_NO_AUTH=1\nMOCK_ACP_CONFIG_MODEL_ONLY=1',
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) => (id === 'agy-model-only-opt' ? spec : null),
    });
    activeManagers.push(manager);

    const discovered = await discoverAcpModels({
      processManager: manager,
      providerId: 'agy-model-only-opt',
    });
    expect(discovered.configOptionsSupported).toBe(true);
    expect(discovered.modelOptionId).toBe('model');
    expect(discovered.thoughtLevelOptionId).toBeNull();
    expect(discovered.models).toEqual([
      {
        modelId: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        reasoningLevels: ['low', 'medium', 'high'],
        configOptionSupported: true,
        variantMapping: {
          low: 'low/claude-sonnet-4',
          medium: 'medium/claude-sonnet-4',
          high: 'high/claude-sonnet-4',
        },
      },
    ]);

    const reply = await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-model-only-opt',
      modelId: 'claude-sonnet-4',
      reasoningLevel: 'high',
      messages: [{ role: 'user', content: 'mapped variant please' }],
    });
    expect(reply.text).toContain('model=high/claude-sonnet-4');
  });

  it('always runs a fresh initialize -> session/new -> ping in runAcpConnectivityTest and reports ok=false when toolCallCount > 0', async () => {
    const temp = makeTempDir('qiandu-acp-ping-fidelity-');
    const dataDir = initializeDataDir(join(temp, 'data'));
    const initLogPath = join(temp, 'init.log');
    const clock = createManualClock('2026-12-15T17:00:00.000Z');
    const redactor = createSecretRedactor();

    const warmSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-warm-test',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-warm-test' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_INIT_LOG="${initLogPath}"`,
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const toolViolationSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-tool-violate',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-tool-violate' }),
      parsedEnv: parseAcpEnv('MOCK_ACP_NO_AUTH=1\nMOCK_ACP_EMIT_TOOL_CALL=1'),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) =>
        id === 'agy-warm-test'
          ? warmSpec
          : id === 'agy-tool-violate'
            ? toolViolationSpec
            : null,
    });
    activeManagers.push(manager);

    // Warm up the process first with a regular model call.
    await executeAcpModelCall({
      processManager: manager,
      providerId: 'agy-warm-test',
      modelId: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'warm up' }],
    });
    const warmPid = manager.getProcessInfo('agy-warm-test')!.pid!;
    const initLinesBefore = readFileSync(initLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(initLinesBefore).toHaveLength(1);

    // Connectivity test MUST execute a real fresh initialize -> session/new -> ping cycle (not skip initialize)!
    const testRes = await runAcpConnectivityTest({
      processManager: manager,
      providerId: 'agy-warm-test',
    });
    expect(testRes.ok).toBe(true);
    expect(testRes.toolCallCount).toBe(0);
    const afterPid = manager.getProcessInfo('agy-warm-test')!.pid!;
    expect(afterPid).not.toBe(warmPid);
    const initLinesAfter = readFileSync(initLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(initLinesAfter).toHaveLength(2);

    // Guardrail violation: if toolCallCount > 0, connectivity test MUST report ok: false!
    const violated = await runAcpConnectivityTest({
      processManager: manager,
      providerId: 'agy-tool-violate',
    });
    expect(violated.ok).toBe(false);
    expect(violated.toolCallCount).toBe(1);
    expect(violated.message).toMatch(/tool_call|guardrail/i);
  });
});
