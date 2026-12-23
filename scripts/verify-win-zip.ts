import { resolve } from 'node:path';
import { verifyWinPortableZip } from './lib/verify-win-zip.ts';
import { verifyUpdateManifest } from './lib/win-package.ts';

const USAGE =
  'Usage: pnpm verify:win-zip <path-to-portable-zip> [--prompts-dir <dir>] [--manifest <path>] [--expected-version <version>] [--expected-tag <tag>]';
const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
let zipPath: string | undefined;
let promptsDir = resolve(repoRoot, 'apps', 'server', 'prompts');
let manifestPath: string | undefined;
let expectedVersion: string | undefined;
let expectedTag: string | undefined;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === undefined) {
    continue;
  }
  if (arg === '--help' || arg === '-h') {
    console.info(USAGE);
    process.exit(0);
  }
  if (arg === '--prompts-dir') {
    const value = args[index + 1];
    if (value === undefined || value.length === 0) {
      console.error(`Missing value for --prompts-dir.\n${USAGE}`);
      process.exit(1);
    }
    promptsDir = resolve(value);
    index += 1;
    continue;
  }
  if (arg === '--manifest') {
    const value = args[index + 1];
    if (value === undefined || value.length === 0) {
      console.error(`Missing value for --manifest.\n${USAGE}`);
      process.exit(1);
    }
    manifestPath = resolve(value);
    index += 1;
    continue;
  }
  if (arg === '--expected-version') {
    const value = args[index + 1];
    if (value === undefined || value.length === 0) {
      console.error(`Missing value for --expected-version.\n${USAGE}`);
      process.exit(1);
    }
    expectedVersion = value.trim();
    index += 1;
    continue;
  }
  if (arg === '--expected-tag') {
    const value = args[index + 1];
    if (value === undefined || value.length === 0) {
      console.error(`Missing value for --expected-tag.\n${USAGE}`);
      process.exit(1);
    }
    expectedTag = value.trim();
    index += 1;
    continue;
  }
  if (arg.startsWith('-')) {
    console.error(`Unknown option: ${arg}\n${USAGE}`);
    process.exit(1);
  }
  if (zipPath !== undefined) {
    console.error(`Unexpected extra argument: ${arg}\n${USAGE}`);
    process.exit(1);
  }
  zipPath = resolve(arg);
}

if (zipPath === undefined) {
  console.error(USAGE);
  process.exit(1);
}

const result = verifyWinPortableZip({ zipPath, promptsDir });
if (!result.ok) {
  console.error(
    `[qiandu] Windows portable zip smoke check FAILED (${String(result.violations.length)} violation(s)): ${zipPath}`,
  );
  for (const violation of result.violations) {
    console.error(`  - ${violation}`);
  }
  process.exit(1);
}

if (manifestPath !== undefined) {
  const manifestResult = verifyUpdateManifest({
    manifestPath,
    zipPath,
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(expectedTag !== undefined ? { expectedTag } : {}),
  });
  if (!manifestResult.ok) {
    console.error(
      `[qiandu] Windows update manifest check FAILED (${String(manifestResult.violations.length)} violation(s)): ${manifestPath}`,
    );
    for (const violation of manifestResult.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.info(
    `[qiandu] Windows update manifest check passed: ${manifestPath} (tag: ${manifestResult.manifest?.tag ?? '<unknown>'}).`,
  );
}

console.info(
  `[qiandu] Windows portable zip smoke check passed (${String(result.entryCount)} entries, app root: ${result.appRoot.length > 0 ? result.appRoot : '<flat>'}).`,
);
