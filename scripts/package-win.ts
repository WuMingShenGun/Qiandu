import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripQianduEnv } from './lib/child-env.ts';
import {
  findPackagedZip,
  stageWindowsResources,
  writeSha256Sums,
} from './lib/win-package.ts';
import { verifyWinPortableZip } from './lib/verify-win-zip.ts';

const USAGE = [
  'Usage: pnpm package:win [--skip-build] [--stage-only]',
  '',
  'Builds the Windows x64 portable .zip (Qiandu.exe + staged resources),',
  'runs the portable zip smoke check, and writes SHA256SUMS.txt.',
  'Set QIANDU_POPPLER_DIR to an extracted poppler-windows release to skip the',
  'pinned download (for offline or local test runs).',
].join('\n');
const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
let skipBuild = process.env.QIANDU_PACKAGE_SKIP_BUILD === '1';
let stageOnly = false;
for (const arg of args) {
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
    `[qiandu] staged Windows resources at ${staged.stageDir} (Poppler source: ${staged.popplerSource})`,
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
  console.info(
    `[qiandu] portable zip ready: ${zipPath} (SHA-256 ${sums.checksum}, checksums: ${sums.checksumsPath})`,
  );
} catch (error) {
  console.error(
    `[qiandu] Windows packaging failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
