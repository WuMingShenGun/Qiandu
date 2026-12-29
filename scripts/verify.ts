import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import {
  buildArtifacts,
  digest,
  verificationInputs,
  verifyArtifacts,
} from './lib/build-fingerprint.ts';
import { detectChromiumBinary } from './lib/cdp-browser.ts';
import {
  acquireHostVerifyLock,
  formatGitHubErrorAnnotation,
  isRecord,
  resolveGitCommonDir,
  VerifyCommandError,
  type HostVerifyLockHandle,
} from './lib/verify-helpers.ts';

const suites = ['p0', 'p1', 'p2', 'p3'];

interface VitestCounts {
  readonly files: number;
  readonly tests: number;
}

interface VerifySummary {
  readonly mode: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly vitest: VitestCounts;
  readonly browserSuites: readonly string[];
}

interface PassedReceipt {
  readonly key: string;
  readonly artifacts: string;
  readonly summary: VerifySummary;
}
const root = resolve(import.meta.dirname, '..');
const [rawMode, ...args] = process.argv.slice(2);
const mode = rawMode ?? '';
const review = mode === 'review';
const browserOnly = mode === 'browser';
const fast = mode === 'fast' || mode === 'commit';
const buildOnly =
  mode === 'build' || mode === 'build:shared' || mode === 'build:apps';
const writing = !review && !browserOnly;
const requested = args
  .filter((arg) => arg.startsWith('--e2e='))
  .map((arg) => arg.slice(6));
const withStatic = review && args.includes('--static');
const files = args.filter(
  (arg) => !arg.startsWith('--e2e=') && !(review && arg === '--static'),
);
if (
  (!buildOnly &&
    !fast &&
    !review &&
    !browserOnly &&
    mode !== 'core' &&
    mode !== 'worker' &&
    mode !== 'full') ||
  (review ? !args.length : args.length > 0) ||
  requested.some((suite) => !suites.includes(suite)) ||
  files.some(
    (file) =>
      file.startsWith('-') ||
      !file.endsWith('.test.ts') ||
      !existsSync(resolve(root, file)),
  )
) {
  throw new Error(
    'Use pnpm check[:fast|:worker|:full|:browser] or pnpm check:review [--static] [file.test.ts] [--e2e=p0|p1|p2|p3]',
  );
}

// Colons in modes like build:shared are illegal in Windows NTFS filenames.
const safeMode = mode.replace(/[^a-z0-9_-]/gi, '-');
const temporary = mkdtempSync(
  resolve(process.env.QIANDU_TMP_ROOT || homedir(), 'qiandu-' + safeMode + '-'),
);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  TMPDIR: temporary,
  TEMP: temporary,
  TMP: temporary,
  VITEST_MAX_WORKERS: '1',
};
delete env.QIANDU_RUN_REAL_ACP_P2;
const locks = resolve(root, 'node_modules', '.qiandu-check');
const lease = resolve(locks, writing ? 'build' : 'read-' + process.pid);

function needsPnpmShell(command: string) {
  // Windows exposes pnpm as a .cmd shim, which Node only resolves via shell.
  return process.platform === 'win32' && command === 'pnpm';
}

function capturedCommandOutput(
  command: string,
  result: { stdout: string; stderr: string },
): string {
  return result.stdout + (command === 'pdftoppm' ? result.stderr : '');
}

function execute(command: string, params: string[], capture: boolean) {
  console.info('[verify]', command, ...params);
  const result = spawnSync(command, params, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
    maxBuffer: 16 * 1024 * 1024,
    shell: needsPnpmShell(command),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      command +
        ' failed (' +
        (result.signal ?? result.status) +
        ')' +
        (result.stderr ? '\n' + result.stderr : ''),
    );
  }
  return capture ? capturedCommandOutput(command, result) : '';
}

function run(command: string, ...params: string[]) {
  execute(command, params, false);
}

function capture(command: string, ...params: string[]) {
  return execute(command, params, true);
}

function tryCapture(command: string, ...params: string[]): string | undefined {
  const result = spawnSync(command, params, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 16 * 1024 * 1024,
    shell: needsPnpmShell(command),
  });
  if (result.error || result.status !== 0) return undefined;
  return capturedCommandOutput(command, result);
}

let activeChild: ChildProcess | null = null;

function killChildGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct kill when process group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already-exited child.
  }
}

function runTee(command: string, params: string[]): Promise<string> {
  console.info('[verify]', command, ...params);
  return new Promise<string>((resolveRun, rejectRun) => {
    const child = spawn(command, params, {
      cwd: root,
      env,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: needsPnpmShell(command),
      detached: process.platform !== 'win32',
    });
    activeChild = child;
    let output = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      process.stdout.write(chunk);
      output += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      process.stderr.write(chunk);
      output += chunk.toString();
    });
    child.once('error', (error) => {
      if (activeChild === child) activeChild = null;
      rejectRun(error);
    });
    child.once('close', (code, signal) => {
      if (activeChild === child) activeChild = null;
      if (code !== 0) {
        rejectRun(
          new VerifyCommandError(
            command + ' failed (' + (signal ?? code) + ')',
            output,
          ),
        );
        return;
      }
      resolveRun(output);
    });
  });
}

function summaryCount(output: string, label: string): number {
  const pattern = new RegExp(`^\\s*${label}\\s+.*\\((\\d+)\\)\\s*$`, 'gm');
  let count = 0;
  for (const match of output.matchAll(pattern)) {
    const matchValue = match[1];
    if (matchValue !== undefined) count = Number(matchValue);
  }
  return count;
}

function parseVitestSummary(output: string): VitestCounts {
  const plain = stripVTControlCharacters(output);
  return {
    files: summaryCount(plain, 'Test Files'),
    tests: summaryCount(plain, 'Tests'),
  };
}

const vitestOptions = ['--no-cache', '--no-fsModuleCache', '--maxWorkers=1'];

async function vitest(...filters: string[]): Promise<string> {
  return runTee('pnpm', [
    'exec',
    'vitest',
    'run',
    ...vitestOptions,
    ...filters,
  ]);
}

const DOC_ONLY_PATH =
  /^(?:docs\/(?:agents|adr)\/.+\.md|(?:CODING_STANDARDS|GLOSSARY|README)\.md)$/;
const API_CONTRACT_DOC_PATH = /^docs\/(?:p0-api-contract|api-endpoints)\.md$/;
const SERVER_PROMPT_PATH = /^apps\/server\/prompts\/.+\.md$/;
const SHARED_SRC_PATH = /^packages\/shared\/src\/.+\.ts$/;
const WEB_VITE_CONFIG_PATH = 'apps/web/vite.config.ts';
const PACKAGE_JSON_PATH = /^(?:(?:apps|packages)\/[^/]+\/)?package\.json$/;
const PACKAGE_JSON_VERSION_LINE = /^[+-]\s*"version"\s*:\s*"[^"]+"\s*,?\s*$/;
const WIN_PACKAGING_PATH =
  /^(?:scripts\/(?:package-win|verify-win-zip|fetch-win-poppler)\.ts|scripts\/lib\/(?:win-package|win-poppler|verify-win-zip|zip-archive)\.ts|\.github\/workflows\/release-windows\.yml)$/;
const VERSION_SYNC_SCRIPT_PATH =
  /^(?:scripts\/bump-version\.ts|scripts\/lib\/version-sync\.ts)$/;

const SERVER_PROMPT_TESTS = [
  'apps/server/src/cognitive/prep-prompts.test.ts',
  'apps/server/src/cognitive/prep-pipeline.checkpoint.test.ts',
  'apps/server/src/cognitive/prompt-registry.test.ts',
  'apps/server/src/cognitive/wave3-prompts.test.ts',
  'apps/server/src/http/cognitive-prep.test.ts',
  'apps/server/src/http/cognitive-checkpoint.test.ts',
  'apps/server/src/http/cognitive-post.test.ts',
  'apps/server/src/http/review-session.test.ts',
  'apps/server/src/http/section-classification.test.ts',
] as const;

const API_CONTRACT_DOC_TESTS = [
  'apps/server/test/p0-contract-parity.test.ts',
] as const;

const WIN_PACKAGING_TESTS = [
  'scripts/package-win.test.ts',
  'scripts/verify-win-zip.test.ts',
] as const;

const VERSION_SYNC_TESTS = [
  'scripts/bump-version.test.ts',
  'scripts/architecture-gate.test.ts',
] as const;

