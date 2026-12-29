import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  LOCAL_PPOCR_BUNDLED_DIR_NAME,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
} from '../../packages/shared/src/local-ppocr-manifest.ts';
import { computeFileSha256 } from './file-hash.ts';
import {
  buildLocalOcrSidecarFromSource,
  buildLocalOcrThirdPartyNotices,
  ensurePinnedLocalOcrSmallWeights,
  isMediumWeightFilename,
  mergeThirdPartyNotices,
  stageLocalOcrSidecarFromArchive,
  stageLocalOcrSidecarFromDirectory,
  stageLocalOcrWeightsFromDirectory,
} from './win-local-ocr.ts';
import {
  ensurePinnedPopplerArchive,
  stagePopplerFromArchive,
  stagePopplerFromDirectory,
  verifyPinnedPopplerArchive,
} from './win-poppler.ts';

type PopplerSource = 'directory' | 'archive' | 'pinned';
type LocalOcrSource = 'directory' | 'archive' | 'source-build';

interface StagedWindowsResources {
  readonly stageDir: string;
  readonly popplerSource: PopplerSource;
  readonly localOcrSource: LocalOcrSource;
}

interface StageWindowsResourcesOptions {
  readonly repoRoot: string;
  readonly stageDir: string;
  readonly popplerDir?: string;
  readonly popplerArchivePath?: string;
  readonly localOcrDir?: string;
  readonly localOcrSidecarArchivePath?: string;
  readonly localOcrSidecarSha256?: string;
  readonly localOcrWeightsDir?: string;
  readonly localOcrCacheDir?: string;
  readonly localOcrSha256Overrides?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cacheDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
}

interface PackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly dependencies: Readonly<Record<string, string>>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readPackageManifest(manifestPath: string): PackageManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Unable to read JSON manifest ${manifestPath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object manifest at ${manifestPath}.`);
  }
  const record = parsed as {
    name?: unknown;
    version?: unknown;
    license?: unknown;
    dependencies?: unknown;
  };
  const dependencies: Record<string, string> = {};
  if (
    typeof record.dependencies === 'object' &&
    record.dependencies !== null &&
    !Array.isArray(record.dependencies)
  ) {
    for (const [name, version] of Object.entries(record.dependencies)) {
      if (typeof version === 'string') {
        dependencies[name] = version;
      }
    }
  }
  return {
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.version === 'string' ? { version: record.version } : {}),
    ...(typeof record.license === 'string' ? { license: record.license } : {}),
    dependencies,
  };
}

function resolveInstalledPackageDir(
  packageName: string,
  fromDir: string,
): string {
  const segments = packageName.split('/');
  let current = resolve(fromDir);
  for (let depth = 0; depth < 10; depth += 1) {
    const candidates =
      basename(current) === 'node_modules'
        ? [join(current, ...segments)]
        : [join(current, 'node_modules', ...segments)];
    for (const candidate of candidates) {
      if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
        return realpathSync(candidate);
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  try {
    const requireFrom = createRequire(join(fromDir, 'package.json'));
    const resolvedEntry = requireFrom.resolve(packageName);
    let packageDir = dirname(resolvedEntry);
    for (let depth = 0; depth < 10; depth += 1) {
      const manifestPath = join(packageDir, 'package.json');
      if (existsSync(manifestPath)) {
        const manifest = readPackageManifest(manifestPath);
        if (manifest.name === packageName) {
          return realpathSync(packageDir);
        }
      }
      const parent = dirname(packageDir);
      if (parent === packageDir) {
        break;
      }
      packageDir = parent;
    }
  } catch (error) {
    throw new Error(
      `Unable to resolve runtime dependency "${packageName}" from ${fromDir}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  throw new Error(
    `Unable to locate package.json for runtime dependency "${packageName}" from ${fromDir}.`,
  );
}

function copyPackageTree(sourceDir: string, destDir: string): void {
  cpSync(sourceDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (source, _destination) => {
      const relPath = relative(sourceDir, source);
      if (relPath.length === 0) {
        return true;
      }
      return !relPath.split(sep).includes('node_modules');
    },
  });
}

