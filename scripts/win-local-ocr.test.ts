import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
} from '../packages/shared/src/local-ppocr-manifest.ts';
import {
  buildLocalOcrThirdPartyNotices,
  ensurePinnedLocalOcrSmallWeights,
  mergeThirdPartyNotices,
  stageLocalOcrSidecarFromArchive,
  stageLocalOcrSidecarFromDirectory,
  stageLocalOcrWeightsFromDirectory,
  verifyLocalOcrFileSha256,
  WINDOWS_LOCAL_OCR_SIDECAR_PIN,
} from './lib/win-local-ocr.ts';
import { WINDOWS_POPPLER_PIN } from './lib/win-poppler.ts';
import { writeZipArchive } from './lib/zip-archive.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeSyntheticSmallWeights(
  dir: string,
): Record<string, { content: Buffer; sha256: string }> {
  mkdirSync(dir, { recursive: true });
  const map: Record<string, { content: Buffer; sha256: string }> = {};
  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    const content = Buffer.from(`synthetic-weight:${spec.filename}`);
    writeFileSync(join(dir, spec.filename), content);
    map[spec.filename] = { content, sha256: sha256Of(content) };
  }
  return map;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Windows local PP-OCRv6 sidecar & Small weights helper', () => {
  it('verifies file SHA-256 digests and rejects tampered artifacts', () => {
    const dir = makeTempDir('qiandu-local-ocr-sha-');
    const filePath = join(dir, 'sample.onnx');
    const bytes = Buffer.from('onnx-model-bytes');
    writeFileSync(filePath, bytes);
    const expected = sha256Of(bytes);
    expect(verifyLocalOcrFileSha256(filePath, expected, 'sample.onnx')).toBe(
      expected,
    );
    expect(() =>
      verifyLocalOcrFileSha256(filePath, '0'.repeat(64), 'sample.onnx'),
    ).toThrow(/SHA-256 mismatch/);
  });

  it('stages verified Small weights flat and rejects missing, tampered, or Medium weights', () => {
    const srcDir = makeTempDir('qiandu-local-ocr-weights-src-');
    const destDir = join(
      makeTempDir('qiandu-local-ocr-weights-dest-'),
      'models',
      'small',
    );
    const weights = writeSyntheticSmallWeights(srcDir);
    const overrides = Object.fromEntries(
      Object.entries(weights).map(([name, info]) => [name, info.sha256]),
    );

    const summary = stageLocalOcrWeightsFromDirectory(srcDir, destDir, {
      expectedSha256Overrides: overrides,
    });
    expect(summary.fileCount).toBe(3);
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      expect(existsSync(join(destDir, spec.filename))).toBe(true);
    }

    // Rejects Medium weights accidentally present in source directory
    const mediumSrc = makeTempDir('qiandu-local-ocr-medium-src-');
    writeSyntheticSmallWeights(mediumSrc);
    writeFileSync(
      join(mediumSrc, LOCAL_PPOCR_MODELS.medium.files[0].filename),
      'medium-det-bytes',
    );
    expect(() =>
      stageLocalOcrWeightsFromDirectory(mediumSrc, destDir, {
        expectedSha256Overrides: overrides,
      }),
    ).toThrow(/medium/i);

    // Rejects missing weight file
    const missingSrc = makeTempDir('qiandu-local-ocr-missing-src-');
    writeSyntheticSmallWeights(missingSrc);
    rmSync(join(missingSrc, LOCAL_PPOCR_MODELS.small.files[2].filename));
    expect(() =>
      stageLocalOcrWeightsFromDirectory(missingSrc, destDir, {
        expectedSha256Overrides: overrides,
      }),
    ).toThrow(/ppocrv6_dict\.txt/);

    // Rejects SHA-256 mismatch against pinned manifest
    expect(() => stageLocalOcrWeightsFromDirectory(srcDir, destDir)).toThrow(
      /SHA-256 mismatch/,
    );
  });

  it('stages native sidecar exe and companion DLLs from directory and rejects missing exe or DLL', () => {
    const exeName = `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`;
    const srcDir = makeTempDir('qiandu-local-ocr-bin-src-');
    writeFileSync(join(srcDir, exeName), 'MZ-sidecar-stub');
    writeFileSync(join(srcDir, 'onnxruntime.dll'), 'MZ-ort-dll-stub');
    writeFileSync(join(srcDir, 'unrelated.exe'), 'MZ-unrelated');

    const destDir = join(
      makeTempDir('qiandu-local-ocr-bin-dest-'),
      'local-ocr',
    );
    const summary = stageLocalOcrSidecarFromDirectory(srcDir, destDir);
    expect(summary.dllCount).toBe(1);
    expect(readFileSync(join(destDir, exeName), 'utf8')).toBe(
      'MZ-sidecar-stub',
    );
    expect(readFileSync(join(destDir, 'onnxruntime.dll'), 'utf8')).toBe(
      'MZ-ort-dll-stub',
    );
    expect(existsSync(join(destDir, 'unrelated.exe'))).toBe(false);

    const noExeDir = makeTempDir('qiandu-local-ocr-no-exe-');
    writeFileSync(join(noExeDir, 'onnxruntime.dll'), 'MZ-ort-dll-stub');
    expect(() => stageLocalOcrSidecarFromDirectory(noExeDir, destDir)).toThrow(
      new RegExp(exeName.replace(/\./g, '\\.')),
    );

    const noDllDir = makeTempDir('qiandu-local-ocr-no-dll-');
    writeFileSync(join(noDllDir, exeName), 'MZ-sidecar-stub');
    expect(() => stageLocalOcrSidecarFromDirectory(noDllDir, destDir)).toThrow(
      /\.dll/,
    );
  });

  it('stages native sidecar from zip archive and rejects unsafe paths, symlinks, and missing DLLs', () => {
    const exeName = `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`;
    const archiveDir = makeTempDir('qiandu-local-ocr-zip-');
    const archivePath = join(archiveDir, 'sidecar.zip');
    const archiveBytes = writeZipArchive([
      { path: `bin/${exeName}`, content: 'MZ-archive-sidecar' },
      { path: 'bin/onnxruntime.dll', content: 'MZ-archive-ort-dll' },
      { path: 'bin/helper.exe', content: 'MZ-ignored' },
    ]);
    writeFileSync(archivePath, archiveBytes);

    const destDir = join(
      makeTempDir('qiandu-local-ocr-zip-dest-'),
      'local-ocr',
    );
    const summary = stageLocalOcrSidecarFromArchive(
      archivePath,
      destDir,
      sha256Of(archiveBytes),
    );
    expect(summary.dllCount).toBe(1);
    expect(readFileSync(join(destDir, exeName), 'utf8')).toBe(
      'MZ-archive-sidecar',
    );
    expect(readFileSync(join(destDir, 'onnxruntime.dll'), 'utf8')).toBe(
      'MZ-archive-ort-dll',
    );
    expect(existsSync(join(destDir, 'helper.exe'))).toBe(false);

    // Rejects symlink entry
    const symlinkZip = join(archiveDir, 'symlink.zip');
    writeFileSync(
      symlinkZip,
      writeZipArchive([
        { path: `bin/${exeName}`, content: 'MZ-archive-sidecar' },
        { path: 'bin/onnxruntime.dll', symlinkTarget: 'other.dll' },
      ]),
    );
    expect(() => stageLocalOcrSidecarFromArchive(symlinkZip, destDir)).toThrow(
      /\.dll|symlink/i,
    );

    // Rejects unsafe path traversal
    const unsafeZip = join(archiveDir, 'unsafe.zip');
    writeFileSync(
      unsafeZip,
      writeZipArchive([
        { path: `../${exeName}`, content: 'MZ-evil' },
        { path: '../onnxruntime.dll', content: 'MZ-evil' },
      ]),
    );
    expect(() => stageLocalOcrSidecarFromArchive(unsafeZip, destDir)).toThrow(
      /unsafe/i,
    );

    // Rejects SHA-256 mismatch
    expect(() =>
      stageLocalOcrSidecarFromArchive(archivePath, destDir, 'f'.repeat(64)),
    ).toThrow(/SHA-256 mismatch/);
  });

  it('downloads and caches pinned Small weights with SHA-256 verification and never requests Medium', async () => {
    const repoRoot = makeTempDir('qiandu-local-ocr-cache-repo-');
    const cacheDir = makeTempDir('qiandu-local-ocr-cache-');
    const requestedUrls: string[] = [];
    const expectedByFile = new Map<string, { bytes: Buffer; sha256: string }>();
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      const bytes = Buffer.from(`downloaded:${spec.filename}`);
      expectedByFile.set(spec.filename, {
        bytes,
        sha256: sha256Of(bytes),
      });
    }
    const shaOverrides = Object.fromEntries(
      [...expectedByFile.entries()].map(([name, info]) => [name, info.sha256]),
    );

    const fetchStub = (async (urlInput: string | URL | Request) => {
      const url = String(urlInput);
      requestedUrls.push(url);
      for (const spec of LOCAL_PPOCR_MODELS.small.files) {
        if (
          url.includes(spec.filename) ||
          (spec.modelScopePath && url.includes(spec.modelScopePath))
        ) {
          return new Response(
            new Uint8Array(expectedByFile.get(spec.filename)!.bytes),
            {
              status: 200,
            },
          );
        }
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const first = await ensurePinnedLocalOcrSmallWeights({
      repoRoot,
      cacheDir,
      fetchImpl: fetchStub,
      expectedSha256Overrides: shaOverrides,
    });
    expect(requestedUrls).toHaveLength(3);
    expect(requestedUrls.some((u) => /medium/i.test(u))).toBe(false);
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      expect(existsSync(join(first, spec.filename))).toBe(true);
    }

    // Second run reuses verified cache without hitting network
    requestedUrls.length = 0;
    await ensurePinnedLocalOcrSmallWeights({
      repoRoot,
      cacheDir,
      fetchImpl: fetchStub,
      expectedSha256Overrides: shaOverrides,
    });
    expect(requestedUrls).toHaveLength(0);

    // Tampered download fails cleanly and does not pollute cache
    const badCache = makeTempDir('qiandu-local-ocr-bad-cache-');
    const badFetch = (async () =>
      new Response(Buffer.from('corrupted'), { status: 200 })) as typeof fetch;
    await expect(
      ensurePinnedLocalOcrSmallWeights({
        repoRoot,
        cacheDir: badCache,
        fetchImpl: badFetch,
        expectedSha256Overrides: shaOverrides,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  it('generates Local PP-OCRv6 notices and merges cleanly with Poppler notices', () => {
    const localNotices = buildLocalOcrThirdPartyNotices({
      sidecarSource: 'source-build',
      sidecarSha256: 'a'.repeat(64),
    });
    expect(localNotices).toContain('PP-OCRv6');
    expect(localNotices).toContain('Apache-2.0');
    expect(localNotices).toContain('ONNX Runtime');
    expect(localNotices).toContain('MIT');
    expect(localNotices).toContain('oar-ocr');
    expect(localNotices).toContain(WINDOWS_LOCAL_OCR_SIDECAR_PIN.oarOcrVersion);
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      expect(localNotices).toContain(spec.filename);
      expect(localNotices).toContain(spec.sha256);
    }

    const popplerNotices = [
      '# Third-Party Notices',
      '',
      'Qiandu (潜读) is distributed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`).',
      '',
      '## Bundled Poppler for Windows (`pdftoppm.exe`)',
      '',
      `- Pinned release: ${WINDOWS_POPPLER_PIN.releaseTag} (Poppler ${WINDOWS_POPPLER_PIN.version})`,
      `- Archive SHA-256: ${WINDOWS_POPPLER_PIN.sha256}`,
      '',
      '## Runtime JavaScript dependencies',
      '',
      'Retain upstream license metadata.',
      '',
    ].join('\n');

    const merged = mergeThirdPartyNotices({
      popplerNotices,
      localOcrNotices: localNotices,
    });
    expect(merged.match(/^# Third-Party Notices$/gm)).toHaveLength(1);
    expect(merged.match(/^## Runtime JavaScript dependencies$/gm)).toHaveLength(
      1,
    );
    expect(merged).toContain('AGPL-3.0-only');
    expect(merged).toContain('Poppler');
    expect(merged).toContain(WINDOWS_POPPLER_PIN.version);
    expect(merged).toContain('PP-OCRv6');
    expect(merged).toContain('ONNX Runtime');
    expect(merged).toContain('Apache-2.0');
    expect(merged).toContain('MIT');
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      expect(merged).toContain(spec.sha256);
    }
  });
});