const WEB_VERSION_TESTS = [
  'apps/web/test/settings-app-version.test.ts',
] as const;

function stripTopLevelVersion(record: Record<string, unknown>) {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'version') rest[key] = value;
  }
  return rest;
}

function isVersionOnlyPackageJson(path: string): boolean {
  if (!PACKAGE_JSON_PATH.test(path) || !existsSync(resolve(root, path))) {
    return false;
  }
  const diffArgs =
    mode === 'commit'
      ? [
          'diff',
          '--cached',
          '--unified=0',
          '--no-renames',
          '--no-color',
          '--',
          path,
        ]
      : [
          'diff',
          'HEAD',
          '--unified=0',
          '--no-renames',
          '--no-color',
          '--',
          path,
        ];
  const diffOutput = tryCapture('git', ...diffArgs);
  if (!diffOutput) return false;
  const changedLines = diffOutput
    .split(/\r?\n/)
    .filter(
      (line) =>
        (line.startsWith('+') && !line.startsWith('+++')) ||
        (line.startsWith('-') && !line.startsWith('---')),
    );
  const removed = changedLines.filter((line) => line.startsWith('-'));
  const added = changedLines.filter((line) => line.startsWith('+'));
  if (removed.length !== 1 || added.length !== 1) return false;
  if (!changedLines.every((line) => PACKAGE_JSON_VERSION_LINE.test(line))) {
    return false;
  }
  const beforeRaw = tryCapture('git', 'show', `HEAD:${path}`);
  const afterRaw =
    mode === 'commit'
      ? tryCapture('git', 'show', `:${path}`)
      : readFileSync(resolve(root, path), 'utf8');
  if (beforeRaw === undefined || afterRaw === undefined) return false;
  try {
    const beforeParsed: unknown = JSON.parse(beforeRaw);
    const afterParsed: unknown = JSON.parse(afterRaw);
    if (!isRecord(beforeParsed) || !isRecord(afterParsed)) return false;
    if (
      typeof beforeParsed.version !== 'string' ||
      typeof afterParsed.version !== 'string' ||
      beforeParsed.version === afterParsed.version
    ) {
      return false;
    }
    return isDeepStrictEqual(
      stripTopLevelVersion(beforeParsed),
      stripTopLevelVersion(afterParsed),
    );
  } catch {
    return false;
  }
}

function isNarrowPath(
  path: string,
  versionOnlyPackageJsons: ReadonlySet<string>,
): boolean {
  // Prompt renames delete old *.vN.md while adding *.v(N+1).md; keep them narrow.
  if (SERVER_PROMPT_PATH.test(path)) {
    return true;
  }
  if (!existsSync(resolve(root, path))) {
    return false;
  }
  if (
    /^(?:apps\/(?:server|web|desktop)\/(?:src|test)\/|scripts\/).*\.(?:ts|tsx)$/.test(
      path,
    ) &&
    (!path.startsWith('scripts/') || path.endsWith('.test.ts'))
  ) {
    return true;
  }
  return (
    API_CONTRACT_DOC_PATH.test(path) ||
    SHARED_SRC_PATH.test(path) ||
    path === WEB_VITE_CONFIG_PATH ||
    versionOnlyPackageJsons.has(path) ||
    WIN_PACKAGING_PATH.test(path) ||
    VERSION_SYNC_SCRIPT_PATH.test(path)
  );
}

