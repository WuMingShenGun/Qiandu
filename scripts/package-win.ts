import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripQianduEnv } from './lib/child-env.ts';
import {
  assertReleaseTagMatchesVersion,
  findPackagedZip,
  readDesktopPackageVersion,
  stageWindowsResources,
  verifyUpdateManifest,
  writeSha256Sums,
  writeUpdateManifest,
} from './lib/win-package.ts';
import { verifyWinPortableZip } from './lib/verify-win-zip.ts';

const USAGE = [
  'Usage: pnpm package:win [--skip-build] [--stage-only] [--tag <vX.Y.Z>] [--check-tag-only]',
  '',
  'Builds the Windows x64 portable .zip (Qiandu.exe + staged resources),',
  'runs the portable zip smoke check, and writes SHA256SUMS.txt and latest-win-x64.json.',
  'Set QIANDU_RELEASE_TAG (or pass --tag) to enforce release tag vs desktop version match.',
  'Set QIANDU_POPPLER_DIR to an extracted poppler-windows release to skip the',
  'pinned download (for offline or local test runs).',
  'Set QIANDU_LOCAL_OCR_DIR (or QIANDU_LOCAL_OCR_SIDECAR_ARCHIVE) to supply the',
  'Windows local PP-OCRv6 sidecar binary and Small weights offline.',
].join('\n');
const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
let skipBuild = process.env.QIANDU_PACKAGE_SKIP_BUILD === '1';
let stageOnly = false;
let checkTagOnly = false;
let releaseTag = process.env.QIANDU_RELEASE_TAG?.trim() || undefined;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === undefined) {
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    console.info(USAGE);
    process.exit(0);
  }
  if (arg === '--skip-build') {
    skipBuild = true;
    continue;
  }
  if (arg === '--stage-only') {
    stageOnly = true;
    continue;
  }
  if (arg === '--check-tag-only') {
    checkTagOnly = true;
    continue;
  }
  if (arg === '--tag') {
    const value = args[index + 1];
    if (value === undefined || value.trim().length === 0) {
      console.error(`Missing value for --tag.\n${USAGE}`);
      process.exit(1);
    }
    releaseTag = value.trim();
    index += 1;
    continue;
  }
  if (arg.startsWith('--tag=')) {
    const value = arg.slice('--tag='.length).trim();
    if (value.length === 0) {
      console.error(`Missing value for --tag.\n${USAGE}`);
      process.exit(1);
    }
    releaseTag = value;
    continue;
  }
  console.error(`Unknown option: ${arg}\n${USAGE}`);
  process.exit(1);
}

function runCommand(
  command: string,
  commandArgs: readonly string[],
  cwd: string,
): void {
  console.info(`[qiandu] ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, [...commandArgs], {
    cwd,
    env: stripQianduEnv(process.env),
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${commandArgs.join(' ')} failed with exit code ${String(result.status)}`,
    );
  }
}

try {
  const desktopVersion = readDesktopPackageVersion(repoRoot);
  if (checkTagOnly && releaseTag === undefined) {
    throw new Error(
      'Missing release tag: pass --tag <vX.Y.Z> or set QIANDU_RELEASE_TAG when using --check-tag-only.',
    );
  }
  const validatedRelease =
    releaseTag !== undefined
      ? assertReleaseTagMatchesVersion(releaseTag, desktopVersion)
      : { version: desktopVersion, tag: `v${desktopVersion}` };
  if (checkTagOnly) {
    console.info(
      `[qiandu] release tag ${validatedRelease.tag} matches @qiandu/desktop version ${validatedRelease.version}`,
    );
    process.exit(0);
  }

  if (!skipBuild) {
    runCommand('pnpm', ['build'], repoRoot);
    runCommand('pnpm', ['--filter', '@qiandu/desktop', 'build'], repoRoot);
  }
  const desktopDir = join(repoRoot, 'apps', 'desktop');

  const stageDir = join(desktopDir, 'dist', 'stage');
  const staged = await stageWindowsResources({
    repoRoot,
    stageDir,
    env: process.env,
    log: (message) => console.info(`[qiandu] ${message}`),
  });
  console.info(
    `[qiandu] staged Windows resources at ${staged.stageDir} (Poppler source: ${staged.popplerSource}, local PP-OCRv6 source: ${staged.localOcrSource})`,
  );
  if (stageOnly) {
    console.info('[qiandu] --stage-only requested; skipping electron-builder');
    process.exit(0);
  }
  if (!existsSync(join(desktopDir, 'dist', 'main.js'))) {
    throw new Error(
      `Missing desktop shell build output: ${join(desktopDir, 'dist', 'main.js')}. Run pnpm --filter @qiandu/desktop build first.`,
    );
  }

  const outputDir = join(desktopDir, 'dist', 'package');
  rmSync(outputDir, { recursive: true, force: true });
  runCommand(
    'pnpm',
    ['exec', 'electron-builder', '--win', '--x64', '--publish', 'never'],
    desktopDir,
  );
  const zipPath = findPackagedZip(outputDir);
  const verification = verifyWinPortableZip({
    zipPath,
    promptsDir: join(repoRoot, 'apps', 'server', 'prompts'),
  });
  if (!verification.ok) {
    console.error(
      `[qiandu] packaged zip failed smoke verification (${String(verification.violations.length)} violation(s)):`,
    );
    for (const violation of verification.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.info(
    `[qiandu] portable zip smoke check passed (${String(verification.entryCount)} entries, app root: ${verification.appRoot.length > 0 ? verification.appRoot : '<flat>'})`,
  );
  const sums = writeSha256Sums(zipPath);
  const releaseNotes = process.env.QIANDU_RELEASE_NOTES;
  const manifestResult = writeUpdateManifest({
    zipPath,
    version: validatedRelease.version,
    tag: validatedRelease.tag,
    sha256: sums.checksum,
    ...(releaseNotes !== undefined ? { releaseNotes } : {}),
  });
  const manifestCheck = verifyUpdateManifest({
    manifestPath: manifestResult.manifestPath,
    zipPath,
    expectedVersion: validatedRelease.version,
    expectedTag: validatedRelease.tag,
  });
  if (!manifestCheck.ok) {
    console.error(
      `[qiandu] update manifest failed verification (${String(manifestCheck.violations.length)} violation(s)):`,
    );
    for (const violation of manifestCheck.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.info(
    `[qiandu] portable zip ready: ${zipPath} (SHA-256 ${sums.checksum}, checksums: ${sums.checksumsPath}, manifest: ${manifestResult.manifestPath})`,
  );
} catch (error) {
  console.error(
    `[qiandu] Windows packaging failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
