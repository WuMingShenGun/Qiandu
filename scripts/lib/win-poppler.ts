import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { computeFileSha256 } from './file-hash.ts';
import {
  isSafeZipEntryPath,
  openZipArchive,
  type ZipArchive,
  type ZipEntry,
} from './zip-archive.ts';

export const WINDOWS_POPPLER_PIN = {
  projectName: 'Poppler',
  repository: 'oschwartz10612/poppler-windows',
  version: '26.09.0',
  releaseTag: 'v26.09.0-0',
  archiveName: 'Release-26.09.0-0.zip',
  downloadUrl:
    'https://github.com/oschwartz10612/poppler-windows/releases/download/v26.09.0-0/Release-26.09.0-0.zip',
  sha256: '7a6f256a0ddf7536182246a5733331bf4677cbcc34f4663774947ad34556c8d0',
  license: 'GPL-2.0-or-later',
} as const;

const THIRD_PARTY_NOTICES_FILENAME = 'THIRD-PARTY-NOTICES.md';

interface StagedPopplerSummary {
  readonly destDir: string;
  readonly dllCount: number;
  readonly hasShareData: boolean;
}

interface EnsurePinnedPopplerOptions {
  readonly repoRoot: string;
  readonly cacheDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (message: string) => void;
}

interface PopplerArchiveInspection {
  readonly binPrefix: string;
  readonly dllCount: number;
  readonly sharePrefix?: string;
}

function buildThirdPartyNotices(): string {
  return [
    '# Third-Party Notices',
    '',
    'Qiandu (潜读) is distributed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). The full license text ships as `LICENSE` in the package root.',
    '',
    '## Bundled Poppler for Windows (`pdftoppm.exe`)',
    '',
    'This portable package bundles the Windows `pdftoppm.exe` binary and its companion DLLs so scanned PDF pages can be rasterized for OCR without any external Poppler installation. `pdftoppm.exe` is invoked as a separate executable process by the local Qiandu server.',
    '',
    `- Project: ${WINDOWS_POPPLER_PIN.projectName} (https://poppler.freedesktop.org/)`,
    `- Windows build source: https://github.com/${WINDOWS_POPPLER_PIN.repository} (packaging scripts under the MIT License)`,
    `- Pinned release: ${WINDOWS_POPPLER_PIN.releaseTag} (Poppler ${WINDOWS_POPPLER_PIN.version})`,
    `- Pinned archive: ${WINDOWS_POPPLER_PIN.downloadUrl}`,
    `- Archive file: ${WINDOWS_POPPLER_PIN.archiveName}`,
    `- Archive SHA-256: ${WINDOWS_POPPLER_PIN.sha256}`,
    `- Poppler license: ${WINDOWS_POPPLER_PIN.license} (GNU General Public License v2 or later); see \`resources/poppler/share/poppler/COPYING*\` for license texts and data file notices shipped with Poppler.`,
    '- Companion DLLs are distributed unmodified from the same pinned Windows build and remain under their respective open-source licenses (for example LGPL, MPL, BSD-style, and GPL-compatible terms as shipped upstream).',
    '',
    '## Runtime JavaScript dependencies',
    '',
    'The staged server runtime dependencies under `resources/server/node_modules/` (`@qiandu/shared`, `ts-fsrs`, `@open-spaced-repetition/srs-kit`, `pdfjs-dist`, `undici`) retain their own package metadata and license files.',
    '',
  ].join('\n');
}

function resetDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function verifyPinnedPopplerArchive(
  archivePath: string,
  expectedSha256: string = WINDOWS_POPPLER_PIN.sha256,
): string {
  const actual = computeFileSha256(archivePath);
  const expected = expectedSha256.trim().toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `Pinned Poppler archive SHA-256 mismatch for ${archivePath}: expected ${expected}, got ${actual}. Expected ${WINDOWS_POPPLER_PIN.repository} ${WINDOWS_POPPLER_PIN.releaseTag} from ${WINDOWS_POPPLER_PIN.downloadUrl}.`,
    );
  }
  return actual;
}

function isPopplerBinaryFile(entry: ZipEntry): boolean {
  return !entry.isDirectory && !entry.isSymlink;
}

