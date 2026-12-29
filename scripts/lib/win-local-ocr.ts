import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
  type LocalPpocrModelFileSpec,
} from '../../packages/shared/src/local-ppocr-manifest.ts';
import { stripQianduEnv } from './child-env.ts';
import { computeFileSha256 } from './file-hash.ts';
import {
  isSafeZipEntryPath,
  openZipArchive,
  type ZipArchive,
  type ZipEntry,
} from './zip-archive.ts';

export const WINDOWS_LOCAL_OCR_SIDECAR_PIN = {
  projectName: 'qiandu-local-ocr',
  binaryName: `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`,
  sidecarVersion: '0.1.0',
  oarOcrRepository: 'GreatV/oar-ocr',
  oarOcrVersion: '0.12.0',
  sidecarLicense: 'Apache-2.0',
  onnxRuntimeLicense: 'MIT',
  weightsLicense: LOCAL_PPOCR_MODELS.small.license,
  weightsDisplayName: LOCAL_PPOCR_MODELS.small.displayName,
  dictReleaseUrl:
    'https://github.com/GreatV/oar-ocr/releases/download/v0.7.0/ppocrv6_dict.txt',
  defaultModelScopeBaseUrl: 'https://www.modelscope.cn/models',
} as const;

const MEDIUM_MODEL_FILENAMES = new Set(
  LOCAL_PPOCR_MODELS.medium.files
    .filter((file) => file.role !== 'dict')
    .map((file) => file.filename.toLowerCase()),
);

interface StagedSidecarSummary {
  readonly destDir: string;
  readonly dllCount: number;
  readonly sidecarSha256: string;
}

interface StagedWeightsSummary {
  readonly destDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

interface EnsurePinnedLocalOcrSmallWeightsOptions {
  readonly repoRoot: string;
  readonly cacheDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
  readonly expectedSha256Overrides?: Readonly<Record<string, string>>;
}

interface BuildLocalOcrSidecarOptions {
  readonly repoRoot: string;
  readonly outDir: string;
  readonly target?: string;
  readonly cargoBin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly log?: (message: string) => void;
}

interface SidecarArchiveInspection {
  readonly binPrefix: string;
  readonly dllCount: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRegularFile(candidate: string): boolean {
  const stats = lstatSync(candidate, { throwIfNoEntry: false });
  return stats !== undefined && !stats.isSymbolicLink() && stats.isFile();
}

function isDirectory(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
}

function resetDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
}

function expectedSha256ForSpec(
  spec: LocalPpocrModelFileSpec,
  overrides?: Readonly<Record<string, string>>,
): string {
  const override = overrides?.[spec.filename];
  return (override ?? spec.sha256).trim().toLowerCase();
}

function resolveSmallWeightDownloadUrl(spec: LocalPpocrModelFileSpec): string {
  if (spec.role === 'dict') {
    return WINDOWS_LOCAL_OCR_SIDECAR_PIN.dictReleaseUrl;
  }
  if (spec.modelScopePath !== undefined) {
    return `${WINDOWS_LOCAL_OCR_SIDECAR_PIN.defaultModelScopeBaseUrl}/${spec.modelScopePath}`;
  }
  if (spec.huggingFacePath !== undefined) {
    return `https://huggingface.co/${spec.huggingFacePath}`;
  }
  throw new Error(
    `No pinned download URL configured for PP-OCRv6 Small artifact ${spec.filename}.`,
  );
}

export function verifyLocalOcrFileSha256(
  filePath: string,
  expectedSha256: string,
  label: string = filePath,
): string {
  const actual = computeFileSha256(filePath);
  const expected = expectedSha256.trim().toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `Pinned local PP-OCRv6 SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}.`,
    );
  }
  return actual;
}

