import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { QianduServer } from '../../apps/server/src/http/server.ts';
import type { Clock } from '../../packages/shared/src/clock.ts';

const root = resolve(import.meta.dirname, '../..');
export const mockCli = join(root, 'apps/server/test/mock-acp-cli.mjs');

export async function withSmokeServer(
  mode: 'browser' | 'acp' | 'dialogue',
  run: (
    server: QianduServer,
    url: string,
    resources: AsyncDisposableStack,
  ) => Promise<void>,
  clock?: Clock,
) {
  const compiled = pathToFileURL(
    join(root, 'apps/server/dist/http/server.js'),
  ).href;
  const { createQianduServer } = (await import(
    compiled
  )) as typeof import('../../apps/server/src/http/server.ts');
  const resources = new AsyncDisposableStack();
  const dataDir = mkdtempSync(join(tmpdir(), 'qiandu-p1-smoke-'));
  resources.defer(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    assert(!existsSync(dataDir));
  });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= resources.disposeAsync());
  const interrupt = (signal: NodeJS.Signals) => {
    void close().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      appRoot: root,
      dataDir,
      webDistDir: join(root, 'apps/web/dist'),
      authMode: mode === 'browser' ? 'password' : 'none',
      purgeSweepIntervalMs: 0,
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation:
          mode === 'browser'
            ? () => ({
                command: process.execPath,
                args: [mockCli, 'login', '--mode=callback'],
              })
            : undefined,
      },
    });
    resources.defer(() => server.stop());
    const { url } = await server.start();
    await run(server, url, resources);
  } finally {
    await close();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
