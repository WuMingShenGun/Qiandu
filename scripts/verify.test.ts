import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function harness(ci = true) {
  const root = mkdtempSync(join(tmpdir(), 'verify-test-'));
  roots.push(root);
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  for (const subdir of [
    'scripts/lib',
    'packages/shared/src',
    'apps/server/test',
    'apps/web/test',
    'scratch',
  ])
    mkdirSync(join(root, subdir), { recursive: true });
  for (const name of [
    'verify.ts',
    'lib/cdp-browser.ts',
    'lib/build-fingerprint.ts',
    'lib/child-env.ts',
    'lib/verify-helpers.ts',
  ])
    copyFileSync(join(import.meta.dirname, name), join(root, 'scripts', name));
  for (const name of [
    'packages/shared/src/index.ts',
    'apps/server/test/server.test.ts',
    'apps/server/test/p0-contract-parity.test.ts',
    'apps/web/test/web.test.ts',
    'apps/web/test/notes-page-lifecycle-sync.test.ts',
    'apps/web/test/notes-page-e2e.test.ts',
    'tsconfig.base.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/lib/build-artifacts-gate.ts',
    'subset.test.ts',
  ])
    writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\ndist/\nsteps\n');
  writeFileSync(join(root, 'scripts/check-build-artifacts.ts'), '');
  for (const name of ['pnpm', 'chrome', 'pdftoppm'])
    writeFileSync(
      join(root, name),
      `#!/bin/sh
test -d "$TMPDIR" && test "$TMPDIR" = "$TMP" && test "$TMP" = "$TEMP" || exit 2
echo "${name} $*" >> steps
${name === 'pdftoppm' ? 'echo "pdftoppm version 24.02.0" >&2\n' : ''}if test "$1" = "$FAIL_STEP"; then exit 3; fi
if test "$1" = 'exec' && test "$2" = 'prettier'; then
  test "$3" = '--check' || exit 4
  test "$4" = '.' -o "$4" = '--' -o "$4" = '--ignore-unknown' || exit 4
  if test "$FAIL_PRETTIER" = '1'; then exit 3; fi
fi
if test "$1" = '--filter'; then
  case "$2" in
    @qiandu/shared) output=packages/shared/dist/index.js ;;
    @qiandu/server) output=apps/server/dist/http/server.js ;;
    @qiandu/web) output=apps/web/dist/index.html ;;
  esac
  mkdir -p "$(dirname "$output")"
  echo synthetic > "$output"
fi
if test "$1" = 'exec' && test "$2" = 'vitest'; then
  echo ""
  echo " Test Files  7 passed (7)"
  echo "      Tests  42 passed (42)"
fi
`,
      { mode: 0o700 },
    );
  for (const phase of ['p0', 'p1', 'p2', 'p3'])
    writeFileSync(
      join(root, `scripts/e2e-${phase}-smoke.ts`),
      `import {appendFileSync} from 'node:fs'; appendFileSync('steps','${phase}\\n');`,
    );
  const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(root, 'steps'), '');
    const result = spawnSync(process.execPath, ['scripts/verify.ts', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...environment,
        CI: ci ? 'true' : undefined,
        PATH: `${root}:${process.env.PATH}`,
        QIANDU_TMP_ROOT: join(root, 'scratch'),
        QIANDU_CHROMIUM_BIN: join(root, 'chrome'),
        ...overrides,
      },
    });
    expect(readdirSync(join(root, 'scratch'))).toEqual([]);
    return {
      ...result,
      steps: readFileSync(join(root, 'steps'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean),
    };
  };
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: environment,
    });
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '--quiet');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  );
  return { root, run, git, environment };
}

type GitRunner = (...args: string[]) => void;

function addSibling(
  root: string,
  git: GitRunner,
  environment: NodeJS.ProcessEnv,
  branch: string,
) {
  const sibling = mkdtempSync(join(tmpdir(), 'verify-sibling-'));
  roots.push(sibling);
  rmSync(sibling, { recursive: true, force: true });
  git('worktree', 'add', '--quiet', '-b', branch, sibling);
  mkdirSync(join(sibling, 'scratch'), { recursive: true });
  for (const name of ['pnpm', 'chrome', 'pdftoppm'])
    copyFileSync(join(root, name), join(sibling, name));
  const runInSibling = (args: string[], overrides: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(sibling, 'steps'), '');
    const result = spawnSync(process.execPath, ['scripts/verify.ts', ...args], {
      cwd: sibling,
      encoding: 'utf8',
      env: {
        ...environment,
        CI: undefined,
        PATH: `${root}:${process.env.PATH}`,
        QIANDU_TMP_ROOT: join(sibling, 'scratch'),
        QIANDU_CHROMIUM_BIN: join(root, 'chrome'),
        ORCA_TERMINAL_HANDLE: 'term_sibling',
        ...overrides,
      },
    });
    return {
      ...result,
      steps: readFileSync(join(sibling, 'steps'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean),
    };
  };
  return { sibling, runInSibling };
}

it('runs the same single build and four browser suites locally and across CI jobs', () => {
  const { run } = harness();
  const full = run(['full']);
  expect(full.status, full.stderr).toBe(0);
  const core = run(['core']);
  const browser = run(['browser']);
  const gates = (steps: string[]) =>
    steps.filter(
      (step) => !step.startsWith('chrome') && !step.startsWith('pdftoppm'),
    );
  expect(gates(full.steps)).toEqual([
    'pnpm --filter @qiandu/shared build',
    'pnpm typecheck:source',
    'pnpm lint',
    'pnpm exec prettier --check .',
    'pnpm --filter @qiandu/server build',
    'pnpm --filter @qiandu/web build',
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
    'p0',
    'p1',
    'p2',
    'p3',
  ]);
  // Regression: tests consume compiled server/web dist, so core and full must
  // build both apps before Vitest runs.
  for (const result of [full, core]) {
    const steps = gates(result.steps);
    const serverBuild = steps.indexOf('pnpm --filter @qiandu/server build');
    const webBuild = steps.indexOf('pnpm --filter @qiandu/web build');
    const vitestStep = steps.indexOf(
      'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
    );
    expect(serverBuild).toBeGreaterThan(-1);
    expect(webBuild).toBeGreaterThan(serverBuild);
    expect(vitestStep).toBeGreaterThan(webBuild);
  }
  expect(gates([...core.steps, ...browser.steps])).toEqual(gates(full.steps));
  expect(run(['worker']).steps).toEqual(full.steps);
});

