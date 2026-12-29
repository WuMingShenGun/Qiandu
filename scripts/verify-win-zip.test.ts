import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_REGISTRY } from '../apps/server/src/cognitive/prompt-registry.ts';
import {
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
} from '../packages/shared/src/local-ppocr-manifest.ts';
import { REQUIRED_WEB_DIST_FILES } from './lib/build-artifacts-gate.ts';
import {
  verifyWinPortableZip,
  type VerifyWinZipResult,
} from './lib/verify-win-zip.ts';
import {
  buildLocalOcrThirdPartyNotices,
  mergeThirdPartyNotices,
} from './lib/win-local-ocr.ts';
import { WINDOWS_POPPLER_PIN } from './lib/win-poppler.ts';
import { writeZipArchive, type ZipWriteEntry } from './lib/zip-archive.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const promptsDir = join(repoRoot, 'apps', 'server', 'prompts');
const promptFiles = readdirSync(promptsDir)
  .filter((name) => name.endsWith('.md'))
  .sort();
const ROOT_PREFIX = 'Qiandu-0.1.0-win-x64-portable/';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function popplerNoticeText(): string {
  return [
    '# Third-Party Notices',
    '',
    `Poppler ${WINDOWS_POPPLER_PIN.version} (${WINDOWS_POPPLER_PIN.releaseTag})`,
    `Archive SHA-256: ${WINDOWS_POPPLER_PIN.sha256}`,
    'Poppler license: GPL-2.0-or-later',
    'Qiandu license: AGPL-3.0-only',
    '',
  ].join('\n');
}

function localOcrNoticeText(): string {
  return buildLocalOcrThirdPartyNotices({
    sidecarSource: 'source-build',
    sidecarSha256: 'a'.repeat(64),
  });
}

function noticeText(): string {
  return mergeThirdPartyNotices({
    popplerNotices: popplerNoticeText(),
    localOcrNotices: localOcrNoticeText(),
  });
}