function inspectPopplerArchive(
  archive: ZipArchive,
  archivePath: string,
): PopplerArchiveInspection {
  const fileEntries = archive.entries.filter(isPopplerBinaryFile);
  const pdftoppmCandidates = fileEntries.filter((entry) => {
    const lowerPath = entry.path.toLowerCase();
    return (
      lowerPath === 'pdftoppm.exe' || lowerPath.endsWith('/bin/pdftoppm.exe')
    );
  });
  if (pdftoppmCandidates.length !== 1) {
    throw new Error(
      `Poppler archive ${archivePath} must contain exactly one pdftoppm.exe binary (found ${pdftoppmCandidates.length}). Expected ${WINDOWS_POPPLER_PIN.repository} ${WINDOWS_POPPLER_PIN.releaseTag}.`,
    );
  }
  const pdftoppmEntry = pdftoppmCandidates[0];
  if (pdftoppmEntry === undefined || !isSafeZipEntryPath(pdftoppmEntry.path)) {
    throw new Error(
      `Poppler archive ${archivePath} contains an unsafe pdftoppm.exe entry path.`,
    );
  }
  const binPrefix = pdftoppmEntry.path.slice(0, -'pdftoppm.exe'.length);
  const dllEntries = fileEntries.filter((entry) => {
    if (!entry.path.startsWith(binPrefix)) {
      return false;
    }
    const relative = entry.path.slice(binPrefix.length);
    return !relative.includes('/') && relative.toLowerCase().endsWith('.dll');
  });
  if (dllEntries.length === 0) {
    throw new Error(
      `Poppler archive ${archivePath} has no companion *.dll files next to pdftoppm.exe; the Windows binary cannot run without them.`,
    );
  }
  let sharePrefix: string | undefined;
  for (const entry of fileEntries) {
    const normalized = `/${entry.path}`;
    const markerIndex = normalized.indexOf('/share/poppler/');
    if (markerIndex >= 0) {
      sharePrefix = normalized.slice(1, markerIndex + '/share/poppler/'.length);
      break;
    }
  }
  return {
    binPrefix,
    dllCount: dllEntries.length,
    ...(sharePrefix !== undefined ? { sharePrefix } : {}),
  };
}

function inspectPopplerArchiveFile(
  archivePath: string,
): PopplerArchiveInspection {
  return inspectPopplerArchive(openZipArchive(archivePath), archivePath);
}