function readSharedReceipt(
  file: string,
): (PassedReceipt & { readonly worktree: string }) | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (
      isRecord(parsed) &&
      typeof parsed.key === 'string' &&
      typeof parsed.artifacts === 'string' &&
      typeof parsed.worktree === 'string' &&
      isVerifySummary(parsed.summary)
    ) {
      return {
        key: parsed.key,
        artifacts: parsed.artifacts,
        worktree: parsed.worktree,
        summary: parsed.summary,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function tryReuseCompletedForQuickChecks(): string | undefined {
  if (process.env.CI) return undefined;
  if (
    mode === 'commit' &&
    capture('git', 'diff', '--no-renames', '--name-only', '-z', '--').length > 0
  ) {
    return undefined;
  }
  const sharedDir = sharedCacheDir();
  let sharedNames: string[] = [];
  if (sharedDir && existsSync(sharedDir)) {
    try {
      sharedNames = readdirSync(sharedDir);
    } catch {
      sharedNames = [];
    }
  }
  const candidates = (['full', 'core'] as const).filter((tier) => {
    const localFile = resolve(locks, `passed-${tier}.json`);
    return (
      existsSync(localFile) ||
      sharedNames.some((name) => name.startsWith(`passed-${tier}-`))
    );
  });
  if (!candidates.length) return undefined;

  let currentArtifacts: string;
  try {
    currentArtifacts = verifyArtifacts(true);
  } catch {
    return undefined;
  }
  const source = verificationInputs();
  const pnpmVersion = capture('pnpm', '--version');

  for (const tier of candidates) {
    const selected = tier === 'full' ? suites : [];
    const toolVersions: string[] = [];
    if (tier === 'full') {
      let chromiumBin: string;
      try {
        chromiumBin = detectChromiumBinary();
      } catch {
        continue;
      }
      const chromeVersion = tryCapture(chromiumBin, '--version');
      const pdftoppmVersion = tryCapture('pdftoppm', '-v');
      if (chromeVersion === undefined || pdftoppmVersion === undefined) {
        continue;
      }
      toolVersions.push(chromiumBin, chromeVersion, pdftoppmVersion);
    } else if (env.QIANDU_CHROMIUM_BIN) {
      const chromeVersion = tryCapture(env.QIANDU_CHROMIUM_BIN, '--version');
      if (chromeVersion === undefined) continue;
      toolVersions.push(env.QIANDU_CHROMIUM_BIN, chromeVersion);
    }
    const toolsForKey = [...toolVersions, pnpmVersion];
    const localFile = resolve(locks, `passed-${tier}.json`);
    if (existsSync(localFile)) {
      const localKey = cacheKey(tier, source, toolsForKey, selected, false);
      const localReceipt = readPassedReceipt(localFile);
      if (
        localReceipt &&
        localReceipt.key === localKey &&
        localReceipt.artifacts === currentArtifacts &&
        localReceipt.summary.mode === tier &&
        verificationInputs() === source
      ) {
        return tier;
      }
    }
    if (sharedDir) {
      const sharedKey = cacheKey(tier, source, toolsForKey, selected, true);
      const sharedFile = resolve(
        sharedDir,
        `passed-${tier}-${sharedKey.slice(0, 16)}.json`,
      );
      if (existsSync(sharedFile)) {
        const sharedReceipt = readSharedReceipt(sharedFile);
        if (
          sharedReceipt &&
          sharedReceipt.key === sharedKey &&
          sharedReceipt.artifacts === currentArtifacts &&
          sharedReceipt.summary.mode === tier &&
          verificationInputs() === source
        ) {
          return tier;
        }
      }
    }
  }
  return undefined;
}

async function quickChecks() {
  const staged = capture(
    'git',
    'diff',
    '--cached',
    '--no-renames',
    '--name-only',
    '-z',
    '--',
  );
  const working =
    mode === 'fast'
      ? capture('git', 'diff', '--no-renames', '--name-only', '-z', '--') +
        capture('git', 'ls-files', '--others', '--exclude-standard', '-z', '--')
      : '';
  const paths = [...new Set((staged + working).split('\0').filter(Boolean))];
  if (!paths.length) {
    console.info('[verify] No changed files for fast verification');
    return;
  }
  const reusedTier = tryReuseCompletedForQuickChecks();
  if (reusedTier) {
    console.info(
      `[verify] Reusing completed ${reusedTier} verification for ${mode}`,
    );
    return;
  }
  const existingPaths = paths.filter((path) => existsSync(resolve(root, path)));
  const codePaths = paths.filter(
    (path) => !(DOC_ONLY_PATH.test(path) && existsSync(resolve(root, path))),
  );
  if (!codePaths.length) {
    if (mode === 'fast') {
      run('pnpm', 'exec', 'prettier', '--check', '--', ...paths);
    }
    console.info('[verify] Doc-only changes; skipping code checks');
    return;
  }
  const versionOnlyPackageJsons = new Set(
    codePaths.filter((path) => isVersionOnlyPackageJson(path)),
  );
  // Vitest only follows module dependencies. Broad inputs, deletions, and
  // fixtures read from disk require a full test run unless mapped below.
  const narrow = codePaths.every((path) =>
    isNarrowPath(path, versionOnlyPackageJsons),
  );
  const needsAppDist = codePaths.some(
    (path) =>
      path.startsWith('apps/desktop/') ||
      path === WEB_VITE_CONFIG_PATH ||
      versionOnlyPackageJsons.has(path) ||
      WIN_PACKAGING_PATH.test(path) ||
      /^scripts\/(?:package-win|lib\/win-)/.test(path),
  );
  try {
    verifyArtifacts(false);
  } catch {
    buildArtifacts(false, run);
  }
  const shared = verifyArtifacts(false);
  run('pnpm', 'typecheck:source');
  run('pnpm', 'lint');
  if (mode === 'fast' && existingPaths.length > 0) {
    run(
      'pnpm',
      'exec',
      'prettier',
      '--check',
      '--ignore-unknown',
      '--',
      ...existingPaths,
    );
  }
  if (needsAppDist) {
    try {
      verifyArtifacts(true);
    } catch {
      buildArtifacts(true, run);
    }
  }
  if (narrow) {
    runRelatedTests(codePaths, versionOnlyPackageJsons);
  } else {
    await vitest();
  }
  if (verifyArtifacts(false) !== shared) {
    throw new Error(
      'Shared artifacts changed during fast verification. Run again.',
    );
  }
}

function addExistingTests(target: Set<string>, candidates: readonly string[]) {
  for (const candidate of candidates) {
    if (existsSync(resolve(root, candidate))) {
      target.add(candidate);
    }
  }
}

function runRelatedTests(
  paths: string[],
  versionOnlyPackageJsons: ReadonlySet<string>,
) {
  const related = new Set<string>();
  let touchedPrompt = false;
  let touchedApiContractDoc = false;
  let touchedSharedSrc = false;
  let touchedWebViteConfig = false;
  let touchedVersionOnlyPackage = false;
  let touchedWinPackaging = false;
  let touchedVersionSync = false;
  for (const path of paths) {
    if (SERVER_PROMPT_PATH.test(path)) {
      touchedPrompt = true;
    } else if (API_CONTRACT_DOC_PATH.test(path)) {
      touchedApiContractDoc = true;
    } else if (SHARED_SRC_PATH.test(path)) {
      touchedSharedSrc = true;
      related.add(path);
    } else if (path === WEB_VITE_CONFIG_PATH) {
      touchedWebViteConfig = true;
    } else if (versionOnlyPackageJsons.has(path)) {
      touchedVersionOnlyPackage = true;
    } else if (WIN_PACKAGING_PATH.test(path)) {
      touchedWinPackaging = true;
    } else if (VERSION_SYNC_SCRIPT_PATH.test(path)) {
      touchedVersionSync = true;
    } else {
      related.add(path);
    }
  }
  if (touchedPrompt) {
    addExistingTests(related, SERVER_PROMPT_TESTS);
  }
  if (touchedApiContractDoc || touchedSharedSrc) {
    addExistingTests(related, API_CONTRACT_DOC_TESTS);
  }
  if (touchedWebViteConfig) {
    addExistingTests(related, WEB_VERSION_TESTS);
  }
  if (touchedVersionOnlyPackage) {
    addExistingTests(related, VERSION_SYNC_TESTS);
    addExistingTests(related, WIN_PACKAGING_TESTS);
    addExistingTests(related, WEB_VERSION_TESTS);
  }
  if (touchedWinPackaging) {
    addExistingTests(related, WIN_PACKAGING_TESTS);
  }
  if (touchedVersionSync) {
    addExistingTests(related, VERSION_SYNC_TESTS);
  }
  if (paths.some((path) => path.startsWith('apps/'))) {
    // Server integration suites load app modules via Vite or scan source files
    // directly, so Vitest's import graph cannot see every dependency. Keep
    // those lightweight suites in pre-commit; Chromium web suites are heavy
    // and only run here when they are directly modified.
    const dir = 'apps/server/test';
    if (existsSync(resolve(root, dir))) {
      for (const name of readdirSync(resolve(root, dir))) {
        if (name.endsWith('.test.ts')) related.add(dir + '/' + name);
      }
    }
  }
  if (related.size === 0) {
    console.info('[verify] No mapped related tests exist for narrow paths');
    return;
  }
  run(
    'pnpm',
    'exec',
    'vitest',
    'related',
    ...[...related].map((path) => './' + path),
    '--run',
    ...vitestOptions,
    '--passWithNoTests',
  );
}

const SHARED_ENV_ALLOWLIST = new Set([
  'NODE_OPTIONS',
  'NODE_ENV',
  'CI',
  'TZ',
  'LANG',
  'LC_ALL',
  'VITEST_MAX_WORKERS',
]);

const EPHEMERAL_SHARED_QIANDU_ENV = new Set([
  'QIANDU_TMP_ROOT',
  'QIANDU_CHROMIUM_BIN',
]);

function isSharedEnvKey(name: string) {
  return (
    SHARED_ENV_ALLOWLIST.has(name) ||
    (name.startsWith('QIANDU_') && !EPHEMERAL_SHARED_QIANDU_ENV.has(name))
  );
}

function sharedCacheDir(): string | undefined {
  const common = resolveGitCommonDir(root);
  return common ? resolve(common, 'qiandu-verify-cache') : undefined;
}

function installationFingerprint(file: string): string | null {
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, 'utf8');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const normalized = Object.fromEntries(
        Object.entries(parsed)
          .filter(([name]) => name !== 'prunedAt')
          .sort(([a], [b]) => a.localeCompare(b)),
      );
      return digest(JSON.stringify(normalized));
    }
  } catch {
    // Non-JSON YAML metadata: strip the per-install prunedAt timestamp line.
  }
  return digest(raw.replace(/^[\t ]*prunedAt:.*(?:\r?\n|$)/gm, ''));
}

