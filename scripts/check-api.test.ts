import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'check-api-'));
  roots.push(root);
  const locks = join(root, 'node_modules/.qiandu-check');
  const scratch = join(root, 'scratch');
  for (const dir of [
    locks,
    scratch,
    join(root, 'scripts/lib'),
    join(root, 'packages/shared/src'),
  ])
    mkdirSync(dir, { recursive: true });
  for (const file of [
    'check-api.ts',
    'verify.ts',
    'lib/build-fingerprint.ts',
    'lib/cdp-browser.ts',
    'lib/child-env.ts',
    'lib/verify-helpers.ts',
  ]) {
    copyFileSync(join(import.meta.dirname, file), join(root, 'scripts', file));
  }
  for (const file of [
    'pnpm-workspace.yaml',
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    'packages/shared/src/index.ts',
    'subset.test.ts',
  ]) {
    writeFileSync(join(root, file), '');
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'steps'), '');
  writeFileSync(
    join(root, 'pnpm'),
    `#!/bin/sh
set -eu
if test "\${FIXTURE_REVIEW:-}" = 1; then
  test ! -e node_modules/.qiandu-check/build
  test -s packages/shared/dist/qiandu-build.json
  exit 0
fi
if test "\${FIXTURE_READONLY:-}" = 1; then
  test ! -e node_modules/.qiandu-check/build
else
  test -s node_modules/.qiandu-check/build
fi
test -d "$TMPDIR" && test "$TMPDIR" = "$TMP" && test "$TMPDIR" = "$TEMP" || exit 2
test -z "\${QIANDU_RUN_REAL_ACP_P2:-}"
echo "$*" >> steps
if test "$1" = "$FAIL_STEP"; then
  echo 'startup noise'
  echo "$FAIL_LOG" >&2
  exit 3
fi
if test "$1" = '--filter'; then
  mkdir -p packages/shared/dist
  touch packages/shared/dist/index.js
else
  test -s packages/shared/dist/qiandu-build.json
fi
`,
    { mode: 0o700 },
  );
  function run(step = '', log = '', extraArgs: string[] = []) {
    writeFileSync(join(root, 'steps'), '');
    const readonly = extraArgs.includes('--readonly');
    const result = spawnSync(
      process.execPath,
      ['scripts/check-api.ts', ...extraArgs],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: root + ':' + process.env.PATH,
          QIANDU_TMP_ROOT: scratch,
          QIANDU_RUN_REAL_ACP_P2: '1',
          FAIL_STEP: step,
          FAIL_LOG: log,
          FIXTURE_READONLY: readonly ? '1' : '',
        },
      },
    );
    expect(readdirSync(scratch)).toEqual([]);
    return {
      ...result,
      steps: readFileSync(join(root, 'steps'), 'utf8')
        .split('\n')
        .filter(Boolean),
    };
  }
  return { root, locks, run };
}

const steps = [
  '--filter @qiandu/shared build',
  'contracts:generate',
  'exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1 apps/server/test/p0-contract-parity.test.ts',
];

it('holds the verification writer lease through build, generation and parity', () => {
  const { root, locks, run } = harness();
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.steps).toEqual(steps);
  expect(readdirSync(locks)).toEqual([]);
  const review = spawnSync(
    process.execPath,
    ['scripts/verify.ts', 'review', 'subset.test.ts'],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: root + ':' + process.env.PATH,
        QIANDU_TMP_ROOT: join(root, 'scratch'),
        CI: undefined,
        QIANDU_CHROMIUM_BIN: undefined,
        FIXTURE_REVIEW: '1',
      },
    },
  );
  expect(review.status, review.stderr).toBe(0);
  expect(readdirSync(locks)).toEqual([]);
});

it.each(['build', 'read-123'])('respects an existing %s lease', (name) => {
  const { locks, run } = harness();
  writeFileSync(join(locks, name), '123\n');
  const result = run();
  expect(result.status).toBe(1);
  expect(result.steps).toEqual([]);
  expect(readdirSync(locks)).toEqual([name]);
  expect(readFileSync(join(locks, name), 'utf8')).toBe('123\n');
});

it.each([
  ['--filter', 1, 'routes.ts(1,2): error TS2322: invalid type'],
  ['contracts:generate', 2, 'Error: Missing error code for 499 on /v1/example'],
  ['exec', 3, 'AssertionError: POST /v1/example/:param request contract'],
] as const)(
  'stops at %s and shows the first cause before raw logs',
  (step, count, cause) => {
    const { locks, run } = harness();
    const result = run(step, cause + '\nError: secondary');
    expect(result.status).toBe(3);
    expect(result.steps).toEqual(steps.slice(0, count));
    expect(result.stderr.split('\n')[1]).toBe(cause);
    expect(result.stderr).toContain('startup noise');
    expect(readdirSync(locks)).toEqual([]);
  },
);

it('summarizes changed routes without listing unchanged diff context', () => {
  const { run } = harness();
  const result = run(
    'exec',
    [
      'AssertionError: method/path catalogue',
      '  "GET /v1/unchanged",',
      '\x1b[31m- "GET /v1/old",\x1b[0m',
      '+ "POST /v1/new",',
      'AssertionError: POST /v1/new success contract',
    ].join('\n'),
  );
  expect(result.stderr.split('\n')[2]).toBe(
    'Affected endpoints: POST /v1/new, GET /v1/old',
  );
});

it('supports --readonly for reviewers without rebuilding artifacts or writing docs/api-endpoints.md', () => {
  const { root, locks, run } = harness();
  // Build shared artifacts first using normal mode.
  expect(run().status).toBe(0);
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(
    join(root, 'scripts/lib/endpoint-index.ts'),
    'export function renderEndpointIndex() { return "# API endpoint index\\n"; }\n',
  );
  writeFileSync(join(root, 'docs/api-endpoints.md'), '# API endpoint index\n');

  // Coexists with another reader lease and skips shared build + contracts:generate.
  writeFileSync(join(locks, 'read-other'), '999\n');
  const pass = run('', '', ['--readonly']);
  expect(pass.status, pass.stderr).toBe(0);
  expect(pass.steps).toEqual([
    'exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1 apps/server/test/p0-contract-parity.test.ts',
  ]);
  expect(readdirSync(locks)).toEqual(['read-other']);
  rmSync(join(locks, 'read-other'));

  // Rejects concurrent build lease.
  writeFileSync(join(locks, 'build'), '123\n');
  const blocked = run('', '', ['--readonly']);
  expect(blocked.status).toBe(1);
  expect(blocked.steps).toEqual([]);
  rmSync(join(locks, 'build'));

  // Fails closed without rewriting docs/api-endpoints.md when index drifts.
  writeFileSync(join(root, 'docs/api-endpoints.md'), '# Stale index\n');
  const drifted = run('', '', ['--readonly']);
  expect(drifted.status).toBe(1);
  expect(drifted.stderr).toContain('docs/api-endpoints.md is out of date');
  expect(readFileSync(join(root, 'docs/api-endpoints.md'), 'utf8')).toBe(
    '# Stale index\n',
  );
  expect(drifted.steps).toEqual([]);
  expect(readdirSync(locks)).toEqual([]);
});
