import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { buildArtifacts, verifyArtifacts } from './lib/build-fingerprint.ts';

const root = resolve(import.meta.dirname, '..');
const locks = resolve(root, 'node_modules/.qiandu-check');

const rawArgs = process.argv.slice(2);
const readonlyMode = rawArgs.includes('--readonly');
const unknownArgs = rawArgs.filter((arg) => arg !== '--readonly');
if (unknownArgs.length > 0) {
  console.error(
    `[check-api] Unknown arguments: ${unknownArgs.join(' ')}. Usage: pnpm check:api [--readonly]`,
  );
  process.exit(1);
}

const lease = resolve(locks, readonlyMode ? `read-${process.pid}` : 'build');

function summarize(output: string) {
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim());
  const errors = lines.filter((line) =>
    /^(?:\w*Error|ERR_\w+):|\berror TS\d+:/.test(line),
  );
  const changes = lines.filter((line) => /^[+-]\s/.test(line));
  const routes = new Set<string>();
  for (const line of [...errors, ...changes]) {
    for (const match of line.matchAll(
      /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?\/v1\/[\w:./-]+/g,
    )) {
      routes.add(match[0]);
    }
  }
  const cause =
    errors[0] ?? lines.find((line) => line && !line.startsWith('>'));
  if (cause) console.error(cause);
  if (routes.size) console.error('Affected endpoints:', [...routes].join(', '));
}

class StepFailed extends Error {}

function run(
  env: NodeJS.ProcessEnv,
  step: string,
  command: string,
  ...args: string[]
) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return;
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  console.error(
    `[check-api] ${step} failed (${result.signal ?? result.status})`,
  );
  summarize(output);
  console.error(output);
  process.exitCode = result.status ?? 1;
  throw new StepFailed(step);
}

async function verifyEndpointIndexReadonly() {
  const { renderEndpointIndex } = await import('./lib/endpoint-index.ts');
  const expected = renderEndpointIndex();
  const indexPath = resolve(root, 'docs/api-endpoints.md');
  if (!existsSync(indexPath)) {
    throw new Error(
      'Missing docs/api-endpoints.md; run pnpm contracts:generate.',
    );
  }
  const actual = readFileSync(indexPath, 'utf8');
  if (actual !== expected) {
    throw new Error(
      'docs/api-endpoints.md is out of date; run pnpm contracts:generate.',
    );
  }
}

async function checkApi() {
  mkdirSync(locks, { recursive: true });
  let acquired = false;
  let temporary: string | undefined;
  let cleaned = false;

  const cleanupResources = () => {
    if (cleaned) return;
    cleaned = true;
    if (acquired) {
      rmSync(lease, { force: true });
      acquired = false;
    }
    if (temporary) {
      rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
      temporary = undefined;
    }
  };

  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    cleanupResources();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    // Match verify.ts lease protocol: writers hold `build`, readers hold `read-<pid>`.
    try {
      writeFileSync(lease, `${process.pid}\n`, { flag: 'wx' });
      acquired = true;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST'
      ) {
        throw new Error(
          `Concurrent verification holds the lease. Inspect ${lease}`,
          { cause: error },
        );
      }
      throw error;
    }
    if (readonlyMode) {
      if (existsSync(resolve(locks, 'build'))) {
        throw new Error(
          `Concurrent verification holds the build lease. Inspect ${locks}`,
        );
      }
    } else if (readdirSync(locks).some((name) => name.startsWith('read-'))) {
      throw new Error(
        'Concurrent verification would rebuild shared artifacts. Inspect ' +
          locks,
      );
    }

    temporary = mkdtempSync(
      resolve(process.env.QIANDU_TMP_ROOT || homedir(), 'qiandu-api-'),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: temporary,
      TEMP: temporary,
      TMP: temporary,
      VITEST_MAX_WORKERS: '1',
    };
    delete env.QIANDU_RUN_REAL_ACP_P2;

    if (!readonlyMode) {
      buildArtifacts(false, (command, ...args) =>
        run(env, 'shared build', command, ...args),
      );
    }
    const shared = verifyArtifacts(false);
    if (readonlyMode) {
      await verifyEndpointIndexReadonly();
    } else {
      run(env, 'endpoint index', 'pnpm', 'contracts:generate');
    }
    run(
      env,
      'contract parity',
      'pnpm',
      'exec',
      'vitest',
      'run',
      '--no-cache',
      '--no-fsModuleCache',
      '--maxWorkers=1',
      'apps/server/test/p0-contract-parity.test.ts',
    );
    if (verifyArtifacts(false) !== shared) {
      throw new Error(
        'Shared artifacts changed during contract verification. Run again.',
      );
    }
    console.info(
      readonlyMode
        ? '[check-api] Read-only endpoint index and contract parity passed'
        : '[check-api] Shared build, endpoint index and contract parity passed',
    );
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    cleanupResources();
  }
}

try {
  await checkApi();
} catch (error) {
  if (!(error instanceof StepFailed)) {
    console.error(
      '[check-api]',
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  }
}