function cacheKey(
  tier: string,
  source: string,
  tools: string[],
  selected: string[],
  crossWorktree: boolean,
) {
  // Cross-worktree receipts hash only behavior-affecting variables so agent
  // and terminal session differences never prevent sibling reuse.
  const environment = Object.entries(process.env)
    .filter(([name]) => (crossWorktree ? isSharedEnvKey(name) : true))
    .sort(([a], [b]) => a.localeCompare(b));
  const installation = resolve(root, 'node_modules/.modules.yaml');
  return digest(
    JSON.stringify([
      tier,
      source,
      tools,
      selected,
      environment,
      process.version,
      process.platform,
      process.arch,
      installationFingerprint(installation),
    ]),
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isVerifySummary(value: unknown): value is VerifySummary {
  if (!isRecord(value)) return false;
  const { vitest } = value;
  if (!isRecord(vitest)) return false;
  return (
    typeof value.mode === 'string' &&
    typeof value.completedAt === 'string' &&
    !Number.isNaN(Date.parse(value.completedAt)) &&
    typeof value.durationMs === 'number' &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0 &&
    isCount(vitest.files) &&
    isCount(vitest.tests) &&
    Array.isArray(value.browserSuites) &&
    value.browserSuites.every((suite: unknown) => typeof suite === 'string')
  );
}

function isPassedReceipt(value: unknown): value is PassedReceipt {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.artifacts === 'string' &&
    isVerifySummary(value.summary)
  );
}

function readPassedReceipt(file: string): PassedReceipt | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return isPassedReceipt(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writePassedReceipt(file: string, receipt: PassedReceipt) {
  const pending = file + '.tmp';
  writeFileSync(pending, JSON.stringify(receipt));
  renameSync(pending, file);
}

async function verify() {
  if (buildOnly) {
    if (mode !== 'build:apps') buildArtifacts(false, run);
    if (mode !== 'build:shared') buildArtifacts(true, run);
    return;
  }
  if (fast) {
    await quickChecks();
    return;
  }
  const startedAt = Date.now();
  let vitestCounts: VitestCounts | undefined;

  let selected =
    browserOnly || mode === 'worker' || mode === 'full' ? suites : requested;
  if (selected.length || process.env.CI) {
    try {
      env.QIANDU_CHROMIUM_BIN = detectChromiumBinary();
    } catch (error) {
      if (
        mode !== 'worker' ||
        process.env.CI ||
        process.env.QIANDU_CHROMIUM_BIN
      )
        throw error;
      console.warn(
        '[verify] Local worker has no browser. Skipping browser suites.',
      );
      selected = [];
    }
  }
  const toolVersions = [];
  if (env.QIANDU_CHROMIUM_BIN)
    toolVersions.push(
      env.QIANDU_CHROMIUM_BIN,
      capture(env.QIANDU_CHROMIUM_BIN, '--version'),
    );
  if (selected.length) toolVersions.push(capture('pdftoppm', '-v'));

  // A worker run that executed all four browser suites proves the same tier
  // as full verification, so siblings can reuse its shared receipt.
  const sharedTier =
    mode === 'worker' && suites.every((suite) => selected.includes(suite))
      ? 'full'
      : mode;
  const source = verificationInputs();
  const allArtifacts = writing || selected.length > 0;
  const cache = resolve(locks, 'passed-' + safeMode + '.json');
  const cacheable =
    writing && !process.env.CI && (mode !== 'worker' || selected.length);
  const toolsForKey = cacheable
    ? [...toolVersions, capture('pnpm', '--version')]
    : [];
  const key = cacheable
    ? cacheKey(mode, source, toolsForKey, selected, false)
    : undefined;
  const sharedKey = cacheable
    ? cacheKey(sharedTier, source, toolsForKey, selected, true)
    : undefined;
  const sharedDir = cacheable ? sharedCacheDir() : undefined;
  const sharedFile =
    sharedDir && sharedKey
      ? resolve(
          sharedDir,
          `passed-${sharedTier}-${sharedKey.slice(0, 16)}.json`,
        )
      : undefined;
  if (key && existsSync(cache)) {
    let current: string | undefined;
    try {
      current = verifyArtifacts(true);
    } catch {
      // Stale or missing artifacts need a rebuild.
    }
    // Legacy [key, artifacts] arrays and malformed receipts fail validation,
    // are removed below, and are rewritten as structured receipts after rerun.
    const receipt = readPassedReceipt(cache);
    if (
      current &&
      receipt &&
      receipt.key === key &&
      receipt.artifacts === current &&
      receipt.summary.mode === mode &&
      verificationInputs() === source
    ) {
      console.info(
        '[verify] Reusing completed ' +
          mode +
          ' verification for matching inputs and artifacts',
      );
      return;
    }
    rmSync(cache);
  }

  if (key && sharedKey && sharedFile && existsSync(sharedFile)) {
    let receipt: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(sharedFile, 'utf8'));
      if (isRecord(parsed)) receipt = parsed;
    } catch {
      // Corrupt shared receipt; fall back to full verification.
    }
    const sharedSummary =
      receipt && isVerifySummary(receipt.summary) ? receipt.summary : undefined;
    if (
      receipt &&
      sharedSummary &&
      receipt.key === sharedKey &&
      sharedSummary.mode === sharedTier &&
      typeof receipt.worktree === 'string' &&
      receipt.worktree !== root
    ) {
      console.info(
        '[verify] Reusing sibling worktree ' +
          sharedTier +
          ' verification; ensuring local artifacts',
      );
      let current: string | undefined;
      try {
        current = verifyArtifacts(true);
      } catch {
        buildArtifacts(false, run);
        buildArtifacts(true, run);
        current = verifyArtifacts(true);
      }
      if (verificationInputs() !== source) {
        throw new Error(
          'Verification inputs changed during artifact rebuild. Run again.',
        );
      }
      if (current === undefined) {
        throw new Error('Unable to verify local artifacts.');
      }
      const summary: VerifySummary = { ...sharedSummary, mode };
      writePassedReceipt(cache, { key, artifacts: current, summary });
      return;
    }
  }

  const initialArtifacts = writing ? undefined : verifyArtifacts(allArtifacts);
  if (writing) {
    buildArtifacts(false, run);
    run('pnpm', 'typecheck:source');
    run('pnpm', 'lint');
    run('pnpm', 'exec', 'prettier', '--check', '.');
    // Tests (desktop coordinator, portable packaging) consume compiled server
    // and web artifacts, so build both apps and gate them before Vitest.
    buildArtifacts(true, run);
  } else if (withStatic) {
    run('pnpm', 'typecheck:source');
    run('pnpm', 'lint');
    run('pnpm', 'exec', 'prettier', '--check', '.');
  }
  const sharedBeforeTests = verifyArtifacts(false);
  if (!browserOnly && (!review || files.length)) {
    vitestCounts = parseVitestSummary(await vitest(...files));
  }
  if (verifyArtifacts(false) !== sharedBeforeTests) {
    throw new Error('Shared artifacts changed during tests. Run again.');
  }
  const testedArtifacts = verifyArtifacts(allArtifacts);
  for (const suite of selected)
    await runTee(process.execPath, ['scripts/e2e-' + suite + '-smoke.ts']);
  if (
    verificationInputs() !== source ||
    verifyArtifacts(allArtifacts) !== testedArtifacts ||
    (initialArtifacts !== undefined && initialArtifacts !== testedArtifacts)
  ) {
    throw new Error(
      'Verification inputs or artifacts changed during verification. Run again.',
    );
  }
  if (key) {
    const summary: VerifySummary = {
      mode,
      completedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedAt),
      vitest: vitestCounts ?? { files: 0, tests: 0 },
      browserSuites: [...selected],
    };
    writePassedReceipt(cache, { key, artifacts: testedArtifacts, summary });
    if (sharedDir && sharedKey && sharedFile) {
      mkdirSync(sharedDir, { recursive: true });
      const sharedPending = sharedFile + '.' + process.pid + '.tmp';
      writeFileSync(
        sharedPending,
        JSON.stringify({
          key: sharedKey,
          worktree: root,
          artifacts: testedArtifacts,
          summary: { ...summary, mode: sharedTier },
        }),
      );
      renameSync(sharedPending, sharedFile);
    }
  }
}

