import { resolve } from 'node:path';
import { bumpWorkspaceVersion } from './lib/version-sync.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const rawArgs = process.argv.slice(2);
const dryRun = rawArgs.includes('--dry-run');
const positional = rawArgs.filter((arg) => arg !== '--dry-run');

if (positional.length !== 1 || positional[0]?.startsWith('-')) {
  console.error(
    'Usage: pnpm version:bump <x.y.z> [--dry-run] (e.g. pnpm version:bump 0.2.1)',
  );
  process.exit(1);
}

const nextVersion = positional[0]!;
try {
  const result = bumpWorkspaceVersion(repoRoot, nextVersion, { dryRun });
  if (result.updatedFiles.length === 0) {
    console.info(`[qiandu] workspace version is already ${result.version}`);
  } else {
    const prefix = dryRun ? '[dry-run] would update' : 'updated';
    console.info(
      `[qiandu] ${prefix} version to ${result.version} in ${result.updatedFiles.length} file(s): ${result.updatedFiles.join(', ')}`,
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[qiandu] version bump failed: ${message}`);
  process.exit(1);
}
