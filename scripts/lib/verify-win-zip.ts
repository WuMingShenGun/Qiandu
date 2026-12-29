import { existsSync, readdirSync, statSync } from 'node:fs';
import {
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
} from '../../packages/shared/src/local-ppocr-manifest.ts';
import { REQUIRED_WEB_DIST_FILES } from './build-artifacts-gate.ts';
import { isMediumWeightFilename } from './win-local-ocr.ts';
import { WINDOWS_POPPLER_PIN } from './win-poppler.ts';
import {
  isSafeZipEntryPath,
  openZipArchive,
  type ZipEntry,
} from './zip-archive.ts';

export interface VerifyWinZipResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly entryCount: number;
  readonly appRoot: string;
}

const REQUIRED_RUNTIME_PACKAGES = [
  {
    name: '@qiandu/shared',
    files: ['dist/index.js'],
  },
  {
    name: 'ts-fsrs',
    files: ['dist/index.mjs'],
  },
  {
    name: '@open-spaced-repetition/srs-kit',
    files: ['dist/esm/index.js'],
  },
  {
    name: 'pdfjs-dist',
    files: ['legacy/build/pdf.mjs'],
  },
  {
    name: 'undici',
    files: ['index.js'],
  },
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function verifyWinPortableZip(options: {
  readonly zipPath: string;
  readonly promptsDir: string;
}): VerifyWinZipResult {
  const { zipPath, promptsDir } = options;
  let archive: ReturnType<typeof openZipArchive>;
  try {
    archive = openZipArchive(zipPath);
  } catch (error) {
    return {
      ok: false,
      violations: [
        `Unable to read ZIP archive ${zipPath}: ${errorMessage(error)}`,
      ],
      entryCount: 0,
      appRoot: '',
    };
  }

  const violations: string[] = [];
  const entries = archive.entries;
  const fileEntries = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (!isSafeZipEntryPath(entry.path)) {
      violations.push(`Unsafe ZIP entry path: ${entry.path}`);
    }
    if (entry.isSymlink) {
      violations.push(`ZIP entry is a symbolic link: ${entry.path}`);
    }
    if (
      !entry.isDirectory &&
      !entry.isSymlink &&
      !fileEntries.has(entry.path)
    ) {
      fileEntries.set(entry.path, entry);
    }
  }

  let prefix = '';
  const executableCandidates = entries.filter(
    (entry) =>
      !entry.isDirectory &&
      !entry.isSymlink &&
      (entry.path === 'Qiandu.exe' || /^[^/]+\/Qiandu\.exe$/.test(entry.path)),
  );
  if (executableCandidates.length > 1) {
    violations.push(
      `Expected exactly one Qiandu.exe executable at the package root, found ${String(executableCandidates.length)}: ${executableCandidates.map((entry) => entry.path).join(', ')}`,
    );
  } else if (executableCandidates.length === 0) {
    violations.push(
      'Missing required executable: Qiandu.exe at the package root.',
    );
  } else {
    const executable = executableCandidates[0];
    if (executable !== undefined) {
      prefix = executable.path.slice(0, -'Qiandu.exe'.length);
      if (executable.uncompressedSize <= 0) {
        violations.push('Required executable is empty: Qiandu.exe');
      }
    }
  }
  if (executableCandidates.length === 0) {
    const serverEntry = entries.find(
      (entry) =>
        !entry.isDirectory &&
        (entry.path === 'resources/server/dist/main.js' ||
          /^[^/]+\/resources\/server\/dist\/main\.js$/.test(entry.path)),
    );
    if (serverEntry !== undefined) {
      prefix = serverEntry.path.slice(
        0,
        serverEntry.path.length - 'resources/server/dist/main.js'.length,
      );
    }
  }

  const fullPath = (relativePath: string): string => `${prefix}${relativePath}`;
  const getFile = (relativePath: string): ZipEntry | undefined =>
    fileEntries.get(fullPath(relativePath));
  const requireNonEmptyFile = (
    relativePath: string,
    kind: string,
  ): ZipEntry | undefined => {
    const entry = getFile(relativePath);
    if (entry === undefined) {
      violations.push(`Missing required ${kind}: ${relativePath}`);
      return undefined;
    }
    if (entry.uncompressedSize <= 0) {
      violations.push(`Required ${kind} is empty: ${relativePath}`);
      return undefined;
    }
    return entry;
  };
  const readEntryText = (
    entry: ZipEntry,
    relativePath: string,
  ): string | undefined => {
    try {
      return archive.readEntry(entry).toString('utf8');
    } catch (error) {
      violations.push(
        `Unable to read ${relativePath} from ZIP archive: ${errorMessage(error)}`,
      );
      return undefined;
    }
  };
  const checkPopplerNoticeContent = (
    entry: ZipEntry,
    relativePath: string,
  ): void => {
    const text = readEntryText(entry, relativePath);
    if (text === undefined) {
      return;
    }
    if (!text.includes('Poppler')) {
      violations.push(
        `${relativePath} must document the bundled Poppler attribution.`,
      );
    }
    if (!text.includes(WINDOWS_POPPLER_PIN.version)) {
      violations.push(
        `${relativePath} must record the pinned Poppler version ${WINDOWS_POPPLER_PIN.version}.`,
      );
    }
  };
  const checkLocalOcrNoticeContent = (
    entry: ZipEntry,
    relativePath: string,
  ): void => {
    const text = readEntryText(entry, relativePath);
    if (text === undefined) {
      return;
    }
    for (const requiredToken of [
      'PP-OCRv6',
      'ONNX Runtime',
      'Apache-2.0',
      'MIT',
      'oar-ocr',
    ]) {
      if (!text.includes(requiredToken)) {
        violations.push(
          `${relativePath} must declare "${requiredToken}" for the bundled local PP-OCRv6 runtime and weights.`,
        );
      }
    }
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      if (!text.includes(spec.sha256)) {
        violations.push(
          `${relativePath} must record the pinned SHA-256 ${spec.sha256} for ${spec.filename}.`,
        );
      }
    }
  };

  const rootNotice = requireNonEmptyFile(
    'THIRD-PARTY-NOTICES.md',
    'third-party notice file',
  );
  if (rootNotice !== undefined) {
    checkPopplerNoticeContent(rootNotice, 'THIRD-PARTY-NOTICES.md');
    checkLocalOcrNoticeContent(rootNotice, 'THIRD-PARTY-NOTICES.md');
  }
  requireNonEmptyFile('LICENSE', 'license file');
  requireNonEmptyFile('resources/server/dist/main.js', 'server build entry');
  const serverManifest = requireNonEmptyFile(
    'resources/server/package.json',
    'server runtime manifest',
  );
  if (serverManifest !== undefined) {
    const manifestText = readEntryText(
      serverManifest,
      'resources/server/package.json',
    );
    if (manifestText !== undefined) {
      try {
        const parsed: unknown = JSON.parse(manifestText);
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          (parsed as { type?: unknown }).type !== 'module'
        ) {
          violations.push(
            'resources/server/package.json must declare "type": "module".',
          );
        }
      } catch (error) {
        violations.push(
          `Invalid JSON in resources/server/package.json: ${errorMessage(error)}`,
        );
      }
    }
  }

  let promptNames: string[] = [];
  if (!existsSync(promptsDir) || !statSync(promptsDir).isDirectory()) {
    violations.push(
      `Prompt source directory not found for cross-check: ${promptsDir}`,
    );
  } else {
    promptNames = readdirSync(promptsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
    if (promptNames.length === 0) {
      violations.push(
        `Prompt source directory contains no .md prompt templates: ${promptsDir}`,
      );
    }
  }
  for (const promptName of promptNames) {
    requireNonEmptyFile(
      `resources/server/prompts/${promptName}`,
      'prompt template',
    );
  }

  for (const runtimePackage of REQUIRED_RUNTIME_PACKAGES) {
    const manifestPath = `resources/server/node_modules/${runtimePackage.name}/package.json`;
    const runtimeManifest = requireNonEmptyFile(
      manifestPath,
      `runtime dependency manifest (${runtimePackage.name})`,
    );
    if (runtimeManifest !== undefined) {
      const manifestText = readEntryText(runtimeManifest, manifestPath);
      if (manifestText !== undefined) {
        try {
          const parsed: unknown = JSON.parse(manifestText);
          if (
            typeof parsed !== 'object' ||
            parsed === null ||
            (parsed as { name?: unknown }).name !== runtimePackage.name
          ) {
            violations.push(
              `Runtime dependency manifest name mismatch: ${manifestPath}`,
            );
          }
        } catch (error) {
          violations.push(
            `Invalid JSON in ${manifestPath}: ${errorMessage(error)}`,
          );
        }
      }
    }
    for (const relativeFile of runtimePackage.files) {
      requireNonEmptyFile(
        `resources/server/node_modules/${runtimePackage.name}/${relativeFile}`,
        `runtime dependency file (${runtimePackage.name})`,
      );
    }
  }

  for (const webAsset of REQUIRED_WEB_DIST_FILES) {
    requireNonEmptyFile(`resources/web/dist/${webAsset}`, 'web build asset');
  }
  const standardFontsPrefix = fullPath(
    'resources/web/dist/pdfjs/standard_fonts/',
  );
  const hasStandardFont = entries.some(
    (entry) =>
      !entry.isDirectory &&
      !entry.isSymlink &&
      entry.path.startsWith(standardFontsPrefix) &&
      entry.uncompressedSize > 0,
  );
  if (!hasStandardFont) {
    violations.push(
      'Missing required web build asset directory: resources/web/dist/pdfjs/standard_fonts/ (must contain at least one font file).',
    );
  }

  requireNonEmptyFile(
    'resources/poppler/pdftoppm.exe',
    'bundled Poppler executable',
  );
  const popplerPrefix = fullPath('resources/poppler/');
  const dllEntries = entries.filter((entry) => {
    if (
      entry.isDirectory ||
      entry.isSymlink ||
      !entry.path.startsWith(popplerPrefix)
    ) {
      return false;
    }
    const relativePath = entry.path.slice(popplerPrefix.length);
    return (
      !relativePath.includes('/') && relativePath.toLowerCase().endsWith('.dll')
    );
  });
  if (dllEntries.length === 0) {
    violations.push(
      'Missing bundled Poppler companion DLLs: resources/poppler/*.dll must sit next to pdftoppm.exe.',
    );
  }
  for (const dllEntry of dllEntries) {
    if (dllEntry.uncompressedSize <= 0) {
      violations.push(
        `Required bundled Poppler DLL is empty: resources/poppler/${dllEntry.path.slice(popplerPrefix.length)}`,
      );
    }
  }
  const popplerNotice = requireNonEmptyFile(
    'resources/poppler/THIRD-PARTY-NOTICES.md',
    'bundled Poppler license notice',
  );
  if (popplerNotice !== undefined) {
    checkPopplerNoticeContent(
      popplerNotice,
      'resources/poppler/THIRD-PARTY-NOTICES.md',
    );
  }

  const localOcrExeRel = `resources/local-ocr/${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`;
  requireNonEmptyFile(localOcrExeRel, 'bundled local PP-OCRv6 executable');
  const localOcrPrefix = fullPath('resources/local-ocr/');
  const localOcrDllEntries = entries.filter((entry) => {
    if (
      entry.isDirectory ||
      entry.isSymlink ||
      !entry.path.startsWith(localOcrPrefix)
    ) {
      return false;
    }
    const relativePath = entry.path.slice(localOcrPrefix.length);
    return (
      !relativePath.includes('/') && relativePath.toLowerCase().endsWith('.dll')
    );
  });
  if (localOcrDllEntries.length === 0) {
    violations.push(
      `Missing bundled local PP-OCRv6 companion DLLs: resources/local-ocr/*.dll (such as onnxruntime.dll) must sit next to ${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe.`,
    );
  }
  for (const dllEntry of localOcrDllEntries) {
    if (dllEntry.uncompressedSize <= 0) {
      violations.push(
        `Required bundled local PP-OCRv6 DLL is empty: resources/local-ocr/${dllEntry.path.slice(localOcrPrefix.length)}`,
      );
    }
  }
  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    requireNonEmptyFile(
      `resources/local-ocr/models/small/${spec.filename}`,
      'bundled PP-OCRv6 Small weight',
    );
  }
  for (const entry of entries) {
    if (entry.isDirectory || !entry.path.startsWith(localOcrPrefix)) {
      continue;
    }
    const relativeUnderLocalOcr = entry.path.slice(localOcrPrefix.length);
    const segments = relativeUnderLocalOcr.split('/');
    const baseName = segments[segments.length - 1] ?? '';
    if (
      relativeUnderLocalOcr.toLowerCase().startsWith('models/medium/') ||
      isMediumWeightFilename(baseName)
    ) {
      violations.push(
        `PP-OCRv6 Medium weight must not be bundled in the Windows portable zip: ${entry.path}`,
      );
    }
  }
  const localOcrNotice = requireNonEmptyFile(
    'resources/local-ocr/THIRD-PARTY-NOTICES.md',
    'bundled local PP-OCRv6 license notice',
  );
  if (localOcrNotice !== undefined) {
    checkLocalOcrNoticeContent(
      localOcrNotice,
      'resources/local-ocr/THIRD-PARTY-NOTICES.md',
    );
  }

  for (const entry of entries) {
    const path = entry.path;
    if (path.length === 0) {
      continue;
    }
    const underPrefix = prefix.length > 0 && path.startsWith(prefix);
    const relativePath = underPrefix ? path.slice(prefix.length) : path;
    const segments = path.split('/').filter((segment) => segment.length > 0);
    const baseName = segments[segments.length - 1] ?? '';
    const lowerBaseName = baseName.toLowerCase();
    const firstSegment = relativePath.split('/')[0]?.toLowerCase() ?? '';
    if (
      firstSegment === 'data' ||
      firstSegment === 'secrets' ||
      firstSegment === 'logs'
    ) {
      violations.push(`Leaked runtime directory in ZIP archive: ${path}`);
    }
    if (
      /^\.env(?:\..+)?$/i.test(baseName) &&
      lowerBaseName !== '.env.example'
    ) {
      violations.push(`Leaked environment file in ZIP archive: ${path}`);
    }
    if (
      /\.(?:sqlite|sqlite-wal|sqlite-shm|sqlite-journal|db|db-wal|db-shm|db-journal)$/i.test(
        baseName,
      )
    ) {
      violations.push(`Leaked runtime database file in ZIP archive: ${path}`);
    }
    if (
      segments.some((segment) => segment === '.git' || segment === '.scratch')
    ) {
      violations.push(`Repository metadata leaked into ZIP archive: ${path}`);
    }
    if (
      lowerBaseName === 'agents.md' ||
      lowerBaseName === 'claude.md' ||
      lowerBaseName.endsWith('.local.md')
    ) {
      violations.push(`Local agent guidance leaked into ZIP archive: ${path}`);
    }
    const lowerPath = path.toLowerCase();
    if (lowerPath.endsWith('.msi')) {
      violations.push(
        `Unwanted Windows installer artifact inside ZIP archive: ${path}`,
      );
    }
    if (/(^|\/)nsis(-web)?(\/|$)/i.test(path) || /\.nsis\./i.test(path)) {
      violations.push(
        `Unwanted NSIS installer artifact inside ZIP archive: ${path}`,
      );
    }
    if (/(^|\/)uninstall[^/]*\.exe$/i.test(path)) {
      violations.push(
        `Unwanted uninstaller artifact inside ZIP archive: ${path}`,
      );
    }
    if (/(^|[\s._-])(setup|installer)\.exe$/i.test(path)) {
      violations.push(
        `Unwanted installer executable inside ZIP archive: ${path}`,
      );
    }
    if (/-portable\.exe$/i.test(path)) {
      violations.push(
        `Unwanted single-file portable executable inside ZIP archive: ${path}`,
      );
    }
    const isRootLevelFile =
      prefix.length > 0
        ? path.startsWith(prefix) &&
          !path.slice(prefix.length).endsWith('/') &&
          !path.slice(prefix.length).includes('/')
        : !path.endsWith('/') && !path.includes('/');
    if (
      isRootLevelFile &&
      !entry.isDirectory &&
      !entry.isSymlink &&
      lowerPath.endsWith('.exe') &&
      baseName !== 'Qiandu.exe'
    ) {
      violations.push(
        `Unexpected executable at package root (only Qiandu.exe is allowed): ${path}`,
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    entryCount: entries.length,
    appRoot: prefix,
  };
}