export async function ensurePinnedPopplerArchive(
  options: EnsurePinnedPopplerOptions,
): Promise<string> {
  const env = options.env ?? process.env;
  const cacheDirectory = resolve(
    options.cacheDir?.trim() ||
      env.QIANDU_POPPLER_CACHE_DIR?.trim() ||
      join(options.repoRoot, 'node_modules', '.cache', 'qiandu-poppler'),
  );
  mkdirSync(cacheDirectory, { recursive: true });
  const archivePath = join(cacheDirectory, WINDOWS_POPPLER_PIN.archiveName);
  const log = options.log ?? (() => undefined);

  if (existsSync(archivePath)) {
    try {
      verifyPinnedPopplerArchive(archivePath);
      inspectPopplerArchiveFile(archivePath);
      log(
        `using cached verified Poppler ${WINDOWS_POPPLER_PIN.releaseTag} archive at ${archivePath}`,
      );
      return archivePath;
    } catch (error) {
      log(
        `cached Poppler archive failed verification (${errorMessage(error)}); downloading a fresh copy`,
      );
      rmSync(archivePath, { force: true });
    }
  }

  log(
    `downloading pinned Windows Poppler ${WINDOWS_POPPLER_PIN.releaseTag} from ${WINDOWS_POPPLER_PIN.downloadUrl}`,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(WINDOWS_POPPLER_PIN.downloadUrl, {
    redirect: 'follow',
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download pinned Poppler archive from ${WINDOWS_POPPLER_PIN.downloadUrl}: HTTP ${String(response.status)} ${response.statusText}`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const temporaryPath = `${archivePath}.${String(process.pid)}.download`;
  try {
    writeFileSync(temporaryPath, bytes);
    const actual = verifyPinnedPopplerArchive(temporaryPath);
    inspectPopplerArchiveFile(temporaryPath);
    rmSync(archivePath, { force: true });
    renameSync(temporaryPath, archivePath);
    log(
      `downloaded and verified Poppler ${WINDOWS_POPPLER_PIN.releaseTag} (SHA-256 ${actual}) at ${archivePath}`,
    );
    return archivePath;
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function isDirectory(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isPopplerBinary(candidate: string): boolean {
  return statSync(candidate, { throwIfNoEntry: false })?.isFile() === true;
}

function hasPopplerBinary(binDirectory: string): boolean {
  return isPopplerBinary(join(binDirectory, 'pdftoppm.exe'));
}

function findPopplerBinDir(sourceRoot: string): string | undefined {
  for (const relative of ['Library/bin', 'bin', '.']) {
    const candidate =
      relative === '.' ? sourceRoot : join(sourceRoot, relative);
    if (isDirectory(candidate) && hasPopplerBinary(candidate)) {
      return candidate;
    }
  }
  let children: string[];
  try {
    children = readdirSync(sourceRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  for (const childName of children) {
    for (const relative of ['Library/bin', 'bin']) {
      const candidate = join(sourceRoot, childName, relative);
      if (isDirectory(candidate) && hasPopplerBinary(candidate)) {
        return candidate;
      }
    }
    const flatCandidate = join(sourceRoot, childName);
    if (hasPopplerBinary(flatCandidate)) {
      return flatCandidate;
    }
  }
  return undefined;
}

function findPopplerShareDir(
  sourceRoot: string,
  binDirectory: string,
): string | undefined {
  const candidates = [
    join(binDirectory, '..', '..', 'share', 'poppler'),
    join(binDirectory, '..', 'share', 'poppler'),
    join(sourceRoot, 'share', 'poppler'),
    join(sourceRoot, 'Library', 'share', 'poppler'),
    join(binDirectory, 'share', 'poppler'),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    if (isDirectory(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

export function stagePopplerFromDirectory(
  sourceDir: string,
  destDir: string,
): StagedPopplerSummary {
  const sourceRoot = resolve(sourceDir);
  if (!isDirectory(sourceRoot)) {
    throw new Error(
      `Bundled Poppler source directory does not exist: ${sourceRoot}. Set QIANDU_POPPLER_DIR to an extracted ${WINDOWS_POPPLER_PIN.repository} ${WINDOWS_POPPLER_PIN.releaseTag} archive.`,
    );
  }
  const binDirectory = findPopplerBinDir(sourceRoot);
  if (binDirectory === undefined) {
    throw new Error(
      `Unable to locate pdftoppm.exe under ${sourceRoot}. Set QIANDU_POPPLER_DIR to an extracted ${WINDOWS_POPPLER_PIN.repository} ${WINDOWS_POPPLER_PIN.releaseTag} archive (expects Library/bin/pdftoppm.exe plus companion *.dll files).`,
    );
  }
  const dllNames = readdirSync(binDirectory, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.dll'),
    )
    .map((entry) => entry.name)
    .sort();
  if (dllNames.length === 0) {
    throw new Error(
      `Poppler directory ${binDirectory} contains pdftoppm.exe but no companion *.dll files; the Windows binary cannot run without them.`,
    );
  }
  const resolvedDest = resolve(destDir);
  resetDirectory(resolvedDest);
  cpSync(
    join(binDirectory, 'pdftoppm.exe'),
    join(resolvedDest, 'pdftoppm.exe'),
  );
  for (const dllName of dllNames) {
    cpSync(join(binDirectory, dllName), join(resolvedDest, dllName));
  }
  const shareDirectory = findPopplerShareDir(sourceRoot, binDirectory);
  if (shareDirectory !== undefined) {
    cpSync(shareDirectory, join(resolvedDest, 'share', 'poppler'), {
      recursive: true,
      dereference: true,
    });
  }
  writeFileSync(
    join(resolvedDest, THIRD_PARTY_NOTICES_FILENAME),
    buildThirdPartyNotices(),
  );
  return {
    destDir: resolvedDest,
    dllCount: dllNames.length,
    hasShareData: shareDirectory !== undefined,
  };
}

export function stagePopplerFromArchive(
  archivePath: string,
  destDir: string,
): StagedPopplerSummary {
  const resolvedArchive = resolve(archivePath);
  if (!existsSync(resolvedArchive)) {
    throw new Error(
      `Pinned Poppler archive does not exist: ${resolvedArchive}. Run pnpm fetch:win-poppler first.`,
    );
  }
  const archive = openZipArchive(resolvedArchive);
  const inspection = inspectPopplerArchive(archive, resolvedArchive);
  const resolvedDest = resolve(destDir);
  resetDirectory(resolvedDest);

  let writtenDlls = 0;
  for (const entry of archive.entries) {
    if (
      !isPopplerBinaryFile(entry) ||
      !entry.path.startsWith(inspection.binPrefix)
    ) {
      continue;
    }
    const relative = entry.path.slice(inspection.binPrefix.length);
    if (relative.includes('/')) {
      continue;
    }
    const lowerRelative = relative.toLowerCase();
    if (lowerRelative !== 'pdftoppm.exe' && !lowerRelative.endsWith('.dll')) {
      continue;
    }
    if (!isSafeZipEntryPath(entry.path)) {
      throw new Error(
        `Poppler archive contains an unsafe entry path: ${entry.path}`,
      );
    }
    writeFileSync(join(resolvedDest, relative), archive.readEntry(entry));
    if (lowerRelative.endsWith('.dll')) {
      writtenDlls += 1;
    }
  }
  if (!isPopplerBinary(join(resolvedDest, 'pdftoppm.exe'))) {
    throw new Error(
      `Failed to extract pdftoppm.exe from Poppler archive ${resolvedArchive}.`,
    );
  }

  let hasShareData = false;
  if (inspection.sharePrefix !== undefined) {
    const sharePrefix = inspection.sharePrefix;
    for (const entry of archive.entries) {
      if (!isPopplerBinaryFile(entry) || !entry.path.startsWith(sharePrefix)) {
        continue;
      }
      const relative = entry.path.slice(sharePrefix.length);
      if (relative.length === 0) {
        continue;
      }
      if (!isSafeZipEntryPath(entry.path)) {
        throw new Error(
          `Poppler archive contains an unsafe entry path: ${entry.path}`,
        );
      }
      const targetPath = join(
        resolvedDest,
        'share',
        'poppler',
        ...relative.split('/'),
      );
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, archive.readEntry(entry));
      hasShareData = true;
    }
  }

  writeFileSync(
    join(resolvedDest, THIRD_PARTY_NOTICES_FILENAME),
    buildThirdPartyNotices(),
  );
  return { destDir: resolvedDest, dllCount: writtenDlls, hasShareData };
}
