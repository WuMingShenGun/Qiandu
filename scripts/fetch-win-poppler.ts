import { resolve } from 'node:path';
import {
  ensurePinnedPopplerArchive,
  WINDOWS_POPPLER_PIN,
} from './lib/win-poppler.ts';

const repoRoot = resolve(import.meta.dirname, '..');

try {
  const archivePath = await ensurePinnedPopplerArchive({
    repoRoot,
    log: (message) => console.info(`[qiandu] ${message}`),
  });
  console.info(
    `[qiandu] pinned Windows Poppler ${WINDOWS_POPPLER_PIN.releaseTag} is verified (SHA-256 ${WINDOWS_POPPLER_PIN.sha256}) at ${archivePath}`,
  );
} catch (error) {
  console.error(
    `[qiandu] failed to fetch pinned Windows Poppler: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
