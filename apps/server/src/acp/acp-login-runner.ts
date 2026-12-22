import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
  AcpLoginCompleteRequest,
  AcpLoginStartRequest,
} from '@qiandu/shared';
import { ModelServiceError } from '../models/errors.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  buildChildProcessEnv,
  registerSafeSecretCandidate,
} from './acp-env.ts';
import { getAcpDriverPreset } from './acp-presets.ts';
import {
  getDetachedSpawnOption,
  terminateProcessTree,
} from './acp-process-kill.ts';
import type { AcpProviderRuntimeSpec } from './acp-process-manager.ts';
import { acpValidationError, validateAcpArgs } from './acp-provider-store.ts';
import {
  ensureAuthHomeDir,
  prepareAcpWorkspace,
  tightenAuthHomePermissions,
  type ResolvedAuthHome,
} from './acp-workspace.ts';

interface LoginInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

export type LoginInvocationResolver = (
  spec: AcpProviderRuntimeSpec,
) => LoginInvocation | null;

interface AcpLoginSessionFinishedEvent {
  readonly providerId: string;
  readonly sessionId: string;
  readonly accountId: string | null;
  readonly outcome: 'auto_completed' | 'failed' | 'expired';
}

interface AcpLoginRunnerOptions {
  readonly dataDir: DataDirLayout;
  readonly redactor: SecretRedactor;
  readonly resolveLoginInvocation?: LoginInvocationResolver;
  readonly sessionTtlMs?: number;
  readonly killGraceMs?: number;
  readonly onSessionFinished?: (event: AcpLoginSessionFinishedEvent) => void;
}

interface ActiveLoginSession {
  readonly sessionId: string;
  readonly providerId: string;
  readonly accountId: string | null;
  readonly child: ChildProcessWithoutNullStreams;
  readonly authHome: ResolvedAuthHome;
  readonly exitPromise: Promise<{
    readonly code: number | null;
    readonly output: string;
  }>;
  alive: boolean;
  canceled: boolean;
  handledByComplete: boolean;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  output: string;
  authUrl: string | null;
}

type StartLoginRunnerResult =
  | {
      readonly kind: 'awaiting_completion';
      readonly sessionId: string;
      readonly authUrl: string;
    }
  | { readonly kind: 'already_authenticated'; readonly sessionId: string };

interface CompleteLoginRunnerResult {
  readonly ok: boolean;
  readonly message: string;
}

const DEFAULT_LOGIN_START_TIMEOUT_MS = 10_000;
const DEFAULT_LOGIN_COMPLETE_TIMEOUT_MS = 15_000;
const DEFAULT_LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const AUTH_URL_GLOBAL_REGEX = /https?:\/\/[^\s"'<>]+/gi;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '127.0.0.1' ||
    normalized.endsWith('.localhost') ||
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      normalized,
    )
  );
}

function extractAuthUrl(output: string): string | null {
  for (const match of output.matchAll(AUTH_URL_GLOBAL_REGEX)) {
    const candidate = match[0].replace(/[).,;]+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      continue;
    }
    if (isLoopbackHostname(parsed.hostname)) {
      continue;
    }
    return candidate;
  }
  return null;
}

function extractExpectedRedirectUri(authUrl: string | null): URL | null {
  if (!authUrl) {
    return null;
  }
  try {
    const parsedAuth = new URL(authUrl);
    const redirectParam = parsedAuth.searchParams.get('redirect_uri')?.trim();
    if (!redirectParam) {
      return null;
    }
    const parsedRedirect = new URL(redirectParam);
    if (
      parsedRedirect.protocol !== 'http:' &&
      parsedRedirect.protocol !== 'https:'
    ) {
      return null;
    }
    return parsedRedirect;
  } catch {
    return null;
  }
}

