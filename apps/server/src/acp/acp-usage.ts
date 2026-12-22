import { spawn } from 'node:child_process';
import {
  ACP_USAGE_WINDOWS,
  type AcpUsageBucket,
  type AcpUsageGroup,
  type AcpUsageStatus,
  type AcpUsageWindow,
} from '@qiandu/shared';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { buildChildProcessEnv } from './acp-env.ts';
import {
  getDetachedSpawnOption,
  terminateProcessTree,
} from './acp-process-kill.ts';
import type { AcpProviderRuntimeSpec } from './acp-process-manager.ts';
import { validateAcpArgs } from './acp-provider-store.ts';
import { ensureAuthHomeDir, prepareAcpWorkspace } from './acp-workspace.ts';

interface AcpUsageInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

export type UsageInvocationResolver = (
  spec: AcpProviderRuntimeSpec,
) => AcpUsageInvocation | null;

interface AcpUsageQueryResult {
  readonly status: AcpUsageStatus;
  readonly message: string;
  readonly groups: readonly AcpUsageGroup[];
}

interface RunAcpUsageOptions {
  readonly spec: AcpProviderRuntimeSpec;
  readonly dataDir: DataDirLayout;
  readonly redactor: SecretRedactor;
  readonly timeoutMs: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
  readonly resolveUsageInvocation?: UsageInvocationResolver;
}

const MAX_OUTPUT_LENGTH = 256 * 1024;
const NOT_LOGGED_IN_MESSAGE =
  '当前 ACP 接入点尚未登录或登录已过期，请先完成 OAuth 登录。';
const NOT_LOGGED_IN_REGEX =
  /AUTH_REQUIRED|not logged in|not authenticated|please log in|未登录|登录已过期/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUsageWindow(value: unknown): value is AcpUsageWindow {
  return (
    typeof value === 'string' &&
    (ACP_USAGE_WINDOWS as readonly string[]).includes(value)
  );
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
        const date = new Date(ms);
        return Number.isNaN(date.getTime()) ? null : date.toISOString();
      }
    }
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function parseBucket(raw: unknown): AcpUsageBucket | null {
  if (!isRecord(raw) || !isUsageWindow(raw.window)) {
    return null;
  }
  const fractionRaw = raw.remaining_fraction;
  if (typeof fractionRaw !== 'number' || !Number.isFinite(fractionRaw)) {
    return null;
  }
  const descriptionRaw = raw.description;
  return {
    window: raw.window,
    remainingFraction: Math.min(1, Math.max(0, fractionRaw)),
    resetTime: normalizeTimestamp(raw.reset_time),
    description:
      typeof descriptionRaw === 'string' && descriptionRaw.trim().length > 0
        ? descriptionRaw.trim()
        : null,
  };
}

function parseGroup(raw: unknown, index: number): AcpUsageGroup | null {
  if (!isRecord(raw) || !Array.isArray(raw.buckets)) {
    return null;
  }
  const buckets: AcpUsageBucket[] = [];
  for (const bucketRaw of raw.buckets) {
    const bucket = parseBucket(bucketRaw);
    if (bucket !== null) {
      buckets.push(bucket);
    }
  }
  if (buckets.length === 0) {
    return null;
  }
  const nameRaw = raw.name;
  const descriptionRaw = raw.description;
  return {
    name:
      typeof nameRaw === 'string' && nameRaw.trim().length > 0
        ? nameRaw.trim()
        : `模型分组 ${index + 1}`,
    description:
      typeof descriptionRaw === 'string' && descriptionRaw.trim().length > 0
        ? descriptionRaw.trim()
        : null,
    buckets,
  };
}

export function parseAcpUsageOutput(
  rawOutput: string,
): readonly AcpUsageGroup[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    throw new Error('ACP usage output is not valid JSON.');
  }
  if (!isRecord(parsed) || !isRecord(parsed.command)) {
    throw new Error('ACP usage output is missing command data.');
  }
  const command = parsed.command;
  if (!isRecord(command.data) || !Array.isArray(command.data.groups)) {
    throw new Error('ACP usage output is missing command.data.groups.');
  }
  const groups: AcpUsageGroup[] = [];
  for (let index = 0; index < command.data.groups.length; index += 1) {
    const group = parseGroup(command.data.groups[index], index);
    if (group !== null) {
      groups.push(group);
    }
  }
  if (groups.length === 0) {
    throw new Error('ACP usage output contains no usable groups.');
  }
  return groups;
}