function baseEntries(rootPrefix: string = ROOT_PREFIX): ZipWriteEntry[] {
  const full = (relPath: string): string => `${rootPrefix}${relPath}`;
  const entries: ZipWriteEntry[] = [
    { path: full('Qiandu.exe'), content: 'MZ-qiandu-portable-stub' },
    {
      path: full('LICENSE'),
      content: readFileSync(join(repoRoot, 'LICENSE'), 'utf8'),
    },
    { path: full('THIRD-PARTY-NOTICES.md'), content: noticeText() },
    {
      path: full('resources/server/dist/main.js'),
      content: "console.log('stub');\n",
    },
    {
      path: full('resources/server/package.json'),
      content: JSON.stringify({ name: '@qiandu/server', type: 'module' }),
    },
    {
      path: full('resources/server/node_modules/@qiandu/shared/package.json'),
      content: JSON.stringify({ name: '@qiandu/shared', type: 'module' }),
    },
    {
      path: full('resources/server/node_modules/@qiandu/shared/dist/index.js'),
      content: 'export {};\n',
    },
    {
      path: full('resources/server/node_modules/ts-fsrs/package.json'),
      content: JSON.stringify({ name: 'ts-fsrs', type: 'module' }),
    },
    {
      path: full('resources/server/node_modules/ts-fsrs/dist/index.mjs'),
      content: 'export {};\n',
    },
    {
      path: full(
        'resources/server/node_modules/@open-spaced-repetition/srs-kit/package.json',
      ),
      content: JSON.stringify({
        name: '@open-spaced-repetition/srs-kit',
        type: 'module',
      }),
    },
    {
      path: full(
        'resources/server/node_modules/@open-spaced-repetition/srs-kit/dist/esm/index.js',
      ),
      content: 'export {};\n',
    },
    {
      path: full('resources/server/node_modules/pdfjs-dist/package.json'),
      content: JSON.stringify({ name: 'pdfjs-dist' }),
    },
    {
      path: full(
        'resources/server/node_modules/pdfjs-dist/legacy/build/pdf.mjs',
      ),
      content: 'export {};\n',
    },
    {
      path: full('resources/server/node_modules/undici/package.json'),
      content: JSON.stringify({ name: 'undici' }),
    },
    {
      path: full('resources/server/node_modules/undici/index.js'),
      content: 'export {};\n',
    },
    {
      path: full('resources/poppler/pdftoppm.exe'),
      content: 'MZ-pdftoppm-stub',
    },
    {
      path: full('resources/poppler/poppler.dll'),
      content: 'MZ-poppler-dll-stub',
    },
    {
      path: full('resources/poppler/freetype.dll'),
      content: 'MZ-freetype-dll-stub',
    },
    {
      path: full('resources/poppler/THIRD-PARTY-NOTICES.md'),
      content: popplerNoticeText(),
    },
    {
      path: full('resources/poppler/share/poppler/COPYING'),
      content: 'GPL license text',
    },
    {
      path: full(
        `resources/local-ocr/${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`,
      ),
      content: 'MZ-local-ocr-stub',
    },
    {
      path: full('resources/local-ocr/onnxruntime.dll'),
      content: 'MZ-onnxruntime-dll-stub',
    },
    {
      path: full('resources/local-ocr/THIRD-PARTY-NOTICES.md'),
      content: localOcrNoticeText(),
    },
    ...LOCAL_PPOCR_MODELS.small.files.map((spec) => ({
      path: full(`resources/local-ocr/models/small/${spec.filename}`),
      content: `weight:${spec.filename}`,
    })),
    {
      path: full('resources/web/dist/pdfjs/standard_fonts/FoxitFixed.pfb'),
      content: 'font-stub',
    },
  ];
  for (const relPath of REQUIRED_WEB_DIST_FILES) {
    entries.push({
      path: full(`resources/web/dist/${relPath}`),
      content: `asset:${relPath}`,
    });
  }
  for (const promptFile of promptFiles) {
    entries.push({
      path: full(`resources/server/prompts/${promptFile}`),
      content: `# ${promptFile}\n`,
    });
  }
  return entries;
}

function withoutEntries(
  entries: readonly ZipWriteEntry[],
  relativePaths: readonly string[],
  rootPrefix: string = ROOT_PREFIX,
): ZipWriteEntry[] {
  const targets = new Set(
    relativePaths.map((relPath) => `${rootPrefix}${relPath}`),
  );
  return entries.filter((entry) => !targets.has(entry.path));
}

function withExtraEntries(
  entries: readonly ZipWriteEntry[],
  extraEntries: readonly ZipWriteEntry[],
  rootPrefix: string = ROOT_PREFIX,
): ZipWriteEntry[] {
  return [
    ...entries,
    ...extraEntries.map((entry) => ({
      ...entry,
      path: `${rootPrefix}${entry.path}`,
    })),
  ];
}

function replaceEntryContent(
  entries: readonly ZipWriteEntry[],
  relativePath: string,
  content: string,
  rootPrefix: string = ROOT_PREFIX,
): ZipWriteEntry[] {
  const target = `${rootPrefix}${relativePath}`;
  return entries.map((entry) =>
    entry.path === target ? { ...entry, content } : entry,
  );
}

function writeTempZip(entries: readonly ZipWriteEntry[]): string {
  const dir = makeTempDir('qiandu-win-zip-');
  const zipPath = join(dir, 'Qiandu-test.zip');
  writeFileSync(zipPath, writeZipArchive(entries));
  return zipPath;
}

function verifyEntries(entries: readonly ZipWriteEntry[]): VerifyWinZipResult {
  return verifyWinPortableZip({ zipPath: writeTempZip(entries), promptsDir });
}

