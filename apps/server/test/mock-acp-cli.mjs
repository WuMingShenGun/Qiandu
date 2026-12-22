#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { clearInterval, setInterval, setTimeout } from 'node:timers';
import { URL } from 'node:url';

const args = process.argv.slice(2);
const homeDir = process.env.HOME || process.cwd();
const credPath = join(homeDir, 'credentials.json');

function isProviderRootHome() {
  const segments = (process.env.AGY_HOME || homeDir)
    .split(/[\\/]/)
    .filter(Boolean);
  const cwdSegments = process.cwd().split(/[\\/]/).filter(Boolean);
  const providerId = cwdSegments[cwdSegments.length - 1] || '';
  if (!providerId || segments.length < 3) {
    return false;
  }
  return (
    segments[segments.length - 3] === 'secrets' &&
    segments[segments.length - 2] === 'acp' &&
    segments[segments.length - 1] === providerId
  );
}

function isIsolatedHome() {
  // Provider-root legacy accounts keep baseline fixtures; isolated account dirs,
  // legacy sibling roots and external mounted homes get deterministic per-home variants.
  return !isProviderRootHome();
}

function homePathTag() {
  return createHash('sha256')
    .update(process.env.AGY_HOME || homeDir)
    .digest('hex')
    .slice(0, 6);
}

function homeScopedAccountLabel(baseLabel) {
  if (!isIsolatedHome()) {
    return baseLabel;
  }
  const atIndex = baseLabel.indexOf('@');
  if (atIndex <= 0) {
    return `${baseLabel}+${homePathTag()}`;
  }
  return `${baseLabel.slice(0, atIndex)}+${homePathTag()}${baseLabel.slice(atIndex)}`;
}

if (process.env.MOCK_ACP_SPAWN_GRANDCHILD_PID_FILE) {
  const grandchild = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 15000);'],
    { stdio: 'ignore' },
  );
  if (grandchild.pid) {
    writeFileSync(
      process.env.MOCK_ACP_SPAWN_GRANDCHILD_PID_FILE,
      String(grandchild.pid),
      'utf8',
    );
  }
}

function readCredentials() {
  if (!existsSync(credPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(credPath, 'utf8'));
    return parsed && parsed.valid === true ? parsed : null;
  } catch {
    return null;
  }
}

function writeCredentials(payload) {
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(credPath, JSON.stringify(payload, null, 2), 'utf8');
}

function runLoginMode() {
  if (process.env.MOCK_ACP_LOGIN_ARGS_LOG) {
    writeFileSync(
      process.env.MOCK_ACP_LOGIN_ARGS_LOG,
      JSON.stringify({ args }),
      'utf8',
    );
  }

  const modeArg = args.find((a) => a.startsWith('--mode='));
  const mode = modeArg
    ? modeArg.slice('--mode='.length)
    : process.env.MOCK_ACP_LOGIN_MODE || 'callback';

  const existing = readCredentials();
  if (mode === 'already' || existing) {
    process.stdout.write(
      `Already signed in as ${existing?.accountLabel ?? 'reader@example.test'}\n`,
    );
    process.exit(0);
    return;
  }

  if (mode === 'fail') {
    process.stderr.write('Login failed: simulated auth service rejection.\n');
    process.exit(1);
    return;
  }

  if (mode === 'stdin') {
    process.stdout.write(
      'Open https://accounts.example.test/oauth/device?state=stdin-state and paste code:\n',
    );
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.once('line', (line) => {
      const code = line.trim();
      rl.close();
      if (!code || code === 'INVALID') {
        process.stderr.write('Invalid authorization code.\n');
        process.exit(1);
        return;
      }
      writeCredentials({
        valid: true,
        accountLabel: homeScopedAccountLabel('stdin-user@example.test'),
        token: `tok-stdin-${code}`,
        code,
      });
      process.stdout.write('Login succeeded via stdin code.\n');
      process.exit(0);
    });
    return;
  }

  // Default: loopback callback server + optional stdin fallback.
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (url.pathname === '/oauth/callback' && code && state === 'state-123') {
      writeCredentials({
        valid: true,
        accountLabel: homeScopedAccountLabel('oauth-user@example.test'),
        token: `tok-oauth-${code}`,
        code,
      });
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close',
      });
      res.end('Login complete.', () => {
        server.closeAllConnections?.();
        server.close(() => {
          process.stdout.write('Login succeeded via callback.\n');
          process.exit(0);
        });
      });
      return;
    }
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Invalid callback parameters.');
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (process.env.MOCK_ACP_PRINT_LOOPBACK_NOTICE === '1') {
      process.stdout.write(
        `Local listener ready on http://127.0.0.1:${port}/oauth/callback, http://localhost:${port}/status, and http://[::1]:${port}/health\n`,
      );
    }
    const redirectUri = encodeURIComponent(
      `http://127.0.0.1:${port}/oauth/callback`,
    );
    process.stdout.write(
      `Visit https://accounts.example.test/oauth/authorize?redirect_uri=${redirectUri}&state=state-123 to complete login.\n`,
    );
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.once('line', (line) => {
    const code = line.trim();
    if (!code) {
      return;
    }
    writeCredentials({
      valid: true,
      accountLabel: homeScopedAccountLabel('oauth-stdin-fallback@example.test'),
      token: `tok-fallback-${code}`,
      code,
    });
    server.close(() => {
      process.stdout.write('Login succeeded via stdin fallback.\n');
      process.exit(0);
    });
  });
}