export async function ensurePinnedLocalOcrSmallWeights(
  options: EnsurePinnedLocalOcrSmallWeightsOptions,
): Promise<string> {
  const env = options.env ?? process.env;
  const cacheRoot = resolve(
    options.cacheDir?.trim() ||
      env.QIANDU_LOCAL_OCR_CACHE_DIR?.trim() ||
      join(options.repoRoot, 'node_modules', '.cache', 'qiandu-local-ocr'),
  );
  const weightsDir = join(cacheRoot, 'models', 'small');
  mkdirSync(weightsDir, { recursive: true });
  const log = options.log ?? (() => undefined);
  const fetchImpl = options.fetchImpl ?? fetch;

  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    const targetPath = join(weightsDir, spec.filename);
    const expectedSha = expectedSha256ForSpec(
      spec,
      options.expectedSha256Overrides,
    );

    if (existsSync(targetPath)) {
      try {
        verifyLocalOcrFileSha256(targetPath, expectedSha, spec.filename);
        log(
          `using cached verified ${spec.filename} (SHA-256 ${expectedSha}) at ${targetPath}`,
        );
        continue;
      } catch (error) {
        log(
          `cached ${spec.filename} failed verification (${errorMessage(error)}); downloading a fresh copy`,
        );
        rmSync(targetPath, { force: true });
      }
    }

    const downloadUrl = resolveSmallWeightDownloadUrl(spec);
    log(`downloading pinned ${spec.filename} from ${downloadUrl}`);
    const response = await fetchImpl(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to download pinned PP-OCRv6 Small artifact ${spec.filename} from ${downloadUrl}: HTTP ${String(response.status)} ${response.statusText}`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const temporaryPath = `${targetPath}.${String(process.pid)}.download`;
    try {
      writeFileSync(temporaryPath, bytes);
      const actual = verifyLocalOcrFileSha256(
        temporaryPath,
        expectedSha,
        spec.filename,
      );
      rmSync(targetPath, { force: true });
      renameSync(temporaryPath, targetPath);
      log(
        `downloaded and verified ${spec.filename} (SHA-256 ${actual}) at ${targetPath}`,
      );
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  }

  return weightsDir;
}

export function isMediumWeightFilename(filename: string): boolean {
  return MEDIUM_MODEL_FILENAMES.has(filename.toLowerCase());
}

export function stageLocalOcrWeightsFromDirectory(
  sourceDir: string,
  destDir: string,
  options: {
    readonly expectedSha256Overrides?: Readonly<Record<string, string>>;
  } = {},
): StagedWeightsSummary {
  const sourceRoot = resolve(sourceDir);
  if (!isDirectory(sourceRoot)) {
    throw new Error(
      `Local PP-OCRv6 Small weights directory does not exist: ${sourceRoot}.`,
    );
  }

  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (isMediumWeightFilename(entry.name)) {
      throw new Error(
        `Refusing to bundle PP-OCRv6 Medium weight "${entry.name}" from ${sourceRoot}; Windows portable zip only bundles Small weights.`,
      );
    }
    const fullPath = join(sourceRoot, entry.name);
    if (lstatSync(fullPath).isSymbolicLink()) {
      throw new Error(
        `Local PP-OCRv6 weights directory contains a symbolic link: ${fullPath}`,
      );
    }
  }

  const verifiedFiles: {
    readonly spec: LocalPpocrModelFileSpec;
    readonly src: string;
    readonly bytes: number;
  }[] = [];
  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    const src = join(sourceRoot, spec.filename);
    if (!isRegularFile(src)) {
      throw new Error(
        `Missing required PP-OCRv6 Small weight file "${spec.filename}" in ${sourceRoot}.`,
      );
    }
    const expectedSha = expectedSha256ForSpec(
      spec,
      options.expectedSha256Overrides,
    );
    verifyLocalOcrFileSha256(src, expectedSha, spec.filename);
    verifiedFiles.push({ spec, src, bytes: statSync(src).size });
  }

  const resolvedDest = resolve(destDir);
  resetDirectory(resolvedDest);
  let totalBytes = 0;
  for (const item of verifiedFiles) {
    cpSync(item.src, join(resolvedDest, item.spec.filename));
    totalBytes += item.bytes;
  }

  return {
    destDir: resolvedDest,
    fileCount: verifiedFiles.length,
    totalBytes,
  };
}

function isRegularZipEntry(entry: ZipEntry): boolean {
  return !entry.isDirectory && !entry.isSymlink;
}

function inspectSidecarArchive(
  archive: ZipArchive,
  archivePath: string,
): SidecarArchiveInspection {
  const binaryLower = WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName.toLowerCase();
  const unsafeEntry = archive.entries.find(
    (entry) => !isSafeZipEntryPath(entry.path),
  );
  if (unsafeEntry !== undefined) {
    throw new Error(
      `Local OCR sidecar archive ${archivePath} contains an unsafe entry path: ${unsafeEntry.path}.`,
    );
  }
  const fileEntries = archive.entries.filter(isRegularZipEntry);
  const exeCandidates = fileEntries.filter((entry) => {
    const lowerPath = entry.path.toLowerCase();
    return lowerPath === binaryLower || lowerPath.endsWith(`/${binaryLower}`);
  });
  if (exeCandidates.length !== 1) {
    throw new Error(
      `Local OCR sidecar archive ${archivePath} must contain exactly one ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} binary (found ${String(exeCandidates.length)}).`,
    );
  }
  const exeEntry = exeCandidates[0]!;
  const binPrefix = exeEntry.path.slice(
    0,
    -WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName.length,
  );
  const dllEntries = fileEntries.filter((entry) => {
    if (!entry.path.startsWith(binPrefix)) {
      return false;
    }
    const relative = entry.path.slice(binPrefix.length);
    return !relative.includes('/') && relative.toLowerCase().endsWith('.dll');
  });
  if (dllEntries.length === 0) {
    throw new Error(
      `Local OCR sidecar archive ${archivePath} has no companion *.dll files (such as onnxruntime.dll) next to ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName}.`,
    );
  }
  return { binPrefix, dllCount: dllEntries.length };
}

export function stageLocalOcrSidecarFromArchive(
  archivePath: string,
  destDir: string,
  expectedSha256?: string,
): StagedSidecarSummary {
  const resolvedArchive = resolve(archivePath);
  if (!existsSync(resolvedArchive)) {
    throw new Error(
      `Local OCR sidecar archive does not exist: ${resolvedArchive}.`,
    );
  }
  if (expectedSha256 !== undefined && expectedSha256.trim().length > 0) {
    verifyLocalOcrFileSha256(resolvedArchive, expectedSha256, resolvedArchive);
  }

  const archive = openZipArchive(resolvedArchive);
  const inspection = inspectSidecarArchive(archive, resolvedArchive);
  const resolvedDest = resolve(destDir);
  resetDirectory(resolvedDest);

  const binaryLower = WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName.toLowerCase();
  let dllCount = 0;
  for (const entry of archive.entries) {
    if (
      !isRegularZipEntry(entry) ||
      !entry.path.startsWith(inspection.binPrefix)
    ) {
      continue;
    }
    const relative = entry.path.slice(inspection.binPrefix.length);
    if (relative.includes('/')) {
      continue;
    }
    const lowerRelative = relative.toLowerCase();
    if (lowerRelative !== binaryLower && !lowerRelative.endsWith('.dll')) {
      continue;
    }
    if (!isSafeZipEntryPath(entry.path)) {
      throw new Error(
        `Local OCR sidecar archive contains an unsafe entry path: ${entry.path}`,
      );
    }
    writeFileSync(join(resolvedDest, relative), archive.readEntry(entry));
    if (lowerRelative.endsWith('.dll')) {
      dllCount += 1;
    }
  }

  const destExe = join(resolvedDest, WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName);
  if (!isRegularFile(destExe)) {
    throw new Error(
      `Failed to extract ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} from ${resolvedArchive}.`,
    );
  }

  return {
    destDir: resolvedDest,
    dllCount,
    sidecarSha256: computeFileSha256(destExe),
  };
}

function findSidecarBinDir(sourceRoot: string): string | undefined {
  for (const relative of ['.', 'bin']) {
    const candidate =
      relative === '.' ? sourceRoot : join(sourceRoot, relative);
    if (
      isDirectory(candidate) &&
      isRegularFile(join(candidate, WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName))
    ) {
      return candidate;
    }
  }
  return undefined;
}

export function stageLocalOcrSidecarFromDirectory(
  sourceDir: string,
  destDir: string,
): StagedSidecarSummary {
  const sourceRoot = resolve(sourceDir);
  if (!isDirectory(sourceRoot)) {
    throw new Error(
      `Local OCR sidecar source directory does not exist: ${sourceRoot}.`,
    );
  }
  const binDir = findSidecarBinDir(sourceRoot);
  if (binDir === undefined) {
    throw new Error(
      `Unable to locate ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} under ${sourceRoot}.`,
    );
  }
  const dllNames = readdirSync(binDir, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isFile() &&
        entry.name.toLowerCase().endsWith('.dll'),
    )
    .map((entry) => entry.name)
    .sort();
  if (dllNames.length === 0) {
    throw new Error(
      `Local OCR sidecar directory ${binDir} contains ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName} but no companion *.dll files (such as onnxruntime.dll).`,
    );
  }

  const resolvedDest = resolve(destDir);
  resetDirectory(resolvedDest);
  const srcExe = join(binDir, WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName);
  const destExe = join(resolvedDest, WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName);
  cpSync(srcExe, destExe);
  for (const dllName of dllNames) {
    cpSync(join(binDir, dllName), join(resolvedDest, dllName));
  }

  return {
    destDir: resolvedDest,
    dllCount: dllNames.length,
    sidecarSha256: computeFileSha256(destExe),
  };
}

export function buildLocalOcrSidecarFromSource(
  options: BuildLocalOcrSidecarOptions,
): StagedSidecarSummary {
  const crateDir = join(
    resolve(options.repoRoot),
    'tools',
    'local-ocr-sidecar',
  );
  if (!existsSync(join(crateDir, 'Cargo.toml'))) {
    throw new Error(
      `Missing local OCR sidecar crate at ${crateDir} (expected Cargo.toml).`,
    );
  }
  const cargoBin = options.cargoBin?.trim() || 'cargo';
  const cargoArgs = ['build', '--release'];
  if (options.target?.trim()) {
    cargoArgs.push('--target', options.target.trim());
  }
  options.log?.(
    `building ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.projectName} (${cargoBin} ${cargoArgs.join(' ')}) in ${crateDir}`,
  );
  const result = spawnSync(cargoBin, cargoArgs, {
    cwd: crateDir,
    env: stripQianduEnv(options.env ?? process.env),
    stdio: 'inherit',
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `Failed to build ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.projectName}: cargo exited with code ${String(result.status)}.`,
    );
  }
  const releaseDir = options.target?.trim()
    ? join(crateDir, 'target', options.target.trim(), 'release')
    : join(crateDir, 'target', 'release');
  return stageLocalOcrSidecarFromDirectory(releaseDir, options.outDir);
}

export function buildLocalOcrThirdPartyNotices(options: {
  readonly sidecarSource: string;
  readonly sidecarSha256?: string;
}): string {
  const lines = [
    '## Bundled Local PP-OCRv6 Runtime & Small Weights (`resources/local-ocr/`)',
    '',
    'This portable package bundles a zero-Python CPU-only native ONNX Runtime OCR sidecar (`qiandu-local-ocr.exe` + companion `*.dll` including `onnxruntime.dll`) and `PP-OCRv6 Small` ONNX weights for offline scanned-PDF text recognition. `qiandu-local-ocr.exe` is invoked as a separate process by the local Qiandu server. `PP-OCRv6 Medium` weights are NOT bundled and may be downloaded on demand to the user data `derived/ocr-models/` directory.',
    '',
    `### Sidecar Wrapper & Inference Engine`,
    '',
    `- Sidecar binary: \`${WINDOWS_LOCAL_OCR_SIDECAR_PIN.binaryName}\` v${WINDOWS_LOCAL_OCR_SIDECAR_PIN.sidecarVersion} (source mode: ${options.sidecarSource})`,
    `- Sidecar license: ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.sidecarLicense} (compatible with AGPL-3.0-only per ADR-0005)`,
    ...(options.sidecarSha256
      ? [`- Sidecar SHA-256: ${options.sidecarSha256}`]
      : []),
    `- OCR library: \`oar-ocr\` v${WINDOWS_LOCAL_OCR_SIDECAR_PIN.oarOcrVersion} (https://github.com/${WINDOWS_LOCAL_OCR_SIDECAR_PIN.oarOcrRepository}) — License: ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.sidecarLicense}`,
    `- Inference runtime: ONNX Runtime (\`onnxruntime.dll\`, CPU-only execution provider) — License: ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.onnxRuntimeLicense} (Copyright (c) Microsoft Corporation; compatible with AGPL-3.0-only per ADR-0005)`,
    '',
    `### Pinned ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.weightsDisplayName} Model Weights (${WINDOWS_LOCAL_OCR_SIDECAR_PIN.weightsLicense})`,
    '',
    `Upstream PaddlePaddle official ONNX exports under the ${WINDOWS_LOCAL_OCR_SIDECAR_PIN.weightsLicense} License (compatible with AGPL-3.0-only per ADR-0005):`,
    '',
  ];

  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    lines.push(
      `- \`${spec.filename}\` (${String(spec.bytes)} bytes) — SHA-256: \`${spec.sha256}\` — Source: ${resolveSmallWeightDownloadUrl(spec)}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

const RUNTIME_JS_HEADING = '## Runtime JavaScript dependencies';

export function mergeThirdPartyNotices(options: {
  readonly popplerNotices: string;
  readonly localOcrNotices: string;
}): string {
  const popplerTrimmed = options.popplerNotices.trim();
  const localTrimmed = options.localOcrNotices.trim();
  const splitIndex = popplerTrimmed.indexOf(RUNTIME_JS_HEADING);
  if (splitIndex >= 0) {
    const beforeJs = popplerTrimmed.slice(0, splitIndex).trimEnd();
    const jsSection = popplerTrimmed.slice(splitIndex).trim();
    return `${beforeJs}\n\n${localTrimmed}\n\n${jsSection}\n`;
  }
  return `${popplerTrimmed}\n\n${localTrimmed}\n`;
}