it('fails on Prettier before building apps or writing receipts', () => {
  const { root, run } = harness(false);
  const failed = run(['core'], { FAIL_PRETTIER: '1' });
  expect(failed.status).not.toBe(0);
  expect(failed.steps.at(-1)).toBe('pnpm exec prettier --check .');
  expect(failed.steps).not.toContain('pnpm --filter @qiandu/server build');
  expect(failed.steps).not.toContain('pnpm --filter @qiandu/web build');
  expect(
    existsSync(join(root, 'node_modules', '.qiandu-check', 'passed-core.json')),
  ).toBe(false);
});

it('runs only selected checks in review and fails closed on missing artifacts or browsers', () => {
  const { run, root } = harness();
  expect(run(['build']).status).toBe(0);
  const review = run(['review', 'subset.test.ts', '--e2e=p3']);
  expect(review.status, review.stderr).toBe(0);
  expect(review.steps).toEqual([
    'chrome --version',
    'pdftoppm -v',
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1 subset.test.ts',
    'p3',
  ]);
  expect(run(['review']).status).not.toBe(0);
  expect(
    run(['core'], { QIANDU_CHROMIUM_BIN: join(root, 'missing') }).status,
  ).not.toBe(0);
  writeFileSync(join(root, 'apps/web/dist/index.html'), 'tampered');
  expect(run(['review', '--e2e=p2']).stderr).toContain(
    'Stale or missing build fingerprint for web',
  );
  writeFileSync(join(root, 'apps/web/dist/index.html'), 'synthetic\n');
  writeFileSync(join(root, 'packages/shared/dist/index.js'), 'tampered');
  expect(run(['review', 'subset.test.ts']).stderr).toContain(
    'Stale or missing build fingerprint for shared',
  );
});

it('fails fast on a broken gate and selects staged tests', () => {
  const { run, root, git } = harness();
  const broken = run(['full'], { FAIL_STEP: 'lint' });
  expect(broken.status).not.toBe(0);
  expect(broken.steps.at(-1)).toBe('pnpm lint');
  writeFileSync(join(root, 'scripts/changed.test.ts'), '// staged');
  git('add', 'scripts/changed.test.ts');
  writeFileSync(join(root, 'scripts/untracked.test.ts'), '// untracked');
  const hook = run(['commit']);
  expect(hook.status, hook.stderr).toBe(0);
  expect(hook.steps.at(-1)).toContain('vitest');
  expect(hook.steps.at(-1)).toContain('scripts/changed.test.ts');
  expect(hook.steps.at(-1)).not.toContain('scripts/untracked.test.ts');
  expect(run(['fast']).steps.at(-1)).toContain('scripts/untracked.test.ts');
  git('rm', 'apps/web/test/web.test.ts');
  expect(run(['commit']).steps.at(-1)).toContain('vitest run');
});

it('keeps pre-commit related tests lightweight and only includes heavy browser suites when staged', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/server/src'), { recursive: true });
  mkdirSync(join(root, 'apps/web/src'), { recursive: true });
  writeFileSync(join(root, 'apps/server/src/example.ts'), '// server');
  writeFileSync(join(root, 'apps/web/src/example.ts'), '// web');
  git('add', 'apps/server/src/example.ts', 'apps/web/src/example.ts');
  const hook = run(['commit']);
  expect(hook.status, hook.stderr).toBe(0);
  const related = hook.steps.at(-1) ?? '';
  expect(related).toContain('pnpm exec vitest related');
  expect(related).toContain('./apps/server/test/p0-contract-parity.test.ts');
  expect(related).not.toContain(
    'apps/web/test/notes-page-lifecycle-sync.test.ts',
  );
  expect(related).not.toContain('apps/web/test/notes-page-e2e.test.ts');
  expect(related).not.toContain('apps/web/test/web.test.ts');

  writeFileSync(
    join(root, 'apps/web/test/notes-page-lifecycle-sync.test.ts'),
    '// staged',
  );
  git('add', 'apps/web/test/notes-page-lifecycle-sync.test.ts');
  const direct = run(['commit']);
  expect(direct.status, direct.stderr).toBe(0);
  expect(direct.steps.at(-1)).toContain(
    './apps/web/test/notes-page-lifecycle-sync.test.ts',
  );
});

it('shares existing builds between readers and prevents rebuilds until all readers finish', () => {
  const { root, run } = harness();
  expect(run(['build']).status).toBe(0);
  const locks = join(root, 'node_modules', '.qiandu-check');
  mkdirSync(locks, { recursive: true });
  writeFileSync(join(locks, 'read-other'), 'other');
  expect(run(['review', 'subset.test.ts']).status).toBe(0);
  expect(run(['full']).stderr).toContain('Concurrent verification');
  expect(readdirSync(locks)).toEqual(['read-other']);
  rmSync(join(locks, 'read-other'));
  writeFileSync(join(locks, 'build'), 'other');
  expect(run(['review', 'subset.test.ts']).stderr).toContain(
    'Concurrent verification',
  );
  expect(run(['core']).status).not.toBe(0);
  expect(readdirSync(locks)).toEqual(['build']);
});

it('runs the hook while unstaged content is hidden and restores it afterwards', () => {
  const { root, git, environment } = harness();
  mkdirSync(join(root, '.husky'));
  copyFileSync(
    join(import.meta.dirname, '../.husky/lint-staged.config.mjs'),
    join(root, '.husky/lint-staged.config.mjs'),
  );
  writeFileSync(
    join(root, '.lintstagedrc'),
    '{"*":"prettier --ignore-unknown --write"}',
  );
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '--amend',
    '--no-edit',
  );
  const test = join(root, 'scripts/changed.test.ts');
  writeFileSync(test, '// staged');
  git('add', 'scripts/changed.test.ts');
  writeFileSync(test, '// unstaged');
  writeFileSync(join(root, 'steps'), '');
  const pnpm = join(root, 'pnpm');
  const existing = readFileSync(pnpm, 'utf8');
  writeFileSync(
    pnpm,
    existing.replace(
      'test -d',
      [
        'if test "$1 $2" = "exec prettier"; then exit 0; fi',
        'if test "$1 $2" = "exec vitest"; then',
        '  test "$(cat scripts/changed.test.ts)" = "// staged" || exit 4',
        'fi',
        'test -d',
      ].join('\n'),
    ),
  );
  git('add', 'pnpm');

  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve('lint-staged/bin')),
      '--config',
      '.husky/lint-staged.config.mjs',
      '--hide-all',
      '--diff-filter=ACMRD',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...environment,
        PATH: root + ':' + environment.PATH,
        QIANDU_TMP_ROOT: root,
      },
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(readFileSync(test, 'utf8')).toBe('// unstaged');
  expect(readFileSync(join(root, 'steps'), 'utf8')).toContain('vitest run');
});