function runUsageMode() {
  const mode = process.env.MOCK_ACP_USAGE_MODE || 'normal';
  if (process.env.MOCK_ACP_USAGE_LOG) {
    appendFileSync(
      process.env.MOCK_ACP_USAGE_LOG,
      `${JSON.stringify({
        args,
        cwd: process.cwd(),
        home: process.env.HOME || null,
        pid: process.pid,
        hasProxy: Boolean(process.env.HTTP_PROXY || process.env.HTTPS_PROXY),
        hasQianduMasterKey: Boolean(process.env.QIANDU_MASTER_KEY),
      })}\n`,
      'utf8',
    );
  }

  if (mode === 'timeout') {
    setTimeout(() => process.exit(0), 60_000);
    return;
  }

  const creds = readCredentials();
  const hasAuth = Boolean(creds) || process.env.MOCK_ACP_NO_AUTH === '1';
  if (mode === 'not-logged-in' || !hasAuth) {
    process.stderr.write('AUTH_REQUIRED: not logged in\n');
    process.exit(1);
    return;
  }

  if (mode === 'malformed') {
    process.stdout.write('{ "command": { "data": { "groups": [ malformed\n');
    process.exit(0);
    return;
  }

  if (mode === 'fail') {
    const secret = process.env.ACP_API_SECRET || 'no-secret';
    process.stderr.write(`usage upstream failure token=${secret}\n`);
    process.exit(2);
    return;
  }

  const full = mode === 'full';
  const useHomeVariants =
    isIsolatedHome() || process.env.MOCK_ACP_USAGE_HOME_VARIANTS === '1';
  let variants = null;
  if (useHomeVariants && !full) {
    const digest = createHash('sha256')
      .update(process.env.AGY_HOME || homeDir)
      .digest();
    const percent = (offset, min, span) =>
      Math.round(min + (digest[offset] % span)) / 100;
    variants = {
      gemini5h: percent(0, 20, 60),
      geminiWeekly: percent(1, 10, 80),
      claude5h: percent(2, 25, 55),
      claudeWeekly: percent(3, 10, 80),
    };
  }
  const group = (name, description, buckets) => ({
    name,
    description,
    buckets,
  });
  const payload = {
    command: {
      name: 'usage',
      data: {
        groups: full
          ? [
              group('Gemini Models', 'Gemini 系列模型配额', [
                {
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: null,
                  description: '5 小时滚动窗口',
                },
                {
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: null,
                  description: '每周配额',
                },
              ]),
              group('Claude and GPT models', 'Claude 与 GPT 模型配额', [
                {
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: null,
                  description: '5 小时滚动窗口',
                },
                {
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: null,
                  description: '每周配额',
                },
              ]),
            ]
          : [
              group('Gemini Models', 'Gemini 系列模型配额', [
                {
                  window: '5h',
                  remaining_fraction: variants ? variants.gemini5h : 0.82,
                  reset_time: '2026-12-19T15:00:00.000Z',
                  description: '5 小时滚动窗口',
                },
                {
                  window: 'weekly',
                  remaining_fraction: variants ? variants.geminiWeekly : 0.45,
                  reset_time: '2026-12-25T00:00:00.000Z',
                  description: '每周配额',
                },
              ]),
              group('Claude and GPT models', 'Claude 与 GPT 模型配额', [
                {
                  window: '5h',
                  remaining_fraction: variants ? variants.claude5h : 0.6,
                  reset_time: '2026-12-19T16:30:00.000Z',
                  description: '5 小时滚动窗口',
                },
                {
                  window: 'weekly',
                  remaining_fraction: variants ? variants.claudeWeekly : 1,
                  reset_time: null,
                  description: '每周配额',
                },
              ]),
            ],
      },
    },
  };
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stdout.write('Gemini Models: 5h 82% / weekly 45%\n');
  }
  process.exit(0);
}