function copyRuntimeDependencyClosure(
  serverDir: string,
  serverDependencies: Readonly<Record<string, string>>,
  destNodeModules: string,
): string[] {
  const copied = new Map<string, string>();
  const queue: { readonly name: string; readonly fromDir: string }[] =
    Object.keys(serverDependencies).map((name) => ({
      name,
      fromDir: serverDir,
    }));
  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined || copied.has(item.name)) {
      continue;
    }
    const packageDir = resolveInstalledPackageDir(item.name, item.fromDir);
    const manifest = readPackageManifest(join(packageDir, 'package.json'));
    if (manifest.name !== item.name) {
      throw new Error(
        `Resolved package directory ${packageDir} declares name "${manifest.name ?? '<missing>'}" instead of "${item.name}".`,
      );
    }
    const destination = join(destNodeModules, ...item.name.split('/'));
    mkdirSync(dirname(destination), { recursive: true });
    copyPackageTree(packageDir, destination);
    copied.set(item.name, packageDir);
    for (const dependencyName of Object.keys(manifest.dependencies)) {
      if (!copied.has(dependencyName)) {
        queue.push({ name: dependencyName, fromDir: packageDir });
      }
    }
  }
  return [...copied.keys()].sort();
}

function assertNoSymlinks(directory: string): void {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    const stats = lstatSync(fullPath);
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Staged resource tree contains a symbolic link (must be dereferenced): ${fullPath}`,
      );
    }
    if (stats.isDirectory()) {
      assertNoSymlinks(fullPath);
    }
  }
}

function assertSafeStageDirectory(repoRoot: string, stageDir: string): void {
  if (
    stageDir === repoRoot ||
    repoRoot.startsWith(`${stageDir}${sep}`) ||
    stageDir === dirname(stageDir)
  ) {
    throw new Error(
      `Refusing to use unsafe staging directory ${stageDir} for repository ${repoRoot}.`,
    );
  }
  const relativeFromRepo = relative(repoRoot, stageDir);
  if (!relativeFromRepo.startsWith('..') && !isAbsolute(relativeFromRepo)) {
    const normalized = relativeFromRepo.split(sep).join('/');
    if (!normalized.startsWith('apps/desktop/dist/')) {
      throw new Error(
        `Refusing to stage Windows resources outside apps/desktop/dist: ${stageDir}.`,
      );
    }
  }
}

export async function stageWindowsResources(
  options: StageWindowsResourcesOptions,
): Promise<StagedWindowsResources> {
  const repoRoot = resolve(options.repoRoot);
  const stageDir = resolve(options.stageDir);
  assertSafeStageDirectory(repoRoot, stageDir);
  const serverDir = join(repoRoot, 'apps', 'server');
  const serverDistDir = join(serverDir, 'dist');
  const serverEntryPath = join(serverDistDir, 'main.js');
  if (!existsSync(serverEntryPath)) {
    throw new Error(
      `Missing built server entry: ${serverEntryPath}. Run pnpm build first.`,
    );
  }
  const serverPromptsDir = join(serverDir, 'prompts');
  if (
    !existsSync(serverPromptsDir) ||
    !statSync(serverPromptsDir).isDirectory()
  ) {
    throw new Error(`Missing server prompts directory: ${serverPromptsDir}.`);
  }
  const promptNames = readdirSync(serverPromptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
  if (promptNames.length === 0) {
    throw new Error(
      `No prompt templates (*.md) found in server prompts directory: ${serverPromptsDir}.`,
    );
  }
  const webDistDir = join(repoRoot, 'apps', 'web', 'dist');
  if (!existsSync(join(webDistDir, 'index.html'))) {
    throw new Error(
      `Missing built web entry: ${join(webDistDir, 'index.html')}. Run pnpm build first.`,
    );
  }
  if (!existsSync(join(webDistDir, 'pdfjs'))) {
    throw new Error(
      `Missing built web PDF.js assets: ${join(webDistDir, 'pdfjs')}. Run pnpm build first.`,
    );
  }
  const licensePath = join(repoRoot, 'LICENSE');
  if (!existsSync(licensePath)) {
    throw new Error(`Missing repository LICENSE file: ${licensePath}.`);
  }
  const serverManifestPath = join(serverDir, 'package.json');
  const serverManifest = readPackageManifest(serverManifestPath);
  const sharedManifest = readPackageManifest(
    join(repoRoot, 'packages', 'shared', 'package.json'),
  );

  rmSync(stageDir, { recursive: true, force: true });
  const stageServerDir = join(stageDir, 'server');
  const stageServerDistDir = join(stageServerDir, 'dist');
  const stageServerPromptsDir = join(stageServerDir, 'prompts');
  mkdirSync(stageServerPromptsDir, { recursive: true });

  copyPackageTree(serverDistDir, stageServerDistDir);
  for (const promptName of promptNames) {
    cpSync(
      join(serverPromptsDir, promptName),
      join(stageServerPromptsDir, promptName),
    );
  }

  const sharedVersion = sharedManifest.version?.trim();
  const serverVersion = serverManifest.version?.trim();
  if (!sharedVersion) {
    throw new Error(
      'packages/shared/package.json is missing a valid "version"',
    );
  }
  if (!serverVersion) {
    throw new Error('apps/server/package.json is missing a valid "version"');
  }

  const stagedDependencies: Record<string, string> = {};
  for (const [name, version] of Object.entries(serverManifest.dependencies)) {
    if (name === '@qiandu/shared') {
      stagedDependencies[name] = sharedVersion;
    } else if (version.startsWith('workspace:')) {
      stagedDependencies[name] = '0.0.0';
    } else {
      stagedDependencies[name] = version;
    }
  }
  const runtimeManifest = {
    name: '@qiandu/server',
    version: serverVersion,
    private: true,
    type: 'module',
    license: serverManifest.license ?? 'AGPL-3.0-only',
    main: './dist/main.js',
    dependencies: stagedDependencies,
  };
  writeFileSync(
    join(stageServerDir, 'package.json'),
    `${JSON.stringify(runtimeManifest, null, 2)}\n`,
  );

  const copiedPackages = copyRuntimeDependencyClosure(
    serverDir,
    serverManifest.dependencies,
    join(stageServerDir, 'node_modules'),
  );

  copyPackageTree(webDistDir, join(stageDir, 'web', 'dist'));

  cpSync(licensePath, join(stageDir, 'LICENSE'));

  const env = options.env ?? process.env;
  const explicitPopplerDir =
    options.popplerDir?.trim() || env.QIANDU_POPPLER_DIR?.trim();
  const explicitPopplerArchive =
    options.popplerArchivePath?.trim() || env.QIANDU_POPPLER_ARCHIVE?.trim();
  const stagePopplerDir = join(stageDir, 'poppler');
  let popplerSource: PopplerSource;
  if (explicitPopplerDir !== undefined) {
    stagePopplerFromDirectory(resolve(explicitPopplerDir), stagePopplerDir);
    popplerSource = 'directory';
  } else if (explicitPopplerArchive !== undefined) {
    const archivePath = resolve(explicitPopplerArchive);
    verifyPinnedPopplerArchive(archivePath);
    stagePopplerFromArchive(archivePath, stagePopplerDir);
    popplerSource = 'archive';
  } else {
    const archivePath = await ensurePinnedPopplerArchive({
      repoRoot,
      ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
      env,
      ...(options.fetchImpl !== undefined
        ? { fetchImpl: options.fetchImpl }
        : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
    stagePopplerFromArchive(archivePath, stagePopplerDir);
    popplerSource = 'pinned';
  }
  const stageLocalOcrDir = join(stageDir, LOCAL_PPOCR_BUNDLED_DIR_NAME);
  const explicitLocalOcrDir =
    options.localOcrDir?.trim() || env.QIANDU_LOCAL_OCR_DIR?.trim();
  const explicitLocalOcrArchive =
    options.localOcrSidecarArchivePath?.trim() ||
    env.QIANDU_LOCAL_OCR_SIDECAR_ARCHIVE?.trim();
  const explicitLocalOcrArchiveSha =
    options.localOcrSidecarSha256?.trim() ||
    env.QIANDU_LOCAL_OCR_SIDECAR_SHA256?.trim();
  const explicitLocalOcrWeightsDir =
    options.localOcrWeightsDir?.trim() ||
    env.QIANDU_LOCAL_OCR_WEIGHTS_DIR?.trim();
  const cachedLocalOcrDir = resolve(
    options.localOcrCacheDir?.trim() ||
      env.QIANDU_LOCAL_OCR_CACHE_DIR?.trim() ||
      join(repoRoot, 'node_modules', '.cache', 'qiandu-local-ocr'),
  );
  const cachedSidecarDir = join(cachedLocalOcrDir, 'sidecar');
  const cachedSidecarExe = join(
    cachedSidecarDir,
    `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`,
  );

  let localOcrSource: LocalOcrSource;
  let localOcrSidecarSha256: string;
  if (explicitLocalOcrDir !== undefined) {
    const sidecarSummary = stageLocalOcrSidecarFromDirectory(
      resolve(explicitLocalOcrDir),
      stageLocalOcrDir,
    );
    localOcrSidecarSha256 = sidecarSummary.sidecarSha256;
    localOcrSource = 'directory';
  } else if (explicitLocalOcrArchive !== undefined) {
    const sidecarSummary = stageLocalOcrSidecarFromArchive(
      resolve(explicitLocalOcrArchive),
      stageLocalOcrDir,
      explicitLocalOcrArchiveSha,
    );
    localOcrSidecarSha256 = sidecarSummary.sidecarSha256;
    localOcrSource = 'archive';
  } else if (existsSync(cachedSidecarExe)) {
    const sidecarSummary = stageLocalOcrSidecarFromDirectory(
      cachedSidecarDir,
      stageLocalOcrDir,
    );
    localOcrSidecarSha256 = sidecarSummary.sidecarSha256;
    localOcrSource = 'directory';
  } else if (process.platform === 'win32') {
    const sidecarSummary = buildLocalOcrSidecarFromSource({
      repoRoot,
      outDir: stageLocalOcrDir,
      env,
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
    localOcrSidecarSha256 = sidecarSummary.sidecarSha256;
    localOcrSource = 'source-build';
  } else {
    throw new Error(
      `Missing Windows local PP-OCRv6 sidecar binary (${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe). Run pnpm fetch:win-local-ocr on Windows, or set QIANDU_LOCAL_OCR_DIR / QIANDU_LOCAL_OCR_SIDECAR_ARCHIVE.`,
    );
  }

  const stageLocalOcrModelsDir = join(stageLocalOcrDir, 'models');
  const stageLocalOcrSmallDir = join(stageLocalOcrModelsDir, 'small');
  const bundledMediumDir =
    explicitLocalOcrDir !== undefined
      ? join(resolve(explicitLocalOcrDir), 'models', 'medium')
      : undefined;
  if (bundledMediumDir !== undefined && existsSync(bundledMediumDir)) {
    throw new Error(
      `Refusing to bundle PP-OCRv6 Medium weights from ${bundledMediumDir}; Windows portable zip only bundles Small weights.`,
    );
  }
  if (explicitLocalOcrDir !== undefined) {
    for (const entry of readdirSync(resolve(explicitLocalOcrDir), {
      withFileTypes: true,
    })) {
      if (isMediumWeightFilename(entry.name)) {
        throw new Error(
          `Refusing to bundle PP-OCRv6 Medium weight "${entry.name}" from ${resolve(explicitLocalOcrDir)}.`,
        );
      }
    }
  }

  let weightsSourceDir: string;
  if (explicitLocalOcrWeightsDir !== undefined) {
    weightsSourceDir = resolve(explicitLocalOcrWeightsDir);
  } else if (
    explicitLocalOcrDir !== undefined &&
    existsSync(join(resolve(explicitLocalOcrDir), 'models', 'small'))
  ) {
    weightsSourceDir = join(resolve(explicitLocalOcrDir), 'models', 'small');
  } else {
    weightsSourceDir = await ensurePinnedLocalOcrSmallWeights({
      repoRoot,
      cacheDir: cachedLocalOcrDir,
      env,
      ...(options.fetchImpl !== undefined
        ? { fetchImpl: options.fetchImpl }
        : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
      ...(options.localOcrSha256Overrides !== undefined
        ? { expectedSha256Overrides: options.localOcrSha256Overrides }
        : {}),
    });
  }
  stageLocalOcrWeightsFromDirectory(weightsSourceDir, stageLocalOcrSmallDir, {
    ...(options.localOcrSha256Overrides !== undefined
      ? { expectedSha256Overrides: options.localOcrSha256Overrides }
      : {}),
  });

  const localOcrNotices = buildLocalOcrThirdPartyNotices({
    sidecarSource: localOcrSource,
    sidecarSha256: localOcrSidecarSha256,
  });
  writeFileSync(
    join(stageLocalOcrDir, 'THIRD-PARTY-NOTICES.md'),
    localOcrNotices,
  );
  const popplerNotices = readFileSync(
    join(stagePopplerDir, 'THIRD-PARTY-NOTICES.md'),
    'utf8',
  );
  writeFileSync(
    join(stageDir, 'THIRD-PARTY-NOTICES.md'),
    mergeThirdPartyNotices({ popplerNotices, localOcrNotices }),
  );

  assertNoSymlinks(stageDir);
  options.log?.(
    `staged Windows resources at ${stageDir} (${String(promptNames.length)} prompts, runtime packages: ${copiedPackages.join(', ')}, Poppler source: ${popplerSource}, local PP-OCRv6 source: ${localOcrSource})`,
  );
  return { stageDir, popplerSource, localOcrSource };
}

export const UPDATE_MANIFEST_FILENAME = 'latest-win-x64.json';

interface WinUpdateManifest {
  readonly version: string;
  readonly tag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly size: number;
  readonly releaseNotes: string;
  readonly publishedAt: string;
}

interface WriteUpdateManifestOptions {
  readonly zipPath: string;
  readonly version: string;
  readonly tag?: string;
  readonly sha256?: string;
  readonly releaseNotes?: string;
  readonly publishedAt?: string;
}

interface VerifyUpdateManifestResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly manifest?: WinUpdateManifest;
}

export function writeSha256Sums(zipPath: string): {
  readonly checksumsPath: string;
  readonly checksum: string;
} {
  const resolvedZip = resolve(zipPath);
  if (!existsSync(resolvedZip) || !statSync(resolvedZip).isFile()) {
    throw new Error(`Packaged zip archive not found: ${resolvedZip}`);
  }
  const checksum = computeFileSha256(resolvedZip);
  const checksumsPath = join(dirname(resolvedZip), 'SHA256SUMS.txt');
  writeFileSync(
    checksumsPath,
    `${checksum}  ${basename(resolvedZip)}\n`,
    'utf8',
  );
  return { checksumsPath, checksum };
}

export function writeUpdateManifest(options: WriteUpdateManifestOptions): {
  readonly manifestPath: string;
  readonly manifest: WinUpdateManifest;
} {
  const resolvedZip = resolve(options.zipPath);
  if (!existsSync(resolvedZip) || !statSync(resolvedZip).isFile()) {
    throw new Error(`Packaged zip archive not found: ${resolvedZip}`);
  }
  const rawVersion = options.version.trim();
  if (rawVersion.length === 0) {
    throw new Error('Update manifest version is empty.');
  }
  const validated = assertReleaseTagMatchesVersion(
    options.tag ?? `v${rawVersion}`,
    rawVersion,
  );
  const publishedAt = options.publishedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(publishedAt))) {
    throw new Error(
      `Invalid publishedAt timestamp for update manifest: "${publishedAt}".`,
    );
  }
  const sha256 = (options.sha256 ?? computeFileSha256(resolvedZip))
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`Invalid SHA-256 digest for update manifest: "${sha256}".`);
  }
  const manifest: WinUpdateManifest = {
    version: validated.version,
    tag: validated.tag,
    assetName: basename(resolvedZip),
    sha256,
    size: statSync(resolvedZip).size,
    releaseNotes: options.releaseNotes ?? '',
    publishedAt,
  };
  const manifestPath = join(dirname(resolvedZip), UPDATE_MANIFEST_FILENAME);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifestPath, manifest };
}

export function verifyUpdateManifest(options: {
  readonly manifestPath: string;
  readonly zipPath: string;
  readonly expectedVersion?: string;
  readonly expectedTag?: string;
}): VerifyUpdateManifestResult {
  const resolvedManifest = resolve(options.manifestPath);
  const resolvedZip = resolve(options.zipPath);
  const violations: string[] = [];

  if (!existsSync(resolvedZip) || !statSync(resolvedZip).isFile()) {
    return {
      ok: false,
      violations: [`Packaged zip archive not found: ${resolvedZip}`],
    };
  }
  if (!existsSync(resolvedManifest) || !statSync(resolvedManifest).isFile()) {
    return {
      ok: false,
      violations: [`Update manifest not found: ${resolvedManifest}`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedManifest, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      violations: [
        `Invalid JSON in update manifest ${resolvedManifest}: ${errorMessage(error)}`,
      ],
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      violations: [
        `Expected a JSON object update manifest at ${resolvedManifest}.`,
      ],
    };
  }

  const record = parsed as Record<string, unknown>;
  const version =
    typeof record.version === 'string' ? record.version.trim() : '';
  const tag = typeof record.tag === 'string' ? record.tag.trim() : '';
  const assetName =
    typeof record.assetName === 'string' ? record.assetName : '';
  const sha256 = typeof record.sha256 === 'string' ? record.sha256.trim() : '';
  const size = record.size;
  const releaseNotes = record.releaseNotes;
  const publishedAt =
    typeof record.publishedAt === 'string' ? record.publishedAt.trim() : '';

  if (version.length === 0) {
    violations.push(
      'Update manifest field "version" must be a non-empty string.',
    );
  } else if (
    options.expectedVersion !== undefined &&
    version !== options.expectedVersion.trim()
  ) {
    violations.push(
      `Update manifest version "${version}" does not match expected version "${options.expectedVersion.trim()}".`,
    );
  }

  if (tag.length === 0) {
    violations.push('Update manifest field "tag" must be a non-empty string.');
  } else {
    if (version.length > 0) {
      try {
        assertReleaseTagMatchesVersion(tag, version);
      } catch (error) {
        violations.push(
          `Update manifest tag/version mismatch: ${errorMessage(error)}`,
        );
      }
    }
    if (
      options.expectedTag !== undefined &&
      tag !== options.expectedTag.trim()
    ) {
      violations.push(
        `Update manifest tag "${tag}" does not match expected tag "${options.expectedTag.trim()}".`,
      );
    }
  }

  const actualAssetName = basename(resolvedZip);
  if (assetName !== actualAssetName) {
    violations.push(
      `Update manifest assetName "${assetName}" does not match packaged zip filename "${actualAssetName}".`,
    );
  }

  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    violations.push(
      `Update manifest field "sha256" must be a 64-character lowercase hex digest (got "${sha256}").`,
    );
  } else {
    const actualSha = computeFileSha256(resolvedZip);
    if (sha256 !== actualSha) {
      violations.push(
        `Update manifest sha256 "${sha256}" does not match actual zip SHA-256 "${actualSha}".`,
      );
    }
  }

  const actualSize = statSync(resolvedZip).size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    violations.push(
      `Update manifest field "size" must be a positive integer byte count (got ${JSON.stringify(size)}).`,
    );
  } else if (size !== actualSize) {
    violations.push(
      `Update manifest size ${String(size)} does not match actual zip byte size ${String(actualSize)}.`,
    );
  }

  if (typeof releaseNotes !== 'string') {
    violations.push('Update manifest field "releaseNotes" must be a string.');
  }

  if (publishedAt.length === 0 || Number.isNaN(Date.parse(publishedAt))) {
    violations.push(
      `Update manifest field "publishedAt" must be a valid ISO timestamp (got "${publishedAt}").`,
    );
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  return {
    ok: true,
    violations: [],
    manifest: {
      version,
      tag,
      assetName,
      sha256,
      size: size as number,
      releaseNotes: releaseNotes as string,
      publishedAt,
    },
  };
}

export function readDesktopPackageVersion(repoRoot: string): string {
  const manifestPath = join(
    resolve(repoRoot),
    'apps',
    'desktop',
    'package.json',
  );
  const manifest = readPackageManifest(manifestPath);
  const version = manifest.version?.trim();
  if (version === undefined || version.length === 0) {
    throw new Error(`Missing "version" field in ${manifestPath}.`);
  }
  return version;
}

export function assertReleaseTagMatchesVersion(
  releaseTag: string,
  packageVersion: string,
): { readonly version: string; readonly tag: string } {
  const normalizedVersion = packageVersion.trim();
  if (normalizedVersion.length === 0) {
    throw new Error('Package version is empty.');
  }
  const normalizedTag = releaseTag.trim();
  if (normalizedTag.length === 0) {
    throw new Error(`Release tag is empty (expected "v${normalizedVersion}").`);
  }
  if (!normalizedTag.startsWith('v')) {
    throw new Error(
      `Release tag "${normalizedTag}" must start with "v" (expected "v${normalizedVersion}").`,
    );
  }
  const tagVersion = normalizedTag.slice(1);
  if (tagVersion !== normalizedVersion) {
    throw new Error(
      `Release tag "${normalizedTag}" (version "${tagVersion}") does not match @qiandu/desktop package.json version "${normalizedVersion}".`,
    );
  }
  return { version: normalizedVersion, tag: normalizedTag };
}

export function findPackagedZip(outputDir: string): string {
  const resolvedDir = resolve(outputDir);
  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    throw new Error(
      `Windows packaging output directory does not exist: ${resolvedDir}`,
    );
  }
  const zipNames = readdirSync(resolvedDir)
    .filter((name) => name.toLowerCase().endsWith('.zip'))
    .sort();
  if (zipNames.length === 0) {
    throw new Error(
      `No Windows portable .zip artifact found in packaging output directory: ${resolvedDir}`,
    );
  }
  if (zipNames.length > 1) {
    throw new Error(
      `Expected exactly one Windows portable .zip artifact in ${resolvedDir}, found ${String(zipNames.length)}: ${zipNames.join(', ')}`,
    );
  }
  return join(resolvedDir, zipNames[0] ?? '');
}
