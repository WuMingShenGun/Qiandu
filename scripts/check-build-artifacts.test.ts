import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REQUIRED_WEB_DIST_FILES,
  verifyBuildArtifacts,
} from './lib/build-artifacts-gate.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-build-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function populateCompleteDist(root: string): void {
  for (const rel of REQUIRED_WEB_DIST_FILES) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, 'stub');
  }
  mkdirSync(join(root, 'pdfjs', 'standard_fonts'), { recursive: true });
  writeFileSync(
    join(root, 'pdfjs', 'standard_fonts', 'FoxitFixed.pfb'),
    'font',
  );
}

const VALID_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/vnd.iccprofile',
  '.pfb': 'application/octet-stream',
};

describe('post-build artifact & static MIME gate', () => {
  it('passes when all required PDF.js assets exist and every extension is mapped', () => {
    const dist = makeTempDir();
    populateCompleteDist(dist);

    const result = verifyBuildArtifacts({
      webDistDir: dist,
      staticMimeTypes: VALID_MIME_MAP,
    });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('fails when jbig2.wasm is missing from dist/pdfjs/wasm', () => {
    const dist = makeTempDir();
    populateCompleteDist(dist);
    rmSync(join(dist, 'pdfjs', 'wasm', 'jbig2.wasm'));

    const result = verifyBuildArtifacts({
      webDistDir: dist,
      staticMimeTypes: VALID_MIME_MAP,
    });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('jbig2.wasm'))).toBe(true);
  });

  it('fails when an emitted static extension is missing from STATIC_MIME_TYPES or .wasm is wrong', () => {
    const dist = makeTempDir();
    populateCompleteDist(dist);
    writeFileSync(join(dist, 'assets-extra.avif'), 'img');

    const result = verifyBuildArtifacts({
      webDistDir: dist,
      staticMimeTypes: {
        ...VALID_MIME_MAP,
        '.wasm': 'application/octet-stream',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('.avif'))).toBe(true);
    expect(result.violations.some((v) => v.includes('application/wasm'))).toBe(
      true,
    );
  });
});