it('accepts CI transferred artifacts by content and rejects changed source and output', () => {
  const producer = harness();
  const consumer = harness();
  expect(producer.run(['core']).status).toBe(0);
  for (const directory of [
    'packages/shared/dist',
    'apps/server/dist',
    'apps/web/dist',
  ]) {
    cpSync(join(producer.root, directory), join(consumer.root, directory), {
      recursive: true,
    });
  }
  expect(consumer.run(['browser']).status).toBe(0);

  writeFileSync(join(consumer.root, 'apps/web/dist/extra.js'), 'tampered');
  const staleOutput = consumer.run(['browser']);
  expect(staleOutput.stderr).toContain(
    'Stale or missing build fingerprint for web',
  );
  expect(staleOutput.steps).not.toContain('p0');

  rmSync(join(consumer.root, 'apps/web/dist/extra.js'));
  writeFileSync(join(consumer.root, 'apps/web/test/web.test.ts'), 'changed');
  expect(consumer.run(['browser']).stderr).toContain(
    'Stale or missing build fingerprint for web',
  );
});

it('reuses only a successful local core result with matching inputs and artifacts', () => {
  const { root, run } = harness(false);
  expect(run(['core']).status).toBe(0);
  expect(run(['core'], { CI: 'true' }).steps).toContain('pnpm lint');
  expect(run(['core']).stdout).toContain('Reusing completed core verification');

  writeFileSync(join(root, 'apps/server/dist/http/extra.js'), 'tampered');
  const stale = run(['core']);
  expect(stale.stdout).not.toContain('Reusing completed core verification');
  expect(stale.steps).toContain('pnpm --filter @qiandu/server build');
  expect(run(['core']).stdout).toContain('Reusing completed core verification');

  writeFileSync(join(root, 'scripts/e2e-p3-smoke.ts'), 'changed input');
  expect(run(['core']).stdout).not.toContain(
    'Reusing completed core verification',
  );
});