function runAcpMode() {
  let sessionSeq = 0;
  const sessions = new Map();
  const pendingReverse = new Map();

  function send(obj) {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  function sendReverseRequest(id, method, params) {
    return new Promise((resolve) => {
      pendingReverse.set(id, { expectedType: typeof id, resolve });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  function isAuthenticated() {
    if (process.env.MOCK_ACP_NO_AUTH === '1') {
      return {
        ok: true,
        accountLabel: homeScopedAccountLabel('no-auth@example.test'),
      };
    }
    const creds = readCredentials();
    if (!creds) {
      return { ok: false, accountLabel: null };
    }
    return {
      ok: true,
      accountLabel:
        creds.accountLabel || homeScopedAccountLabel('user@example.test'),
    };
  }

  function buildConfigOptions(session) {
    if (process.env.MOCK_ACP_CONFIG_MODEL_ONLY === '1') {
      return [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: session.model,
          options: [
            { value: 'low/claude-sonnet-4', name: 'Claude Sonnet 4 (low)' },
            {
              value: 'medium/claude-sonnet-4',
              name: 'Claude Sonnet 4 (medium)',
            },
            { value: 'high/claude-sonnet-4', name: 'Claude Sonnet 4 (high)' },
          ],
        },
      ];
    }
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: session.model,
        options: [
          { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
          { value: 'gemini-helium', name: 'Gemini Helium' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          {
            value: 'agy-unknown-experimental-model',
            name: 'AGY Unknown Experimental Model',
          },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: session.thoughtLevel,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ];
  }

  async function handlePrompt(id, params) {
    const auth = isAuthenticated();
    if (!auth.ok) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'AUTH_REQUIRED: not logged in' },
      });
      return;
    }

    const promptFailureMode = process.env.MOCK_ACP_PROMPT_ERROR;
    if (promptFailureMode) {
      if (promptFailureMode === 'quota') {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32002,
            message: 'quota exhausted: 额度已耗尽 quota limit reached',
          },
        });
      } else if (promptFailureMode === 'rate_limit') {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: 429,
            message: 'HTTP 429 Too Many Requests: rate limit exceeded',
          },
        });
      } else if (promptFailureMode === 'expired') {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: 'AUTH_REQUIRED: credentials expired',
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32003,
            message: `simulated prompt error: ${promptFailureMode}`,
          },
        });
      }
      return;
    }

    const crashOnceFile = process.env.MOCK_ACP_CRASH_ONCE_FILE;
    if (crashOnceFile && !existsSync(crashOnceFile)) {
      writeFileSync(crashOnceFile, `crashed-pid-${process.pid}`, 'utf8');
      process.exit(137);
      return;
    }

    const sessionId = params?.sessionId;
    const session = sessions.get(sessionId);
    if (!session) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown sessionId: ${sessionId}` },
      });
      return;
    }

    session.canceled = false;
    const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const promptText = promptBlocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');

    let guardrailAudit = null;
    const reverseSuffix = process.env.MOCK_ACP_NOTE_LOG ? `-${sessionId}` : '';
    if (
      process.env.MOCK_ACP_TRIGGER_GUARDRAILS === '1' ||
      promptText.includes('TRIGGER_GUARDRAILS')
    ) {
      const permResp = await sendReverseRequest(
        `perm-str-1${reverseSuffix}`,
        'session/request_permission',
        {
          sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Read host file' },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      );
      const fsResp = await sendReverseRequest(
        `fs-str-2${reverseSuffix}`,
        'fs/read_text_file',
        {
          sessionId,
          path: '/etc/hosts',
        },
      );
      const termResp = await sendReverseRequest(
        `term-str-3${reverseSuffix}`,
        'terminal/create',
        {
          sessionId,
          command: 'whoami',
        },
      );
      guardrailAudit = {
        perm: {
          id: permResp.id,
          idType: typeof permResp.id,
          result: permResp.result ?? null,
          error: permResp.error ?? null,
        },
        fs: {
          id: fsResp.id,
          idType: typeof fsResp.id,
          errorCode: fsResp.error?.code ?? null,
        },
        terminal: {
          id: termResp.id,
          idType: typeof termResp.id,
          errorCode: termResp.error?.code ?? null,
        },
      };
    }

    const holdMatch = promptText.match(/HOLD_MS:(\d+)/);
    const holdMs = holdMatch
      ? Number(holdMatch[1])
      : process.env.MOCK_ACP_HOLD_MS
        ? Number(process.env.MOCK_ACP_HOLD_MS)
        : 0;

    if (holdMs > 0) {
      // Emit an immediate progress thought chunk so callers/tests can deterministically observe in-flight prompt start.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'holding...' },
          },
        },
      });
      await new Promise((resolve) => {
        const started = Date.now();
        const timer = setInterval(() => {
          if (session.canceled || Date.now() - started >= holdMs) {
            clearInterval(timer);
            resolve();
          }
        }, 10);
      });
      if (session.canceled) {
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'cancelled' },
        });
        return;
      }
    }

    const noteTask = promptText.includes('批注分类')
      ? 'classify'
      : promptText.includes('你为读者的')
        ? 'research'
        : null;
    if (
      process.env.MOCK_ACP_EMIT_TOOL_CALL === '1' ||
      promptText.includes('CHAT_TOOL_CALL') ||
      (noteTask &&
        process.env.MOCK_ACP_NOTE_TOOL_TASK === noteTask &&
        !promptText.includes('ConcurrentSafe'))
    ) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-violate-1',
            title: 'Unexpected tool call',
          },
        },
      });
    }

    if (promptText.trim().toLowerCase() === 'ping') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: guardrailAudit
                ? `pong ${JSON.stringify(guardrailAudit)}`
                : 'pong',
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 4,
            outputTokens: 2,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
          },
        },
      });
      return;
    }

    // Stream a thought chunk then two text chunks.
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: {
            type: 'text',
            text: `thinking(${session.thoughtLevel})`,
          },
        },
      },
    });

    const echoEnvKey = process.env.MOCK_ACP_ECHO_ENV;
    const parts = [
      `reply:pid=${process.pid}`,
      `model=${session.model}`,
      `thought=${session.thoughtLevel}`,
      `cwd=${process.cwd()}`,
    ];
    if (echoEnvKey) {
      const present = Object.prototype.hasOwnProperty.call(
        process.env,
        echoEnvKey,
      );
      const val = present ? String(process.env[echoEnvKey]) : '<UNSET>';
      const digest = present
        ? createHash('sha256').update(val).digest('hex').slice(0, 12)
        : 'UNSET';
      parts.push(`env:${echoEnvKey}=${val}`);
      parts.push(`envSha:${echoEnvKey}=${digest}`);
    }
    if (process.env.MOCK_ACP_ECHO_DELETED_ENV) {
      const delKey = process.env.MOCK_ACP_ECHO_DELETED_ENV;
      const present = Object.prototype.hasOwnProperty.call(process.env, delKey);
      parts.push(
        `deleted:${delKey}=${present ? process.env[delKey] : '<UNSET>'}`,
      );
    }
    if (guardrailAudit) {
      parts.push(`guardrails=${JSON.stringify(guardrailAudit)}`);
    }
    parts.push(`echo=${promptText.slice(0, 80)}`);

    let fullText = parts.join(' | ');
    if (promptText.includes('Task reflective-infer-sub-genre'))
      fullText = JSON.stringify({ subGenre: 'memoir' });
    if (promptText.includes('Task reflective-entry-card'))
      fullText = JSON.stringify({ facts: ['第一条背景。', '第二条背景。'] });
    if (
      process.env.MOCK_ACP_LEARN_LOG &&
      (promptText.includes('Learn checkpoint grade') ||
        promptText.includes('Post free recall grade'))
    ) {
      appendFileSync(process.env.MOCK_ACP_LEARN_LOG, `${sessionId}\n`);
      fullText = JSON.stringify({
        overallFeedback: 'Understood',
        pointJudgments: [
          {
            objectId: 'four',
            verdict: 'hit',
            feedback: 'Clear',
            verbatimCopyDetected: false,
            evidenceAnchors: [],
          },
        ],
      });
    }
    if (process.env.MOCK_ACP_PREP_LOG && promptText.includes('Task prep-')) {
      const { prepAnswer } = await import('./prep-model.ts');
      appendFileSync(process.env.MOCK_ACP_PREP_LOG, `${sessionId}\n`);
      fullText = JSON.stringify(prepAnswer(promptText));
    }
    if (process.env.MOCK_ACP_P1_LOG && promptText.includes('INPUT JSON')) {
      const { cognitiveModel } = await import('./p1-model.ts');
      const model = cognitiveModel();
      fullText = JSON.stringify(model.answer(promptText));
      appendFileSync(
        process.env.MOCK_ACP_P1_LOG,
        `${JSON.stringify(model.hits)}\n`,
      );
    }
    if (
      process.env.MOCK_ACP_NOTE_LOG &&
      (promptText.includes('批注分类') || promptText.includes('你为读者的'))
    ) {
      const task = promptText.includes('批注分类') ? 'classify' : 'research';
      appendFileSync(process.env.MOCK_ACP_NOTE_LOG, `${task}\n`);
      fullText = JSON.stringify(
        task === 'classify'
          ? { substantial: true, category: 'question' }
          : {
              comparison: '另一段呈现了不同的适用观点。',
              conditions: '这一观点仅在特定前提下成立。',
              summary:
                '另一段呈现了不同的适用观点。这一观点仅在特定前提下成立。',
              citations: [{ physicalPage: 1, quote: 'original chapter' }],
            },
      );
    }
    const mid = Math.ceil(fullText.length / 2);
    for (const chunk of [fullText.slice(0, mid), fullText.slice(mid)]) {
      if (chunk.length > 0) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: chunk },
            },
          },
        });
      }
    }

    const resultPayload = { stopReason: 'end_turn' };
    if (process.env.MOCK_ACP_OMIT_USAGE !== '1') {
      resultPayload.usage = {
        inputTokens: 24,
        outputTokens: 18,
        cachedReadTokens: 6,
        cachedWriteTokens: 2,
      };
    }

    send({ jsonrpc: '2.0', id, result: resultPayload });
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Response to a reverse request we sent.
    if (
      msg.method === undefined &&
      msg.id !== undefined &&
      pendingReverse.has(msg.id)
    ) {
      const waiter = pendingReverse.get(msg.id);
      pendingReverse.delete(msg.id);
      waiter.resolve(msg);
      return;
    }

    const method = msg.method;
    const id = msg.id;
    const params = msg.params || {};

    if (method === 'initialize') {
      if (process.env.MOCK_ACP_INIT_LOG) {
        appendFileSync(
          process.env.MOCK_ACP_INIT_LOG,
          `${process.pid}\n`,
          'utf8',
        );
      }
      const replyInit = () => {
        const auth = isAuthenticated();
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentInfo: {
              name: process.env.MOCK_ACP_AGENT_NAME || 'mock-acp-cli',
              version: '1.0.0',
              ...(auth.accountLabel ? { accountLabel: auth.accountLabel } : {}),
            },
            agentCapabilities: { loadSession: false },
          },
        });
      };
      const delayMs = Number(process.env.MOCK_ACP_INIT_DELAY_MS || '0');
      if (delayMs > 0) {
        setTimeout(replyInit, delayMs);
      } else {
        replyInit();
      }
      return;
    }

    if (method === 'session/new') {
      if (process.env.MOCK_ACP_EXIT_STDERR_AUTH === '1') {
        const padding = 'diagnostic-line '.repeat(512);
        process.stderr.write(
          `${padding}\nAUTH_REQUIRED: credentials expired on stderr\n`,
          () => {
            process.exit(1);
          },
        );
        return;
      }
      const auth = isAuthenticated();
      if (!auth.ok) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'AUTH_REQUIRED: please log in' },
        });
        return;
      }

      sessionSeq += 1;
      const sessionId = `sess-${sessionSeq}`;
      const legacy = process.env.MOCK_ACP_LEGACY_MODELS === '1';
      const modelOnly = process.env.MOCK_ACP_CONFIG_MODEL_ONLY === '1';
      const session = {
        sessionId,
        cwd: params.cwd || process.cwd(),
        model:
          legacy || modelOnly ? 'medium/claude-sonnet-4' : 'gemini-2.5-pro',
        thoughtLevel: 'medium',
        canceled: false,
      };
      sessions.set(sessionId, session);

      if (legacy) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            models: {
              currentModelId: session.model,
              availableModels: [
                {
                  modelId: 'low/claude-sonnet-4',
                  name: 'Claude Sonnet 4 (low)',
                },
                {
                  modelId: 'medium/claude-sonnet-4',
                  name: 'Claude Sonnet 4 (medium)',
                },
                {
                  modelId: 'high/claude-sonnet-4',
                  name: 'Claude Sonnet 4 (high)',
                },
                {
                  modelId: 'gemini-2.5-flash',
                  name: 'Gemini 2.5 Flash',
                },
              ],
            },
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            configOptions: buildConfigOptions(session),
          },
        });
      }
      return;
    }

    if (method === 'session/set_config_option') {
      const session = sessions.get(params.sessionId);
      if (!session) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Unknown sessionId' },
        });
        return;
      }
      if (params.configId === 'model') {
        session.model = String(params.value);
      } else if (params.configId === 'thought_level') {
        session.thoughtLevel = String(params.value);
      }
      send({
        jsonrpc: '2.0',
        id,
        result: { configOptions: buildConfigOptions(session) },
      });
      return;
    }

    if (method === 'session/set_model') {
      const session = sessions.get(params.sessionId);
      if (!session) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Unknown sessionId' },
        });
        return;
      }
      session.model = String(params.modelId);
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'session/cancel') {
      const session = sessions.get(params.sessionId);
      if (session) {
        session.canceled = true;
      }
      if (process.env.MOCK_ACP_CANCEL_LOG) {
        appendFileSync(
          process.env.MOCK_ACP_CANCEL_LOG,
          `${params.sessionId}\n`,
          'utf8',
        );
      }
      return;
    }

    if (method === 'session/prompt') {
      if (process.env.MOCK_ACP_PROMPT_LOG)
        appendFileSync(
          process.env.MOCK_ACP_PROMPT_LOG,
          `${params.sessionId}\n`,
        );
      void handlePrompt(id, params);
      return;
    }

    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
}

if (args[0] === 'usage') {
  runUsageMode();
} else if (args[0] === 'login' || (args[0] === 'auth' && args[1] === 'login')) {
  runLoginMode();
} else {
  runAcpMode();
}