export function createAcpLoginRunner(options: AcpLoginRunnerOptions) {
  const { dataDir, redactor } = options;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_LOGIN_SESSION_TTL_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const activeSessions = new Map<string, ActiveLoginSession>();
  const terminatingPromises = new Set<Promise<void>>();

  function clearSessionTimer(session: ActiveLoginSession): void {
    if (session.ttlTimer !== null) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
  }

  function trackTermination(session: ActiveLoginSession): Promise<void> {
    clearSessionTimer(session);
    const p = terminateProcessTree({
      child: session.child,
      exitPromise: session.exitPromise,
      isAlive: () => session.alive,
      graceMs: killGraceMs,
    }).finally(() => {
      terminatingPromises.delete(p);
    });
    terminatingPromises.add(p);
    return p;
  }

  async function cancelMatching(
    predicate: (session: ActiveLoginSession) => boolean,
  ): Promise<void> {
    const matching: ActiveLoginSession[] = [];
    for (const [sid, session] of activeSessions.entries()) {
      if (predicate(session)) {
        session.canceled = true;
        clearSessionTimer(session);
        activeSessions.delete(sid);
        matching.push(session);
      }
    }
    await Promise.all(matching.map((session) => trackTermination(session)));
  }

  async function cancelForProvider(providerId: string): Promise<void> {
    await cancelMatching((session) => session.providerId === providerId);
  }

  async function cancelForAccount(
    providerId: string,
    accountId: string | null,
  ): Promise<void> {
    await cancelMatching(
      (session) =>
        session.providerId === providerId && session.accountId === accountId,
    );
  }

  async function start(
    spec: AcpProviderRuntimeSpec,
    req?: AcpLoginStartRequest,
    accountId?: string | null,
  ): Promise<StartLoginRunnerResult> {
    const scopedAccountId = accountId ?? null;
    if (accountId === undefined) {
      await cancelForProvider(spec.providerId);
    } else {
      await cancelForAccount(spec.providerId, scopedAccountId);
    }
    ensureAuthHomeDir(spec.authHome);
    const workspace = prepareAcpWorkspace({
      dataDir,
      providerId: spec.providerId,
      driver: spec.driver,
    });

    const preset = getAcpDriverPreset(spec.driver);
    const resolvedOverride = options.resolveLoginInvocation?.(spec) ?? null;
    const loginCommand =
      resolvedOverride?.command.trim() ||
      spec.command.trim() ||
      preset.loginCommand;
    const loginArgs =
      resolvedOverride !== null
        ? validateAcpArgs(resolvedOverride.args)
        : preset.loginArgs.length > 0
          ? [...preset.loginArgs]
          : ['login'];

    if (!loginCommand) {
      throw acpValidationError(
        'No login command configured for this ACP provider.',
      );
    }

    const childEnv = buildChildProcessEnv({
      parsedEnv: spec.parsedEnv,
      authHomeAbsPath: spec.authHome.absolutePath,
      driver: spec.driver,
      extraEnv: { NO_BROWSER: '1', BROWSER: '' },
    });

    const sessionId = `acp-login-${randomUUID()}`;
    const child = spawn(loginCommand, loginArgs, {
      cwd: workspace.absolutePath,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: getDetachedSpawnOption(),
      windowsHide: true,
    });

    let output = '';
    let settled = false;
    let onChunk: (() => void) | null = null;
    let sessionRef: ActiveLoginSession | null = null;

    const exitPromise = new Promise<{
      readonly code: number | null;
      readonly output: string;
    }>((resolveExit) => {
      let done = false;
      const finish = (code: number | null): void => {
        if (done) {
          return;
        }
        done = true;
        if (sessionRef !== null) {
          sessionRef.alive = false;
        }
        resolveExit({ code, output });
      };
      child.once('error', (err) => {
        output += `\n${redactor.redactError(err)}`;
        finish(1);
      });
      child.once('close', (code) => finish(code));
    });

    const session: ActiveLoginSession = {
      sessionId,
      providerId: spec.providerId,
      accountId: scopedAccountId,
      child,
      authHome: spec.authHome,
      exitPromise,
      alive: true,
      canceled: false,
      handledByComplete: false,
      ttlTimer: null,
      output: '',
      authUrl: null,
    };
    sessionRef = session;

    const append = (chunk: string): void => {
      output += chunk;
      if (output.length > 32 * 1024) {
        output = output.slice(output.length - 32 * 1024);
      }
      session.output = output;
      if (!session.authUrl) {
        session.authUrl = extractAuthUrl(output);
      }
      onChunk?.();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', append);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', append);
    child.stdin.on('error', () => undefined);

    const timeoutMs = Math.min(
      60_000,
      Math.max(500, req?.timeoutMs ?? DEFAULT_LOGIN_START_TIMEOUT_MS),
    );

    const outcome = await new Promise<
      | { readonly kind: 'url'; readonly authUrl: string }
      | { readonly kind: 'exited'; readonly code: number | null }
      | { readonly kind: 'timeout' }
    >((resolveWait) => {
      const finishWait = (
        res:
          | { readonly kind: 'url'; readonly authUrl: string }
          | { readonly kind: 'exited'; readonly code: number | null }
          | { readonly kind: 'timeout' },
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        onChunk = null;
        resolveWait(res);
      };

      onChunk = () => {
        if (session.authUrl) {
          finishWait({ kind: 'url', authUrl: session.authUrl });
        }
      };

      void exitPromise.then(({ code }) => {
        if (session.authUrl) {
          finishWait({ kind: 'url', authUrl: session.authUrl });
        } else {
          finishWait({ kind: 'exited', code });
        }
      });

      const timer = setTimeout(
        () => finishWait({ kind: 'timeout' }),
        timeoutMs,
      );
      timer.unref();
    });

    if (outcome.kind === 'url') {
      activeSessions.set(sessionId, session);

      // TTL cleanup for abandoned login sessions.
      if (sessionTtlMs > 0) {
        session.ttlTimer = setTimeout(() => {
          if (
            activeSessions.get(sessionId) !== session ||
            session.handledByComplete ||
            session.canceled
          ) {
            return;
          }
          session.canceled = true;
          clearSessionTimer(session);
          activeSessions.delete(sessionId);
          void trackTermination(session);
          options.onSessionFinished?.({
            providerId: session.providerId,
            sessionId: session.sessionId,
            accountId: session.accountId,
            outcome: 'expired',
          });
        }, sessionTtlMs);
        session.ttlTimer.unref();
      }

      // Same-machine auto-callback listener: if local browser completes loopback callback
      // and the CLI exits 0 without pasting anything, tighten permissions and notify service.
      void exitPromise.then(({ code }) => {
        clearSessionTimer(session);
        if (activeSessions.get(sessionId) === session) {
          activeSessions.delete(sessionId);
        }
        if (session.canceled || session.handledByComplete) {
          return;
        }
        if (code === 0) {
          tightenAuthHomePermissions(session.authHome);
          options.onSessionFinished?.({
            providerId: session.providerId,
            sessionId: session.sessionId,
            accountId: session.accountId,
            outcome: 'auto_completed',
          });
        } else {
          options.onSessionFinished?.({
            providerId: session.providerId,
            sessionId: session.sessionId,
            accountId: session.accountId,
            outcome: 'failed',
          });
        }
      });

      return {
        kind: 'awaiting_completion',
        sessionId,
        authUrl: outcome.authUrl,
      };
    }

    if (outcome.kind === 'exited' && outcome.code === 0) {
      tightenAuthHomePermissions(spec.authHome);
      return { kind: 'already_authenticated', sessionId };
    }

    session.canceled = true;
    await trackTermination(session);
    throw new ModelServiceError({
      statusCode: 502,
      code: 'UPSTREAM_ERROR',
      category: 'auth',
      message:
        outcome.kind === 'timeout'
          ? 'Timed out waiting for ACP login authorization URL.'
          : `ACP login failed: ${redactor.redact(output.trim()).slice(-300) || 'non-zero exit'}`,
      retryable: true,
    });
  }

  async function complete(
    providerId: string,
    req: AcpLoginCompleteRequest,
    accountId?: string | null,
  ): Promise<CompleteLoginRunnerResult> {
    const filterAccount = accountId !== undefined;
    const expectedAccountId = accountId ?? null;
    let session: ActiveLoginSession | undefined;
    if (req.sessionId) {
      const found = activeSessions.get(req.sessionId);
      if (
        found &&
        found.providerId === providerId &&
        (!filterAccount || found.accountId === expectedAccountId)
      ) {
        session = found;
      }
    } else {
      for (const candidate of activeSessions.values()) {
        if (
          candidate.providerId === providerId &&
          (!filterAccount || candidate.accountId === expectedAccountId)
        ) {
          session = candidate;
        }
      }
    }

    if (!session) {
      throw acpValidationError(
        'No active ACP login session found. Call POST /login/start first.',
      );
    }

    const callbackUrl = req.callbackUrl?.trim();
    const rawCode = req.code?.trim();
    if (!callbackUrl && !rawCode) {
      throw acpValidationError(
        'Provide either "callbackUrl" or "code" to complete ACP login.',
      );
    }

    let parsedUrl: URL | null = null;
    let extractedCode: string | undefined;
    let allowLoopbackReplay = false;

    if (callbackUrl) {
      try {
        parsedUrl = new URL(callbackUrl);
      } catch {
        throw acpValidationError('Field "callbackUrl" must be a valid URL.');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw acpValidationError(
          'Field "callbackUrl" must use http:// or https://.',
        );
      }

      const isTargetLoopback = isLoopbackHostname(parsedUrl.hostname);
      const expectedRedirect = extractExpectedRedirectUri(session.authUrl);

      if (expectedRedirect !== null) {
        if (isLoopbackHostname(expectedRedirect.hostname)) {
          if (
            !isTargetLoopback ||
            parsedUrl.origin !== expectedRedirect.origin ||
            parsedUrl.pathname !== expectedRedirect.pathname
          ) {
            throw acpValidationError(
              'Field "callbackUrl" must match the loopback origin and pathname of the login redirect_uri.',
            );
          }
          allowLoopbackReplay = true;
        } else if (isTargetLoopback) {
          throw acpValidationError(
            'Field "callbackUrl" targets loopback, which does not match the login redirect_uri.',
          );
        }
      } else if (isTargetLoopback) {
        allowLoopbackReplay = true;
      }

      extractedCode = parsedUrl.searchParams.get('code')?.trim();
      if (extractedCode) {
        registerSafeSecretCandidate(extractedCode, redactor);
      }
    }

    if (rawCode) {
      registerSafeSecretCandidate(rawCode, redactor);
    }

    session.handledByComplete = true;
    clearSessionTimer(session);

    let delivered = false;
    if (parsedUrl !== null) {
      if (allowLoopbackReplay) {
        let replayRes: Response | null = null;
        try {
          replayRes = await fetch(parsedUrl.toString(), {
            method: 'GET',
            headers: { connection: 'close' },
            redirect: 'manual',
            signal: AbortSignal.timeout(5_000),
          });
          if (replayRes.status >= 200 && replayRes.status < 400) {
            delivered = true;
          }
        } catch {
          // Fallback to writing extracted code to stdin if loopback listener isn't active.
        } finally {
          if (replayRes?.body) {
            await replayRes.body.cancel().catch(() => undefined);
          }
        }
      }

      if (!delivered && extractedCode && !session.child.stdin.destroyed) {
        session.child.stdin.write(`${extractedCode}\n`);
        delivered = true;
      }
    } else if (rawCode && !session.child.stdin.destroyed) {
      session.child.stdin.write(`${rawCode}\n`);
      delivered = true;
    }

    if (!delivered) {
      session.handledByComplete = false;
      throw acpValidationError(
        'Unable to deliver OAuth callback or authorization code to login process.',
      );
    }

    const timeoutMs = Math.min(
      60_000,
      Math.max(1_000, req.timeoutMs ?? DEFAULT_LOGIN_COMPLETE_TIMEOUT_MS),
    );

    let timedOut = false;
    let completeTimer: ReturnType<typeof setTimeout> | null = null;
    const exitResult = await Promise.race([
      session.exitPromise,
      new Promise<{ readonly code: number | null; readonly output: string }>(
        (resolveTimeout) => {
          completeTimer = setTimeout(() => {
            timedOut = true;
            resolveTimeout({ code: null, output: session.output });
          }, timeoutMs);
          completeTimer.unref();
        },
      ),
    ]);
    if (completeTimer !== null) {
      clearTimeout(completeTimer);
    }

    activeSessions.delete(session.sessionId);
    if (timedOut || exitResult.code !== 0) {
      await trackTermination(session);
      return {
        ok: false,
        message: timedOut
          ? 'Timed out waiting for ACP token exchange to finish.'
          : `ACP login completion failed: ${redactor.redact(exitResult.output.trim()).slice(-240) || 'non-zero exit'}`,
      };
    }

    tightenAuthHomePermissions(session.authHome);
    return { ok: true, message: 'Token exchange completed.' };
  }

  async function shutdown(): Promise<void> {
    const sessions = Array.from(activeSessions.values());
    activeSessions.clear();
    for (const session of sessions) {
      session.canceled = true;
      clearSessionTimer(session);
      void trackTermination(session);
    }
    await Promise.all(Array.from(terminatingPromises));
  }

  return {
    start,
    complete,
    cancelForProvider,
    cancelForAccount,
    shutdown,
  };
}