it('writes structured verification receipts with parsed Vitest summaries and browser suites', () => {
  const { root, run } = harness(false);
  const core = run(['core']);
  expect(core.status, core.stderr).toBe(0);
  const cache = join(root, 'node_modules', '.qiandu-check', 'passed-core.json');
  const receipt = JSON.parse(readFileSync(cache, 'utf8')) as Record<
    string,
    unknown
  >;
  expect(Array.isArray(receipt)).toBe(false);
  expect(receipt).toMatchObject({
    key: expect.any(String),
    artifacts: expect.any(String),
    summary: {
      mode: 'core',
      completedAt: expect.any(String),
      durationMs: expect.any(Number),
      vitest: { files: 7, tests: 42 },
      browserSuites: [],
    },
  });
  const summary = receipt.summary as {
    completedAt: string;
    durationMs: number;
  };
  expect(Number.isNaN(Date.parse(summary.completedAt))).toBe(false);
  expect(summary.durationMs).toBeGreaterThanOrEqual(0);

  const worker = run(['worker']);
  expect(worker.status, worker.stderr).toBe(0);
  const workerReceipt = JSON.parse(
    readFileSync(
      join(root, 'node_modules', '.qiandu-check', 'passed-worker.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  expect(workerReceipt).toMatchObject({
    key: expect.any(String),
    artifacts: expect.any(String),
    summary: {
      mode: 'worker',
      completedAt: expect.any(String),
      durationMs: expect.any(Number),
      vitest: { files: 7, tests: 42 },
      browserSuites: ['p0', 'p1', 'p2', 'p3'],
    },
  });
});

it('invalidates legacy array and mismatched receipts and rewrites them as structured objects', () => {
  const { root, run } = harness(false);
  expect(run(['core']).status).toBe(0);
  const cache = join(root, 'node_modules', '.qiandu-check', 'passed-core.json');
  const receipt = JSON.parse(readFileSync(cache, 'utf8')) as {
    key: string;
    artifacts: string;
  };
  const vitestStep =
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1';

  writeFileSync(cache, JSON.stringify([receipt.key, receipt.artifacts]));
  const legacy = run(['core']);
  expect(legacy.status, legacy.stderr).toBe(0);
  expect(legacy.stdout).not.toContain('Reusing completed core verification');
  expect(legacy.steps).toContain(vitestStep);
  const rewritten = JSON.parse(readFileSync(cache, 'utf8')) as Record<
    string,
    unknown
  >;
  expect(rewritten).toMatchObject({
    key: receipt.key,
    artifacts: receipt.artifacts,
    summary: {
      mode: 'core',
      vitest: { files: 7, tests: 42 },
      browserSuites: [],
    },
  });

  writeFileSync(
    cache,
    JSON.stringify({ ...rewritten, artifacts: 'mismatched-artifacts' }),
  );
  const mismatched = run(['core']);
  expect(mismatched.status, mismatched.stderr).toBe(0);
  expect(mismatched.stdout).not.toContain(
    'Reusing completed core verification',
  );
  expect(mismatched.steps).toContain(vitestStep);
  expect(
    (JSON.parse(readFileSync(cache, 'utf8')) as { artifacts?: string })
      .artifacts,
  ).toBe(receipt.artifacts);

  writeFileSync(cache, '{broken');
  const corrupt = run(['core']);
  expect(corrupt.status, corrupt.stderr).toBe(0);
  expect(corrupt.stdout).not.toContain('Reusing completed core verification');
  expect(corrupt.steps).toContain(vitestStep);
  expect(run(['core']).stdout).toContain('Reusing completed core verification');
});

it('reuses a sibling worktree pass receipt while still ensuring local artifacts', () => {
  const { root, run, git, environment } = harness(false);
  const { sibling, runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-branch',
  );

  const first = runInSibling(['core']);
  expect(first.status, first.stderr).toBe(0);
  expect(first.steps).toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
  const sharedDir = join(root, '.git', 'qiandu-verify-cache');
  const sharedFiles = readdirSync(sharedDir).filter((name) =>
    name.startsWith('passed-core-'),
  );
  expect(sharedFiles).toHaveLength(1);
  const sharedFile = sharedFiles[0];
  expect(sharedFile).toBeDefined();
  const sharedReceipt = JSON.parse(
    readFileSync(join(sharedDir, sharedFile ?? ''), 'utf8'),
  ) as Record<string, unknown>;
  expect(sharedReceipt).toMatchObject({
    key: expect.any(String),
    worktree: sibling,
    artifacts: expect.any(String),
    summary: {
      mode: 'core',
      vitest: { files: 7, tests: 42 },
      browserSuites: [],
    },
  });

  // Parent worktree has identical source tree but no dist/ yet: reuses sibling receipt, rebuilds local dist/, skips Vitest.
  const reused = run(['core'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(reused.status, reused.stderr).toBe(0);
  expect(reused.stdout).toContain('Reusing sibling worktree core verification');
  expect(reused.steps).toContain('pnpm --filter @qiandu/server build');
  expect(reused.steps).not.toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
  const parentReceipt = JSON.parse(
    readFileSync(
      join(root, 'node_modules', '.qiandu-check', 'passed-core.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  expect(parentReceipt).toMatchObject({
    key: expect.any(String),
    artifacts: expect.any(String),
    summary: {
      mode: 'core',
      vitest: { files: 7, tests: 42 },
      browserSuites: [],
    },
  });

  // Second run in parent hits its own local cache.
  const localHit = run(['core'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(localHit.stdout).toContain('Reusing completed core verification');

  // Modifying a source file invalidates both caches and runs Vitest again.
  writeFileSync(join(root, 'scripts/e2e-p3-smoke.ts'), 'changed in parent');
  const invalidated = run(['core'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(invalidated.status, invalidated.stderr).toBe(0);
  expect(invalidated.steps).toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
});

it('reuses sibling worker verification for full when only agent env differs', () => {
  const { root, run, git, environment } = harness(false);
  const { sibling, runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-worker',
  );
  const worker = runInSibling(['worker'], {
    CLAUDE_CODE_SESSION: 'worker-session',
    ANTIGRAVITY_FOO: 'worker',
  });
  expect(worker.status, worker.stderr).toBe(0);
  expect(worker.steps).toContain('p0');
  expect(worker.steps).toContain('p3');
  const workerReceipt = JSON.parse(
    readFileSync(
      join(sibling, 'node_modules', '.qiandu-check', 'passed-worker.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  expect(workerReceipt).toMatchObject({
    summary: {
      mode: 'worker',
      browserSuites: ['p0', 'p1', 'p2', 'p3'],
    },
  });
  const sharedDir = join(root, '.git', 'qiandu-verify-cache');
  const sharedFiles = readdirSync(sharedDir).filter((name) =>
    name.startsWith('passed-full-'),
  );
  expect(sharedFiles).toHaveLength(1);
  const sharedReceipt = JSON.parse(
    readFileSync(join(sharedDir, sharedFiles[0] ?? ''), 'utf8'),
  ) as Record<string, unknown>;
  expect(sharedReceipt).toMatchObject({
    key: expect.any(String),
    worktree: sibling,
    artifacts: expect.any(String),
    summary: {
      mode: 'full',
      vitest: { files: 7, tests: 42 },
      browserSuites: ['p0', 'p1', 'p2', 'p3'],
    },
  });

  const full = run(['full'], {
    CLAUDE_CODE_SESSION: 'coordinator-session',
    ANTIGRAVITY_FOO: 'coordinator',
    ORCA_TERMINAL_HANDLE: 'term_parent',
  });
  expect(full.status, full.stderr).toBe(0);
  expect(full.stdout).toContain('Reusing sibling worktree full verification');
  expect(full.steps).toContain('pnpm --filter @qiandu/server build');
  expect(full.steps).not.toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
  expect(full.steps).not.toContain('p0');
  expect(full.steps).not.toContain('p3');
  const parentReceipt = JSON.parse(
    readFileSync(
      join(root, 'node_modules', '.qiandu-check', 'passed-full.json'),
      'utf8',
    ),
  ) as Record<string, unknown>;
  expect(parentReceipt).toMatchObject({
    key: expect.any(String),
    artifacts: expect.any(String),
    summary: {
      mode: 'full',
      vitest: { files: 7, tests: 42 },
      browserSuites: ['p0', 'p1', 'p2', 'p3'],
    },
  });
});

it('does not reuse a worker run that skipped browser suites for full verification', () => {
  const { root, run, git, environment } = harness(false);
  const { sibling, runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-skip-browser',
  );
  const stub = `export function detectChromiumBinary(): string {
  if (process.env.QIANDU_TEST_BROWSER === 'missing') {
    throw new Error('No browser available in test');
  }
  const bin = process.env.QIANDU_CHROMIUM_BIN?.trim();
  if (!bin) throw new Error('Missing QIANDU_CHROMIUM_BIN');
  return bin;
}
`;
  writeFileSync(join(root, 'scripts/lib/cdp-browser.ts'), stub);
  writeFileSync(join(sibling, 'scripts/lib/cdp-browser.ts'), stub);
  const worker = runInSibling(['worker'], {
    QIANDU_TEST_BROWSER: 'missing',
    QIANDU_CHROMIUM_BIN: '',
  });
  expect(worker.status, worker.stderr).toBe(0);
  expect(worker.stderr).toContain('Skipping browser suites');
  expect(worker.steps).not.toContain('p0');
  expect(worker.steps).not.toContain('p3');
  const sharedDir = join(root, '.git', 'qiandu-verify-cache');
  const skippedShared = existsSync(sharedDir)
    ? readdirSync(sharedDir).filter((name) => name.startsWith('passed-full-'))
    : [];
  expect(skippedShared).toEqual([]);

  const full = run(['full'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(full.status, full.stderr).toBe(0);
  expect(full.stdout).not.toContain('Reusing sibling worktree');
  expect(full.steps).toContain('p0');
  expect(full.steps).toContain('p3');
  expect(full.steps).toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
});

it('invalidates the shared cache when an allowlisted environment variable changes', () => {
  const { root, run, git, environment } = harness(false);
  const { runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-allowlist',
  );
  const worker = runInSibling(['worker'], {
    TZ: 'Etc/UTC',
    NODE_OPTIONS: '',
  });
  expect(worker.status, worker.stderr).toBe(0);
  const sharedDir = join(root, '.git', 'qiandu-verify-cache');
  const sharedFullFiles = () =>
    readdirSync(sharedDir).filter((name) => name.startsWith('passed-full-'));
  expect(sharedFullFiles()).toHaveLength(1);

  const withTimezone = run(['full'], {
    TZ: 'UTC',
    NODE_OPTIONS: '',
    ORCA_TERMINAL_HANDLE: 'term_parent',
  });
  expect(withTimezone.status, withTimezone.stderr).toBe(0);
  expect(withTimezone.stdout).not.toContain('Reusing sibling worktree');
  expect(withTimezone.steps).toContain('p0');
  expect(sharedFullFiles()).toHaveLength(2);

  const withNodeOptions = run(['full'], {
    TZ: 'Etc/UTC',
    NODE_OPTIONS: '--max-old-space-size=4096',
    ORCA_TERMINAL_HANDLE: 'term_parent',
  });
  expect(withNodeOptions.status, withNodeOptions.stderr).toBe(0);
  expect(withNodeOptions.stdout).not.toContain('Reusing sibling worktree');
  expect(withNodeOptions.steps).toContain('p0');
  expect(sharedFullFiles()).toHaveLength(3);
});

it('reuses sibling verification cache even when node_modules/.modules.yaml prunedAt timestamps differ', () => {
  const { root, run, git, environment } = harness(false);
  const { sibling, runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-pruned-at',
  );
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  mkdirSync(join(sibling, 'node_modules'), { recursive: true });
  writeFileSync(
    join(sibling, 'node_modules/.modules.yaml'),
    JSON.stringify(
      {
        layoutVersion: 5,
        packageManager: 'pnpm@11.7.0',
        prunedAt: 'Mon, 21 Dec 2026 10:00:00 GMT',
        storeDir: '/store/v11',
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, 'node_modules/.modules.yaml'),
    JSON.stringify(
      {
        storeDir: '/store/v11',
        prunedAt: 'Wed, 16 Dec 2026 13:12:50 GMT',
        packageManager: 'pnpm@11.7.0',
        layoutVersion: 5,
      },
      null,
      2,
    ),
  );

  const worker = runInSibling(['worker']);
  expect(worker.status, worker.stderr).toBe(0);
  const full = run(['full'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(full.status, full.stderr).toBe(0);
  expect(full.stdout).toContain('Reusing sibling worktree full verification');
  expect(full.steps).not.toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );

  // Actual dependency metadata changes still invalidate the cache.
  writeFileSync(
    join(root, 'node_modules/.modules.yaml'),
    JSON.stringify(
      {
        layoutVersion: 5,
        packageManager: 'pnpm@11.8.0',
        prunedAt: 'Wed, 16 Dec 2026 13:12:50 GMT',
        storeDir: '/store/v11',
      },
      null,
      2,
    ),
  );
  const changed = run(['full'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(changed.status, changed.stderr).toBe(0);
  expect(changed.stdout).not.toContain('Reusing sibling worktree');
  expect(changed.steps).toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
});

it('skips heavy code checks for doc-only edits and keeps narrow tests for mixed code+doc edits', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'docs/agents'), { recursive: true });
  mkdirSync(join(root, 'apps/server/src'), { recursive: true });
  writeFileSync(join(root, 'docs/agents/README.md'), '# Guide\n');
  git('add', 'docs/agents/README.md');

  const docCommit = run(['commit']);
  expect(docCommit.status, docCommit.stderr).toBe(0);
  expect(docCommit.stdout).toContain('Doc-only changes; skipping code checks');
  expect(docCommit.steps).toEqual([]);

  const docFast = run(['fast']);
  expect(docFast.status, docFast.stderr).toBe(0);
  expect(docFast.steps).toEqual([
    'pnpm exec prettier --check -- docs/agents/README.md',
  ]);

  // Mixed code + doc stays on narrow related tests instead of full Vitest.
  writeFileSync(join(root, 'apps/server/src/example.ts'), '// server');
  git('add', 'apps/server/src/example.ts');
  const mixed = run(['commit']);
  expect(mixed.status, mixed.stderr).toBe(0);
  expect(mixed.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(mixed.steps.at(-1)).toContain('./apps/server/src/example.ts');
  expect(mixed.steps.at(-1)).not.toContain('docs/agents/README.md');

  // Contract docs map narrowly to p0-contract-parity instead of full Vitest.
  writeFileSync(join(root, 'docs/p0-api-contract.md'), '# Contract\n');
  git('add', 'docs/p0-api-contract.md');
  const contractDoc = run(['commit']);
  expect(contractDoc.status, contractDoc.stderr).toBe(0);
  expect(contractDoc.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(contractDoc.steps.at(-1)).toContain(
    './apps/server/test/p0-contract-parity.test.ts',
  );

  writeFileSync(join(root, 'docs/api-endpoints.md'), '# Endpoints\n');
  git('add', 'docs/api-endpoints.md');
  const endpointsDoc = run(['commit']);
  expect(endpointsDoc.status, endpointsDoc.stderr).toBe(0);
  expect(endpointsDoc.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(endpointsDoc.steps.at(-1)).toContain(
    './apps/server/test/p0-contract-parity.test.ts',
  );
});

it('cleans up its build lease and temporary directory when terminated by SIGTERM', async () => {
  const { root, environment } = harness(false);
  const readyFile = join(root, 'vitest-started');
  const pnpmPath = join(root, 'pnpm');
  const originalPnpm = readFileSync(pnpmPath, 'utf8');
  writeFileSync(
    pnpmPath,
    originalPnpm.replace(
      'if test "$1" = \'exec\' && test "$2" = \'vitest\'; then',
      `if test "$1" = 'exec' && test "$2" = 'vitest'; then
  touch ${JSON.stringify(readyFile)}
  sleep 30`,
    ),
    { mode: 0o700 },
  );

  const child = spawn(process.execPath, ['scripts/verify.ts', 'core'], {
    cwd: root,
    env: {
      ...environment,
      CI: undefined,
      PATH: `${root}:${process.env.PATH}`,
      QIANDU_TMP_ROOT: join(root, 'scratch'),
      QIANDU_CHROMIUM_BIN: join(root, 'chrome'),
    },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 10_000;
  while (!existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(existsSync(readyFile)).toBe(true);
  expect(existsSync(join(root, 'node_modules/.qiandu-check/build'))).toBe(true);

  child.kill('SIGTERM');
  const exitCode = await new Promise<number | null>((resolveExit) => {
    child.once('close', (code) => resolveExit(code));
  });
  expect(exitCode).toBe(143);
  expect(existsSync(join(root, 'node_modules/.qiandu-check/build'))).toBe(
    false,
  );
  expect(readdirSync(join(root, 'scratch'))).toEqual([]);
}, 15_000);

it('keeps apps/desktop edits on narrow tests and builds missing apps dist before Vitest', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/desktop/src'), { recursive: true });
  writeFileSync(join(root, 'apps/desktop/src/portable-paths.ts'), '// desktop');
  git('add', 'apps/desktop/src/portable-paths.ts');

  const desktop = run(['commit']);
  expect(desktop.status, desktop.stderr).toBe(0);
  const serverBuild = desktop.steps.indexOf(
    'pnpm --filter @qiandu/server build',
  );
  const webBuild = desktop.steps.indexOf('pnpm --filter @qiandu/web build');
  const relatedIdx = desktop.steps.findIndex((step) =>
    step.includes('pnpm exec vitest related'),
  );
  expect(serverBuild).toBeGreaterThan(-1);
  expect(webBuild).toBeGreaterThan(serverBuild);
  expect(relatedIdx).toBeGreaterThan(webBuild);
  expect(desktop.steps[relatedIdx]).toContain(
    './apps/desktop/src/portable-paths.ts',
  );

  // Second run reuses already-built apps dist without rebuilding.
  const cached = run(['commit']);
  expect(cached.status, cached.stderr).toBe(0);
  expect(cached.steps).not.toContain('pnpm --filter @qiandu/server build');
  expect(cached.steps).not.toContain('pnpm --filter @qiandu/web build');

  // Packaging scripts also ensure apps dist exists when missing and run narrow packaging tests.
  rmSync(join(root, 'apps/server/dist'), { recursive: true, force: true });
  rmSync(join(root, 'apps/web/dist'), { recursive: true, force: true });
  writeFileSync(join(root, 'scripts/package-win.ts'), '// win pack');
  writeFileSync(join(root, 'scripts/package-win.test.ts'), '// win pack test');
  git('add', 'scripts/package-win.ts', 'scripts/package-win.test.ts');
  const pkg = run(['commit']);
  expect(pkg.status, pkg.stderr).toBe(0);
  expect(pkg.steps).toContain('pnpm --filter @qiandu/server build');
  expect(pkg.steps).toContain('pnpm --filter @qiandu/web build');
  expect(pkg.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(pkg.steps.at(-1)).toContain('./scripts/package-win.test.ts');
});

it('runs prettier --check on changed code files in fast mode and keeps prompt edits narrow', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/server/prompts'), { recursive: true });
  mkdirSync(join(root, 'apps/server/src/cognitive'), { recursive: true });
  writeFileSync(
    join(root, 'apps/server/src/cognitive/prep-prompts.test.ts'),
    '// prompt test',
  );
  writeFileSync(
    join(root, 'apps/server/prompts/prep-questions.v3.md'),
    '# prompt\n',
  );
  git('add', 'apps/server/prompts/prep-questions.v3.md');

  const fastOk = run(['fast']);
  expect(fastOk.status, fastOk.stderr).toBe(0);
  expect(
    fastOk.steps.some((step) =>
      step.includes(
        'pnpm exec prettier --check --ignore-unknown -- apps/server/prompts/prep-questions.v3.md',
      ),
    ),
  ).toBe(true);
  expect(fastOk.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(fastOk.steps.at(-1)).toContain(
    './apps/server/src/cognitive/prep-prompts.test.ts',
  );

  const fastPrettierFail = run(['fast'], { FAIL_PRETTIER: '1' });
  expect(fastPrettierFail.status).not.toBe(0);
  expect(fastPrettierFail.steps.at(-1)).toContain(
    'pnpm exec prettier --check --ignore-unknown --',
  );
});

it('reuses sibling verification receipt when ELECTRON_SKIP_BINARY_DOWNLOAD differs', () => {
  const { root, run, git, environment } = harness(false);
  const { runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-electron-skip',
  );

  const worker = runInSibling(['worker'], {
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
  });
  expect(worker.status, worker.stderr).toBe(0);

  const full = run(['full'], {
    ELECTRON_SKIP_BINARY_DOWNLOAD: undefined,
    ORCA_TERMINAL_HANDLE: 'term_parent',
  });
  expect(full.status, full.stderr).toBe(0);
  expect(full.stdout).toContain('Reusing sibling worktree full verification');
  expect(full.steps).not.toContain(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
  expect(full.steps).not.toContain('p0');
});

it('supports --static in review mode without writing build artifacts', () => {
  const { run } = harness(false);
  expect(run(['build']).status).toBe(0);

  const reviewWithTests = run(['review', '--static', 'subset.test.ts'], {
    QIANDU_CHROMIUM_BIN: undefined,
  });
  expect(reviewWithTests.status, reviewWithTests.stderr).toBe(0);
  expect(reviewWithTests.steps).toEqual([
    'pnpm typecheck:source',
    'pnpm lint',
    'pnpm exec prettier --check .',
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1 subset.test.ts',
  ]);

  const staticOnly = run(['review', '--static'], {
    QIANDU_CHROMIUM_BIN: undefined,
  });
  expect(staticOnly.status, staticOnly.stderr).toBe(0);
  expect(staticOnly.steps).toEqual([
    'pnpm typecheck:source',
    'pnpm lint',
    'pnpm exec prettier --check .',
  ]);

  expect(run(['core', '--static']).status).not.toBe(0);
});

it('sanitizes colon-containing modes for Windows-safe temp directory names', () => {
  const { root, run } = harness();
  const pnpmPath = join(root, 'pnpm');
  const recorded = join(root, 'tmpdirs');
  writeFileSync(recorded, '');
  writeFileSync(
    pnpmPath,
    readFileSync(pnpmPath, 'utf8').replace(
      'echo "pnpm $*" >> steps',
      `echo "pnpm $*" >> steps
if test "$RECORD_TMPDIR" = '1'; then
  basename "$TMPDIR" >> tmpdirs
fi`,
    ),
    { mode: 0o700 },
  );

  const shared = run(['build:shared'], { RECORD_TMPDIR: '1' });
  expect(shared.status, shared.stderr).toBe(0);
  const apps = run(['build:apps'], { RECORD_TMPDIR: '1' });
  expect(apps.status, apps.stderr).toBe(0);

  const dirs = readFileSync(recorded, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  expect(dirs.length).toBeGreaterThanOrEqual(3);
  for (const name of dirs) {
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
  }
  expect(dirs.some((name) => name.startsWith('qiandu-build-shared-'))).toBe(
    true,
  );
  expect(dirs.some((name) => name.startsWith('qiandu-build-apps-'))).toBe(true);
});

it('keeps deleted prompt files narrow and includes new prompt tests', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/server/prompts'), { recursive: true });
  mkdirSync(join(root, 'apps/server/src/cognitive'), { recursive: true });
  mkdirSync(join(root, 'apps/server/src/http'), { recursive: true });
  mkdirSync(join(root, 'apps/web/src/lib'), { recursive: true });
  const oldPrompt = 'apps/server/prompts/old.v1.md';
  const newPrompt = 'apps/server/prompts/old.v2.md';
  writeFileSync(join(root, oldPrompt), '# v1\n');
  for (const testFile of [
    'apps/server/src/cognitive/prompt-registry.test.ts',
    'apps/server/src/cognitive/wave3-prompts.test.ts',
    'apps/server/src/http/section-classification.test.ts',
  ]) {
    writeFileSync(join(root, testFile), '// test\n');
  }
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'add prompt',
  );

  git('rm', oldPrompt);
  mkdirSync(join(root, 'apps/server/prompts'), { recursive: true });
  writeFileSync(join(root, newPrompt), '# v2\n');
  git('add', newPrompt);
  const promptRename = run(['commit']);
  expect(promptRename.status, promptRename.stderr).toBe(0);
  const promptStep = promptRename.steps.at(-1) ?? '';
  expect(promptStep).toContain('pnpm exec vitest related');
  expect(promptStep).toContain(
    './apps/server/src/cognitive/prompt-registry.test.ts',
  );
  expect(promptStep).toContain(
    './apps/server/src/cognitive/wave3-prompts.test.ts',
  );
  expect(promptStep).toContain(
    './apps/server/src/http/section-classification.test.ts',
  );
});

it('acquires and releases the cross-worktree host lock in fast mode unless QIANDU_VERIFY_NO_HOST_LOCK=1', () => {
  const { root, run } = harness(false);
  const lockPath = join(root, '.git', 'qiandu-verify-host.lock');
  const lockObserved = join(root, 'lock-observed');
  const pnpmPath = join(root, 'pnpm');
  writeFileSync(
    pnpmPath,
    readFileSync(pnpmPath, 'utf8').replace(
      'echo "pnpm $*" >> steps',
      `echo "pnpm $*" >> steps
if test "$1" = 'lint'; then
  if test -f "${lockPath}"; then echo "present" > "${lockObserved}"; else echo "absent" > "${lockObserved}"; fi
fi`,
    ),
  );
  writeFileSync(join(root, 'scripts/changed.test.ts'), '// untracked\n');

  const locked = run(['fast'], { QIANDU_VERIFY_NO_HOST_LOCK: undefined });
  expect(locked.status, locked.stderr).toBe(0);
  expect(readFileSync(lockObserved, 'utf8').trim()).toBe('present');
  expect(existsSync(lockPath)).toBe(false);

  const foreignLock = {
    pid: process.pid,
    token: 'foreign-token',
    mode: 'full',
    root: '/sibling-worktree',
    acquiredAt: new Date().toISOString(),
  };
  writeFileSync(lockPath, JSON.stringify(foreignLock));
  const unlocked = run(['fast'], { QIANDU_VERIFY_NO_HOST_LOCK: '1' });
  expect(unlocked.status, unlocked.stderr).toBe(0);
  expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(foreignLock);
  rmSync(lockPath, { force: true });
});

it('emits GitHub Actions error annotations when E2E smoke fails in CI', () => {
  const { root, run } = harness(true);
  expect(run(['build']).status).toBe(0);
  writeFileSync(
    join(root, 'scripts/e2e-p2-smoke.ts'),
    `console.error('\\u001b[31mboom 100%\\u001b[0m\\nsecond line'); process.exit(1);`,
  );
  const failed = run(['review', '--e2e=p2'], { GITHUB_ACTIONS: 'true' });
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain('::error title=verify (review)::');
  expect(failed.stderr).toContain('boom 100%25%0Asecond line');
});

it('reuses local and cross-worktree core/full receipts in fast and commit modes when clean', () => {
  const gateSteps = (steps: string[]) =>
    steps.filter(
      (step) => !step.endsWith('--version') && step !== 'pdftoppm -v',
    );
  const { root, run, git, environment } = harness(false);
  writeFileSync(join(root, 'scripts/changed.test.ts'), '// bad staged\n');
  git('add', 'scripts/changed.test.ts');
  writeFileSync(join(root, 'scripts/changed.test.ts'), '// fixed unstaged\n');

  const core = run(['core']);
  expect(core.status, core.stderr).toBe(0);

  // fast mode matches the working tree receipt directly.
  const fastReused = run(['fast']);
  expect(fastReused.status, fastReused.stderr).toBe(0);
  expect(fastReused.stdout).toContain(
    'Reusing completed core verification for fast',
  );
  expect(gateSteps(fastReused.steps)).toEqual([]);

  // commit mode refuses reuse while unstaged tracked edits exist.
  const commitBlocked = run(['commit']);
  expect(commitBlocked.status, commitBlocked.stderr).toBe(0);
  expect(commitBlocked.stdout).not.toContain('Reusing completed');
  expect(commitBlocked.steps).toContain('pnpm lint');

  // Once staged matches working tree, commit reuses the completed receipt.
  git('add', 'scripts/changed.test.ts');
  const commitReused = run(['commit']);
  expect(commitReused.status, commitReused.stderr).toBe(0);
  expect(commitReused.stdout).toContain(
    'Reusing completed core verification for commit',
  );
  expect(gateSteps(commitReused.steps)).toEqual([]);

  // Cross-worktree shared full receipt reuse works even when env differs.
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'staged change',
  );
  const { sibling, runInSibling } = addSibling(
    root,
    git,
    environment,
    'sibling-fast-reuse',
  );
  const sharedChange = '// shared receipt change\n';
  writeFileSync(join(sibling, 'scripts/changed.test.ts'), sharedChange);
  writeFileSync(join(root, 'scripts/changed.test.ts'), sharedChange);
  git('add', 'scripts/changed.test.ts');

  const siblingWorker = runInSibling(['worker'], {
    ORCA_TERMINAL_HANDLE: 'term_sibling',
  });
  expect(siblingWorker.status, siblingWorker.stderr).toBe(0);
  expect(run(['build']).status).toBe(0);

  const parentFast = run(['fast'], { ORCA_TERMINAL_HANDLE: 'term_parent' });
  expect(parentFast.status, parentFast.stderr).toBe(0);
  expect(parentFast.stdout).toContain(
    'Reusing completed full verification for fast',
  );
  expect(gateSteps(parentFast.steps)).toEqual([]);

  const parentCommit = run(['commit'], {
    ORCA_TERMINAL_HANDLE: 'term_parent',
    HUSKY: '1',
  });
  expect(parentCommit.status, parentCommit.stderr).toBe(0);
  expect(parentCommit.stdout).toContain(
    'Reusing completed full verification for commit',
  );
  expect(gateSteps(parentCommit.steps)).toEqual([]);
});

it('maps shared source and vite.config.ts edits narrowly with appropriate builds', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/web'), { recursive: true });
  writeFileSync(
    join(root, 'apps/web/test/settings-app-version.test.ts'),
    '// version test\n',
  );
  writeFileSync(join(root, 'packages/shared/src/contracts.ts'), '// shared\n');
  git('add', 'packages/shared/src/contracts.ts');

  const shared = run(['commit']);
  expect(shared.status, shared.stderr).toBe(0);
  expect(shared.steps).toContain('pnpm --filter @qiandu/shared build');
  expect(shared.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(shared.steps.at(-1)).toContain('./packages/shared/src/contracts.ts');
  expect(shared.steps.at(-1)).toContain(
    './apps/server/test/p0-contract-parity.test.ts',
  );

  // Reset shared change and test apps/web/vite.config.ts narrow mapping + app dist build.
  git('reset', '--hard', 'HEAD');
  writeFileSync(join(root, 'apps/web/vite.config.ts'), '// vite config\n');
  git('add', 'apps/web/vite.config.ts');

  const vite = run(['commit']);
  expect(vite.status, vite.stderr).toBe(0);
  expect(vite.steps).toContain('pnpm --filter @qiandu/server build');
  expect(vite.steps).toContain('pnpm --filter @qiandu/web build');
  expect(vite.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(vite.steps.at(-1)).toContain(
    './apps/web/test/settings-app-version.test.ts',
  );
});

it('keeps version-only package.json edits narrow and non-version package.json edits broad', () => {
  const { root, run, git } = harness();
  mkdirSync(join(root, 'apps/web/test'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'qiandu',
        version: '0.1.0',
        type: 'module',
        scripts: { test: 'vitest' },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(root, 'apps/web/package.json'),
    JSON.stringify({ name: '@qiandu/web', version: '0.1.0' }, null, 2) + '\n',
  );
  for (const testFile of [
    'scripts/bump-version.test.ts',
    'scripts/architecture-gate.test.ts',
    'scripts/package-win.test.ts',
    'scripts/verify-win-zip.test.ts',
    'apps/web/test/settings-app-version.test.ts',
  ]) {
    writeFileSync(join(root, testFile), '// test\n');
  }
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'add manifests and version tests',
  );

  // Version-only edit in commit mode stays narrow and builds app dist.
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'qiandu',
        version: '0.2.0',
        type: 'module',
        scripts: { test: 'vitest' },
      },
      null,
      2,
    ) + '\n',
  );
  git('add', 'package.json');
  const versionCommit = run(['commit']);
  expect(versionCommit.status, versionCommit.stderr).toBe(0);
  expect(versionCommit.steps).toContain('pnpm --filter @qiandu/server build');
  expect(versionCommit.steps).toContain('pnpm --filter @qiandu/web build');
  const commitRelated = versionCommit.steps.at(-1) ?? '';
  expect(commitRelated).toContain('pnpm exec vitest related');
  for (const testFile of [
    './scripts/bump-version.test.ts',
    './scripts/architecture-gate.test.ts',
    './scripts/package-win.test.ts',
    './scripts/verify-win-zip.test.ts',
    './apps/web/test/settings-app-version.test.ts',
  ]) {
    expect(commitRelated).toContain(testFile);
  }

  // Version-only edit in fast mode (unstaged) on workspace package.json also stays narrow.
  writeFileSync(
    join(root, 'apps/web/package.json'),
    JSON.stringify({ name: '@qiandu/web', version: '0.2.0' }, null, 2) + '\n',
  );
  const versionFast = run(['fast']);
  expect(versionFast.status, versionFast.stderr).toBe(0);
  expect(versionFast.steps.at(-1)).toContain('pnpm exec vitest related');
  expect(versionFast.steps.at(-1)).toContain(
    './apps/web/test/settings-app-version.test.ts',
  );

  // Non-version edit (e.g., scripts or dependencies) stays broad and runs full Vitest.
  git('reset', '--hard', 'HEAD');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'qiandu',
        version: '0.1.0',
        type: 'module',
        scripts: { test: 'vitest run' },
      },
      null,
      2,
    ) + '\n',
  );
  git('add', 'package.json');
  const broad = run(['commit']);
  expect(broad.status, broad.stderr).toBe(0);
  expect(broad.steps.at(-1)).toBe(
    'pnpm exec vitest run --no-cache --no-fsModuleCache --maxWorkers=1',
  );
});