function abortReason(signal?: AbortSignal): unknown {
  return (
    signal?.reason ?? new DOMException('ACP usage query aborted.', 'AbortError')
  );
}

export async function runAcpUsageQuery(
  options: RunAcpUsageOptions,
): Promise<AcpUsageQueryResult> {
  const { spec, dataDir, redactor } = options;
  if (options.signal?.aborted) {
    throw abortReason(options.signal);
  }

  const override = options.resolveUsageInvocation?.(spec) ?? null;
  const command =
    (override !== null ? override.command.trim() : '') || spec.command.trim();
  const args: readonly string[] =
    override !== null
      ? validateAcpArgs([...override.args])
      : ['usage', '--json'];
  if (command.length === 0) {
    return {
      status: 'upstream_error',
      message: 'ACP 接入点未配置可执行命令。',
      groups: [],
    };
  }

  ensureAuthHomeDir(spec.authHome);
  const workspace = prepareAcpWorkspace({
    dataDir,
    providerId: spec.providerId,
    driver: spec.driver,
  });
  const childEnv = buildChildProcessEnv({
    parsedEnv: spec.parsedEnv,
    authHomeAbsPath: spec.authHome.absolutePath,
    driver: spec.driver,
  });

  const child = spawn(command, args, {
    cwd: workspace.absolutePath,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: getDetachedSpawnOption(),
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let alive = true;
  const exitPromise = new Promise<{ readonly code: number | null }>(
    (resolveExit) => {
      let settled = false;
      const finish = (code: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        alive = false;
        resolveExit({ code });
      };
      child.once('error', (error) => {
        stderr += `\n${redactor.redactError(error)}`;
        finish(null);
      });
      child.once('close', (code) => finish(code));
    },
  );

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    if (stdout.length < MAX_OUTPUT_LENGTH) {
      stdout += chunk.slice(0, MAX_OUTPUT_LENGTH - stdout.length);
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < MAX_OUTPUT_LENGTH) {
      stderr += chunk.slice(0, MAX_OUTPUT_LENGTH - stderr.length);
    }
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const interruption = new Promise<'timeout' | 'abort'>((resolveWait) => {
    if (options.signal?.aborted) {
      resolveWait('abort');
      return;
    }
    if (options.timeoutMs > 0) {
      timer = setTimeout(() => resolveWait('timeout'), options.timeoutMs);
      timer.unref();
    }
    if (options.signal) {
      onAbort = () => resolveWait('abort');
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  let outcome:
    | { readonly kind: 'exit'; readonly code: number | null }
    | { readonly kind: 'timeout' }
    | { readonly kind: 'abort' };
  try {
    outcome = await Promise.race([
      exitPromise.then((exit) => ({ kind: 'exit' as const, ...exit })),
      interruption.then((kind) => ({ kind })),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (options.signal && onAbort) {
      options.signal.removeEventListener('abort', onAbort);
    }
  }

  if (outcome.kind !== 'exit') {
    await terminateProcessTree({
      child,
      exitPromise,
      isAlive: () => alive,
      graceMs: options.killGraceMs,
    });
    if (outcome.kind === 'abort') {
      throw abortReason(options.signal);
    }
    return {
      status: 'timeout',
      message: `额度查询超时（${options.timeoutMs}ms），请稍后点击「刷新额度」重试。`,
      groups: [],
    };
  }

  if (outcome.code === 0) {
    try {
      const groups = parseAcpUsageOutput(stdout);
      return { status: 'ok', message: '已获取账号额度。', groups };
    } catch {
      if (NOT_LOGGED_IN_REGEX.test(`${stdout}\n${stderr}`)) {
        return {
          status: 'not_logged_in',
          message: NOT_LOGGED_IN_MESSAGE,
          groups: [],
        };
      }
      return {
        status: 'invalid_response',
        message: '额度查询返回的数据格式无法解析。',
        groups: [],
      };
    }
  }

  if (NOT_LOGGED_IN_REGEX.test(`${stderr}\n${stdout}`)) {
    return {
      status: 'not_logged_in',
      message: NOT_LOGGED_IN_MESSAGE,
      groups: [],
    };
  }
  const detail = redactor.redact(stderr.trim() || stdout.trim()).slice(0, 200);
  return {
    status: 'upstream_error',
    message: detail
      ? `额度查询失败：${detail}`
      : `额度查询失败（命令退出码 ${outcome.code ?? '未知'}）。`,
    groups: [],
  };
}
