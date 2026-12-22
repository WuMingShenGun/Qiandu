import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { createAcpJsonRpcClient } from './acp-jsonrpc.ts';

const clients: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];

afterEach(async () => {
  while (clients.length) await clients.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function startFakeAcp(mode: 'stream' | 'stall' | 'forever') {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-acp-jsonrpc-'));
  dirs.push(dir);
  const script = join(dir, 'fake.mjs');
  writeFileSync(
    script,
    `import { createInterface } from 'node:readline';
const mode = ${JSON.stringify(mode)};
const rl = createInterface({ input: process.stdin });
let timer;
let pendingId = null;
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) {
    if (msg.method === 'session/cancel') {
      if (timer) clearInterval(timer);
      if (pendingId !== null) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingId, result: {} }) + '\\n');
      }
    }
    return;
  }
  if (msg.method === 'subscribe') {
    pendingId = msg.id;
    let count = 0;
    const sendChunk = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } } },
      }) + '\\n');
    };
    if (mode === 'stall') return;
    if (mode === 'stream') {
      timer = setInterval(() => {
        sendChunk();
        count += 1;
        if (count >= 8) {
          clearInterval(timer);
          timer = undefined;
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
        }
      }, 30);
    } else {
      timer = setInterval(sendChunk, 30);
    }
  }
});
`,
  );
  const client = createAcpJsonRpcClient({
    command: process.execPath,
    args: [script],
    cwd: dir,
    env: process.env,
    redactor: createSecretRedactor(),
  });
  clients.push(client);
  return client;
}

it('keeps an idle-timed ACP RPC alive while session updates arrive', async () => {
  const client = startFakeAcp('stream');
  const result = await client.request(
    'subscribe',
    {},
    { idleTimeoutMs: 120, hardTimeoutMs: 1_000 },
  );
  expect(result).toEqual({ ok: true });
});

it('fails ACP RPCs with IDLE_TIMEOUT when updates stop', async () => {
  const client = startFakeAcp('stall');
  await expect(
    client.request(
      'subscribe',
      {},
      { idleTimeoutMs: 100, hardTimeoutMs: 1_000 },
    ),
  ).rejects.toMatchObject({ errorCode: 'IDLE_TIMEOUT', retryable: true });
});

it('fails ACP RPCs with HARD_TIMEOUT when updates continue past the cap', async () => {
  const client = startFakeAcp('forever');
  await expect(
    client.request('subscribe', {}, { idleTimeoutMs: 200, hardTimeoutMs: 180 }),
  ).rejects.toMatchObject({ errorCode: 'HARD_TIMEOUT', retryable: true });
});