describe('Windows portable zip completeness smoke verifier', () => {
  it('passes for a complete portable archive with a top-level folder', () => {
    expect(promptFiles).toHaveLength(PROMPT_REGISTRY.length);
    const result = verifyEntries(baseEntries());
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.appRoot).toBe(ROOT_PREFIX);
    expect(result.entryCount).toBeGreaterThan(50);
  });

  it('passes for a complete flat-root portable archive', () => {
    const result = verifyEntries(baseEntries(''));
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.appRoot).toBe('');
  });

  it('does not flag .env.example while still rejecting real .env files', () => {
    const entries = withExtraEntries(baseEntries(), [
      { path: '.env.example', content: 'QIANDU_PORT=3721\n' },
    ]);
    expect(verifyEntries(entries).ok).toBe(true);
  });

  it('fails when Qiandu.exe is missing', () => {
    const result = verifyEntries(withoutEntries(baseEntries(), ['Qiandu.exe']));
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) => violation.includes('Qiandu.exe')),
    ).toBe(true);
  });

  const missingRequiredFiles = [
    {
      label: 'server entry',
      relativePath: 'resources/server/dist/main.js',
      expectedText: 'resources/server/dist/main.js',
    },
    {
      label: 'server runtime manifest',
      relativePath: 'resources/server/package.json',
      expectedText: 'resources/server/package.json',
    },
    {
      label: 'web index.html',
      relativePath: 'resources/web/dist/index.html',
      expectedText: 'resources/web/dist/index.html',
    },
    {
      label: 'PDF.js jbig2 wasm',
      relativePath: 'resources/web/dist/pdfjs/wasm/jbig2.wasm',
      expectedText: 'resources/web/dist/pdfjs/wasm/jbig2.wasm',
    },
    {
      label: 'PDF.js openjpeg wasm',
      relativePath: 'resources/web/dist/pdfjs/wasm/openjpeg.wasm',
      expectedText: 'resources/web/dist/pdfjs/wasm/openjpeg.wasm',
    },
    {
      label: 'PDF.js qcms wasm',
      relativePath: 'resources/web/dist/pdfjs/wasm/qcms_bg.wasm',
      expectedText: 'resources/web/dist/pdfjs/wasm/qcms_bg.wasm',
    },
    {
      label: 'PDF.js cmap',
      relativePath: 'resources/web/dist/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap',
      expectedText: 'resources/web/dist/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap',
    },
    {
      label: 'PDF.js ICC profile',
      relativePath: 'resources/web/dist/pdfjs/iccs/CGATS001Compat-v2-micro.icc',
      expectedText: 'resources/web/dist/pdfjs/iccs/CGATS001Compat-v2-micro.icc',
    },
    {
      label: '@qiandu/shared dist entry',
      relativePath:
        'resources/server/node_modules/@qiandu/shared/dist/index.js',
      expectedText: '@qiandu/shared',
    },
    {
      label: 'ts-fsrs entry',
      relativePath: 'resources/server/node_modules/ts-fsrs/dist/index.mjs',
      expectedText: 'ts-fsrs',
    },
    {
      label: 'srs-kit entry',
      relativePath:
        'resources/server/node_modules/@open-spaced-repetition/srs-kit/dist/esm/index.js',
      expectedText: '@open-spaced-repetition/srs-kit',
    },
    {
      label: 'pdfjs-dist server entry',
      relativePath:
        'resources/server/node_modules/pdfjs-dist/legacy/build/pdf.mjs',
      expectedText: 'pdfjs-dist',
    },
    {
      label: 'undici entry',
      relativePath: 'resources/server/node_modules/undici/index.js',
      expectedText: 'undici',
    },
    {
      label: 'root third-party notices',
      relativePath: 'THIRD-PARTY-NOTICES.md',
      expectedText: 'THIRD-PARTY-NOTICES.md',
    },
    {
      label: 'root LICENSE',
      relativePath: 'LICENSE',
      expectedText: 'LICENSE',
    },
  ];

  it.each(missingRequiredFiles)(
    'fails loudly when $label is missing',
    ({ relativePath, expectedText }) => {
      const result = verifyEntries(
        withoutEntries(baseEntries(), [relativePath]),
      );
      expect(result.ok).toBe(false);
      const combined = result.violations.join('\n');
      expect(combined).toContain(expectedText);
    },
  );

  it('fails when standard_fonts has no font files', () => {
    const result = verifyEntries(
      withoutEntries(baseEntries(), [
        'resources/web/dist/pdfjs/standard_fonts/FoxitFixed.pfb',
      ]),
    );
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) =>
        violation.includes('standard_fonts'),
      ),
    ).toBe(true);
  });

  it('fails loudly when a prompt template is missing or empty', () => {
    const promptFile = promptFiles[0];
    expect(promptFile).toBeDefined();
    if (promptFile === undefined) {
      return;
    }
    const promptRelativePath = `resources/server/prompts/${promptFile}`;
    const missing = verifyEntries(
      withoutEntries(baseEntries(), [promptRelativePath]),
    );
    expect(missing.ok).toBe(false);
    expect(
      missing.violations.some((violation) =>
        violation.includes(promptRelativePath),
      ),
    ).toBe(true);

    const empty = verifyEntries(
      replaceEntryContent(baseEntries(), promptRelativePath, ''),
    );
    expect(empty.ok).toBe(false);
    expect(
      empty.violations.some(
        (violation) =>
          violation.includes(promptRelativePath) && violation.includes('empty'),
      ),
    ).toBe(true);
  });

  it('fails when pdftoppm.exe is missing', () => {
    const result = verifyEntries(
      withoutEntries(baseEntries(), ['resources/poppler/pdftoppm.exe']),
    );
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) =>
        violation.includes('resources/poppler/pdftoppm.exe'),
      ),
    ).toBe(true);
  });

  it('fails when companion Poppler DLLs are missing', () => {
    const result = verifyEntries(
      withoutEntries(baseEntries(), [
        'resources/poppler/poppler.dll',
        'resources/poppler/freetype.dll',
      ]),
    );
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (violation) =>
          violation.includes('resources/poppler') && violation.includes('.dll'),
      ),
    ).toBe(true);
  });

  it('fails when bundled Poppler notices are missing or omit attribution', () => {
    const missing = verifyEntries(
      withoutEntries(baseEntries(), [
        'resources/poppler/THIRD-PARTY-NOTICES.md',
      ]),
    );
    expect(missing.ok).toBe(false);
    expect(
      missing.violations.some((violation) =>
        violation.includes('resources/poppler/THIRD-PARTY-NOTICES.md'),
      ),
    ).toBe(true);

    const incomplete = verifyEntries(
      replaceEntryContent(
        baseEntries(),
        'THIRD-PARTY-NOTICES.md',
        '# Notices\n',
      ),
    );
    expect(incomplete.ok).toBe(false);
    expect(
      incomplete.violations.some((violation) =>
        violation.includes('must document the bundled Poppler attribution'),
      ),
    ).toBe(true);
    expect(
      incomplete.violations.some((violation) =>
        violation.includes(WINDOWS_POPPLER_PIN.version),
      ),
    ).toBe(true);
  });

  it('fails when local PP-OCRv6 sidecar executable or companion DLL is missing', () => {
    const exePath = `resources/local-ocr/${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`;
    const missingExe = verifyEntries(withoutEntries(baseEntries(), [exePath]));
    expect(missingExe.ok).toBe(false);
    expect(
      missingExe.violations.some((violation) => violation.includes(exePath)),
    ).toBe(true);

    const missingDll = verifyEntries(
      withoutEntries(baseEntries(), ['resources/local-ocr/onnxruntime.dll']),
    );
    expect(missingDll.ok).toBe(false);
    expect(
      missingDll.violations.some(
        (violation) =>
          violation.includes('resources/local-ocr') &&
          violation.includes('.dll'),
      ),
    ).toBe(true);
  });

  it.each(LOCAL_PPOCR_MODELS.small.files.map((spec) => spec.filename))(
    'fails when bundled PP-OCRv6 Small weight %s is missing',
    (filename) => {
      const weightPath = `resources/local-ocr/models/small/${filename}`;
      const result = verifyEntries(withoutEntries(baseEntries(), [weightPath]));
      expect(result.ok).toBe(false);
      expect(
        result.violations.some((violation) => violation.includes(weightPath)),
      ).toBe(true);
    },
  );

  it('fails when PP-OCRv6 Medium weights are accidentally bundled', () => {
    const mediumDet = LOCAL_PPOCR_MODELS.medium.files[0].filename;
    const result = verifyEntries(
      withExtraEntries(baseEntries(), [
        {
          path: `resources/local-ocr/models/medium/${mediumDet}`,
          content: 'too-big',
        },
      ]),
    );
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) => /medium/i.test(violation)),
    ).toBe(true);
  });

  it('fails when local PP-OCRv6 notices omit license or pinned Small SHA-256 declarations', () => {
    const missingLocalNotice = verifyEntries(
      withoutEntries(baseEntries(), [
        'resources/local-ocr/THIRD-PARTY-NOTICES.md',
      ]),
    );
    expect(missingLocalNotice.ok).toBe(false);
    expect(
      missingLocalNotice.violations.some((violation) =>
        violation.includes('resources/local-ocr/THIRD-PARTY-NOTICES.md'),
      ),
    ).toBe(true);

    const incompleteRootNotice = verifyEntries(
      replaceEntryContent(
        baseEntries(),
        'THIRD-PARTY-NOTICES.md',
        popplerNoticeText(),
      ),
    );
    expect(incompleteRootNotice.ok).toBe(false);
    const combined = incompleteRootNotice.violations.join('\n');
    expect(combined).toContain('PP-OCRv6');
    expect(combined).toContain('ONNX Runtime');
    expect(combined).toContain('Apache-2.0');
    expect(combined).toContain('MIT');
    expect(combined).toContain(LOCAL_PPOCR_MODELS.small.files[0].sha256);
  });

  it('fails loudly on leaked data, secrets, logs, environment, and database files', () => {
    const result = verifyEntries(
      withExtraEntries(baseEntries(), [
        { path: 'data/db/qiandu.sqlite', content: 'db' },
        { path: 'secrets/master.key', content: 'secret' },
        { path: 'logs/desktop.log', content: 'log' },
        { path: '.env', content: 'SECRET=1' },
        { path: 'resources/server/.env.production', content: 'SECRET=2' },
        { path: 'resources/server/dist/db/cache.db', content: 'db-cache' },
      ]),
    );
    expect(result.ok).toBe(false);
    const combined = result.violations.join('\n');
    expect(combined).toContain('data/db/qiandu.sqlite');
    expect(combined).toContain('secrets/master.key');
    expect(combined).toContain('logs/desktop.log');
    expect(combined).toContain('Leaked environment file');
    expect(combined).toContain('Qiandu-0.1.0-win-x64-portable/.env');
    expect(combined).toContain('.env.production');
    expect(combined).toContain('cache.db');
  });

  it('fails loudly on unwanted installer artifacts', () => {
    const result = verifyEntries(
      withExtraEntries(baseEntries(), [
        { path: 'Qiandu-0.1.0.msi', content: 'msi' },
        { path: 'nsis/installer.nsh', content: 'nsis' },
        { path: 'Qiandu-0.1.0-setup.exe', content: 'setup' },
        { path: 'Qiandu 0.1.0 Setup.exe', content: 'setup-spaced' },
        { path: 'Qiandu-0.1.0-portable.exe', content: 'single-file-sfx' },
      ]),
    );
    expect(result.ok).toBe(false);
    const combined = result.violations.join('\n');
    expect(combined).toContain('.msi');
    expect(combined).toContain('nsis/installer.nsh');
    expect(combined).toContain('Qiandu-0.1.0-setup.exe');
    expect(combined).toContain('Qiandu 0.1.0 Setup.exe');
    expect(combined).toContain('Qiandu-0.1.0-portable.exe');
  });

  it('fails loudly on symbolic links and unsafe archive paths', () => {
    const result = verifyEntries(
      withExtraEntries(baseEntries(), [
        {
          path: 'resources/poppler/link.dll',
          symlinkTarget: 'poppler.dll',
        },
        { path: '../escape.txt', content: 'evil' },
      ]),
    );
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) =>
        violation.includes('symbolic link'),
      ),
    ).toBe(true);
    expect(
      result.violations.some((violation) =>
        violation.includes('Unsafe ZIP entry path'),
      ),
    ).toBe(true);
  });

  it('fails cleanly for corrupt or non-zip archives', () => {
    const dir = makeTempDir('qiandu-bad-zip-');
    const zipPath = join(dir, 'not-a-zip.zip');
    writeFileSync(zipPath, 'this is not a zip archive');
    const result = verifyWinPortableZip({ zipPath, promptsDir });
    expect(result.ok).toBe(false);
    expect(result.entryCount).toBe(0);
    expect(result.violations[0]).toContain('Unable to read ZIP archive');
  });

  it('CLI exits 0 for valid archives and 1 with actionable errors for incomplete archives', () => {
    const cliPath = join(repoRoot, 'scripts', 'verify-win-zip.ts');
    const validZip = writeTempZip(baseEntries());
    const validRun = spawnSync(process.execPath, [cliPath, validZip], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(validRun.status).toBe(0);
    expect(validRun.stdout).toContain('smoke check passed');

    const incompleteZip = writeTempZip(
      withoutEntries(baseEntries(), ['Qiandu.exe']),
    );
    const invalidRun = spawnSync(process.execPath, [cliPath, incompleteZip], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(invalidRun.status).toBe(1);
    expect(invalidRun.stderr).toContain('FAILED');
    expect(invalidRun.stderr).toContain('Missing required executable');
    expect(invalidRun.stderr).toContain('Qiandu.exe');
  });

  it('CLI verifies sibling latest-win-x64.json when --manifest is passed', () => {
    const cliPath = join(repoRoot, 'scripts', 'verify-win-zip.ts');
    const validZip = writeTempZip(baseEntries());
    const zipBytes = readFileSync(validZip);
    const zipSha = createHash('sha256').update(zipBytes).digest('hex');
    const zipDir = makeTempDir('qiandu-win-manifest-');
    const manifestPath = join(zipDir, 'latest-win-x64.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: '0.1.0',
        tag: 'v0.1.0',
        assetName: 'Qiandu-test.zip',
        sha256: zipSha,
        size: statSync(validZip).size,
        releaseNotes: 'notes',
        publishedAt: '2026-12-23T09:30:00.000Z',
      }),
    );

    const validRun = spawnSync(
      process.execPath,
      [
        cliPath,
        validZip,
        '--manifest',
        manifestPath,
        '--expected-version',
        '0.1.0',
        '--expected-tag',
        'v0.1.0',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(validRun.status).toBe(0);
    expect(validRun.stdout).toContain('manifest');

    const badTagRun = spawnSync(
      process.execPath,
      [
        cliPath,
        validZip,
        '--manifest',
        manifestPath,
        '--expected-tag',
        'v0.2.0',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(badTagRun.status).toBe(1);
    expect(badTagRun.stderr).toContain('does not match expected tag');

    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: '0.1.0',
        tag: 'v0.1.0',
        assetName: 'Qiandu-test.zip',
        sha256: 'f'.repeat(64),
        size: statSync(validZip).size,
        releaseNotes: 'notes',
        publishedAt: '2026-12-23T09:30:00.000Z',
      }),
    );
    const badShaRun = spawnSync(
      process.execPath,
      [cliPath, validZip, '--manifest', manifestPath],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(badShaRun.status).toBe(1);
    expect(badShaRun.stderr).toContain('sha256');
  });
});
