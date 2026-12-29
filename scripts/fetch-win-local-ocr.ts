import { join, resolve } from 'node:path';
import {
  buildLocalOcrSidecarFromSource,
  buildLocalOcrThirdPartyNotices,
  ensurePinnedLocalOcrSmallWeights,
  stageLocalOcrSidecarFromArchive,
  stageLocalOcrWeightsFromDirectory,
  WINDOWS_LOCAL_OCR_SIDECAR_PIN,
} from './lib/win-local-ocr.ts';
import { writeFileSync } from 'node:fs';

const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const buildSidecarFlag = args.includes('--build-sidecar');
const weightsOnlyFlag = args.includes('--weights-only');

const cacheRoot = resolve(
  process.env.QIANDU_LOCAL_OCR_CACHE_DIR?.trim() ||
    join(repoRoot, 'node_modules', '.cache', 'qiandu-local-ocr'),
);
const log = (message: string): void => console.info(`[qiandu] ${message}`);

try {
  const cachedWeightsDir = await ensurePinnedLocalOcrSmallWeights({
    repoRoot,
    cacheDir: cacheRoot,
    env: process.env,
    log,
  });
  log(
    `pinned PP-OCRv6 Small weights are verified at ${cachedWeightsDir} (license ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.weightsLicense})`,
  );

  if (weightsOnlyFlag) {
    process.exit(0);
  }

  const sidecarOutDir = join(cacheRoot, 'sidecar');
  const explicitArchive = process.env.QIANDU_LOCAL_OCR_SIDECAR_ARCHIVE?.trim();
  const explicitArchiveSha =
    process.env.QIANDU_LOCAL_OCR_SIDECAR_SHA256?.trim();
  let sidecarSha256: string | undefined;
  let sidecarSource = 'weights-only';

  if (explicitArchive) {
    const staged = stageLocalOcrSidecarFromArchive(
      resolve(explicitArchive),
      sidecarOutDir,
      explicitArchiveSha,
    );
    sidecarSha256 = staged.sidecarSha256;
    sidecarSource = 'archive';
    log(
      `verified prebuilt ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} (${String(staged.dllCount)} DLLs, SHA-256 ${staged.sidecarSha256}) at ${staged.destDir}`,
    );
  } else if (buildSidecarFlag || process.platform === 'win32') {
    const built = buildLocalOcrSidecarFromSource({
      repoRoot,
      outDir: sidecarOutDir,
      env: process.env,
      log,
    });
    sidecarSha256 = built.sidecarSha256;
    sidecarSource = 'source-build';
    log(
      `built and staged ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} (${String(built.dllCount)} DLLs, SHA-256 ${built.sidecarSha256}) at ${built.destDir}`,
    );
  } else {
    log(
      `skipping Windows sidecar build on ${process.platform}; pass --build-sidecar or set QIANDU_LOCAL_OCR_SIDECAR_ARCHIVE on non-Windows hosts.`,
    );
  }

  if (sidecarSha256 !== undefined) {
    stageLocalOcrWeightsFromDirectory(
      cachedWeightsDir,
      join(sidecarOutDir, 'models', 'small'),
    );
    writeFileSync(
      join(sidecarOutDir, 'THIRD-PARTY-NOTICES.md'),
      buildLocalOcrThirdPartyNotices({
        sidecarSource,
        sidecarSha256,
      }),
    );
  }
} catch (error) {
  console.error(
    `[qiandu] failed to fetch/build pinned Windows local PP-OCRv6: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