async function main() {
  let acquired = false;
  let hostLock: HostVerifyLockHandle | null = null;
  let cleaned = false;
  let terminating = false;
  const lockAbort = new AbortController();

  const cleanupResources = () => {
    if (cleaned) return;
    cleaned = true;
    if (acquired) {
      acquired = false;
      try {
        rmSync(lease, { force: true });
      } catch {
        // Best-effort lease cleanup; never skip hostLock.release().
      }
    }
    try {
      rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best-effort temp cleanup (e.g., Windows EBUSY/EPERM); never skip hostLock.release().
    }
    if (hostLock) {
      hostLock.release();
      hostLock = null;
    }
  };

  const waitForProcessGroupExit = (child: ChildProcess, onDone: () => void) => {
    if (process.platform === 'win32' || typeof child.pid !== 'number') {
      onDone();
      return;
    }
    const pid = child.pid;
    const deadline = Date.now() + 500;
    const poll = () => {
      try {
        process.kill(-pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          onDone();
          return;
        }
      }
      if (Date.now() >= deadline) {
        onDone();
        return;
      }
      const waitTimer = setTimeout(poll, 25);
      waitTimer.unref();
    };
    poll();
  };

  const handleSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    if (terminating) return;
    terminating = true;
    lockAbort.abort();
    const code = signal === 'SIGINT' ? 130 : 143;
    const child = activeChild;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanupResources();
      process.exit(code);
    };
    if (child && child.exitCode === null && child.signalCode === null) {
      killChildGroup(child, signal);
      const onClose = () => {
        clearTimeout(timer);
        finish();
      };
      const timer = setTimeout(() => {
        child.off('close', onClose);
        killChildGroup(child, 'SIGKILL');
        waitForProcessGroupExit(child, finish);
      }, 1500);
      timer.unref();
      child.once('close', onClose);
      return;
    }
    finish();
  };

  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    const needsHostLock =
      (fast || mode === 'core' || mode === 'worker' || mode === 'full') &&
      !process.env.CI &&
      process.env.QIANDU_VERIFY_NO_HOST_LOCK !== '1';
    if (needsHostLock) {
      hostLock = await acquireHostVerifyLock({
        root,
        mode,
        signal: lockAbort.signal,
      });
    }
    mkdirSync(locks, { recursive: true });
    try {
      writeFileSync(lease, process.pid + '\n', { flag: 'wx' });
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error('Concurrent verification. Inspect ' + locks, {
        cause: error,
      });
    }
    if (
      writing
        ? readdirSync(locks).some((name) => name.startsWith('read-'))
        : existsSync(resolve(locks, 'build'))
    ) {
      throw new Error(
        'Concurrent verification would rebuild shared artifacts. Inspect ' +
          locks,
      );
    }
    await verify();
    console.info('[verify] ' + mode + ' passed');
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.error(formatGitHubErrorAnnotation(mode, error));
    }
    throw error;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    cleanupResources();
  }
}

await main();
