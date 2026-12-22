import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractNativePdfPage,
  openPdfDocument,
} from '../library/pdf-parser.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { OcrEngineError } from './ocr-engine.ts';
import {
  rasterizePdfPage,
  readPngDimensions,
  resolvePdftoppmBinary,
} from './pdf-rasterizer.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

describe('real pdftoppm scanned-page rasterizer', () => {
  it('strips server environment variables and isolates the rasterizer process group', async () => {
    const workDir = makeTempDir('qiandu-raster-env-');
    const binaryPath = join(workDir, 'raster.sh');
    const script = join(workDir, 'raster.cjs');
    const audit = join(workDir, 'audit.json');
    writeFileSync(
      script,
      `const fs=require('node:fs'); const cp=require('node:child_process');
      fs.writeFileSync(${JSON.stringify(audit)},JSON.stringify({
        keys:Object.keys(process.env).filter(key=>/^QIANDU_/i.test(key)),pid:process.pid,
        group:process.platform==='win32'?process.pid:Number(cp.execFileSync('ps',['-o','pgid=','-p',String(process.pid)],{encoding:'utf8'}))
      }));`,
    );
    writeFileSync(
      binaryPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    );
    chmodSync(binaryPath, 0o755);
    const old = process.env.QIANDU_RASTER_TEST;
    process.env.QIANDU_RASTER_TEST = 'fixture-private-server-value';
    try {
      await expect(
        rasterizePdfPage({
          pdfPath: 'fixture.pdf',
          pageNumber: 1,
          dpi: 120,
          tempDir: join(workDir, 'tmp'),
          binaryPath,
        }),
      ).rejects.toThrow('without generating expected PNG');
      const result = JSON.parse(readFileSync(audit, 'utf8'));
      expect(result.keys).toEqual([]);
      expect(result.group).toBe(result.pid);
    } finally {
      if (old === undefined) delete process.env.QIANDU_RASTER_TEST;
      else process.env.QIANDU_RASTER_TEST = old;
    }
  });

  it('rasterizes a real image-only scanned PDF page to PNG, reads dimensions, and cleans up ocr-tmp files', async () => {
    const workDir = makeTempDir('qiandu-raster-');
    const pdfPath = join(workDir, 'scanned.pdf');
    const ocrTmpDir = join(workDir, 'derived', 'book_test', 'ocr-tmp');

    const scannedPdf = buildValidPdfFixture({
      pages: [
        {
          width: 144,
          height: 216,
          lines: [],
          scannedImage: { width: 24, height: 24 },
        },
      ],
    });
    writeFileSync(pdfPath, scannedPdf);

    // Confirm real pdfjs-dist sees zero native text on this image-only scanned page.
    const opened = await openPdfDocument(scannedPdf);
    try {
      const nativePage = await extractNativePdfPage(opened.doc, 1, '1');
      expect(nativePage.hasNativeText).toBe(false);
      expect(nativePage.canonicalText).toBe('');
    } finally {
      await opened.destroy();
    }

    // Real pdftoppm at 150 DPI on a 144x216 pt page (2in x 3in) produces a 300x450 px PNG.
    const rasterized = await rasterizePdfPage({
      pdfPath,
      pageNumber: 1,
      dpi: 150,
      tempDir: ocrTmpDir,
    });

    expect(rasterized.pngBytes.byteLength).toBeGreaterThan(64);
    expect(rasterized.width).toBe(300);
    expect(rasterized.height).toBe(450);
    expect(readPngDimensions(rasterized.pngBytes)).toEqual({
      width: 300,
      height: 450,
    });

    // Temp PNG files must be cleaned up cleanly in finally!
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }
  });

  it('aborts cleanly via AbortSignal and leaves no temp PNG files behind', async () => {
    const workDir = makeTempDir('qiandu-raster-abort-');
    const pdfPath = join(workDir, 'scanned.pdf');
    const ocrTmpDir = join(workDir, 'ocr-tmp');

    writeFileSync(
      pdfPath,
      buildValidPdfFixture({
        pages: [
          {
            width: 144,
            height: 216,
            lines: [],
            scannedImage: { width: 16, height: 16 },
          },
        ],
      }),
    );

    const controller = new AbortController();
    controller.abort(
      new DOMException('Canceled before rasterize', 'AbortError'),
    );

    await expect(
      rasterizePdfPage({
        pdfPath,
        pageNumber: 1,
        dpi: 150,
        tempDir: ocrTmpDir,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort|cancel/i);

    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }
  });

  it('enforces configurable per-page timeoutMs, kills hung pdftoppm with SIGKILL, and cleans up unique run subdir', async () => {
    const workDir = makeTempDir('qiandu-raster-timeout-');
    const pdfPath = join(workDir, 'scanned.pdf');
    const ocrTmpDir = join(workDir, 'derived', 'book_timeout', 'ocr-tmp');
    const pidFile = join(workDir, 'child.pid');
    const fakeBin = join(workDir, 'fake-pdftoppm-hang.sh');

    const nodeScript = join(workDir, 'hang.cjs');
    writeFileSync(pdfPath, '%PDF-1.4\n');
    writeFileSync(
      nodeScript,
      `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`,
      'utf8',
    );
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(nodeScript)} "$@"\n`,
      'utf8',
    );
    chmodSync(fakeBin, 0o755);

    let caught: unknown;
    try {
      await rasterizePdfPage({
        pdfPath,
        pageNumber: 1,
        dpi: 150,
        tempDir: ocrTmpDir,
        binaryPath: fakeBin,
        timeoutMs: 150,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OcrEngineError);
    expect((caught as OcrEngineError).isTimeout).toBe(true);
    expect((caught as OcrEngineError).message).toMatch(/timed out/i);

    if (existsSync(pidFile)) {
      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(() => process.kill(childPid, 0)).toThrow();
    }
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }
  });

  it('on mid-flight AbortSignal sends SIGKILL, awaits child exit before rejecting, and isolates each invocation in a unique run subdir', async () => {
    const workDir = makeTempDir('qiandu-raster-midabort-');
    const pdfPath = join(workDir, 'scanned.pdf');
    const ocrTmpDir = join(workDir, 'derived', 'book_abort', 'ocr-tmp');
    const pidFile = join(workDir, 'child.pid');
    const outPrefixFile = join(workDir, 'out-prefix.txt');
    const readyFile = join(workDir, 'ready.flag');
    const fakeBin = join(workDir, 'fake-pdftoppm-abort.sh');

    const nodeScript = join(workDir, 'abort-worker.cjs');
    writeFileSync(pdfPath, '%PDF-1.4\n');
    // Ignore SIGTERM so only SIGKILL can terminate the child; write partial PNG in its runDir.
    writeFileSync(
      nodeScript,
      [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        'const outPrefix = process.argv[process.argv.length - 1];',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `fs.writeFileSync(${JSON.stringify(outPrefixFile)}, outPrefix);`,
        "fs.writeFileSync(outPrefix + '.png', 'partial');",
        `fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
        'setTimeout(() => {}, 30000);',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(nodeScript)} "$@"\n`,
      'utf8',
    );
    chmodSync(fakeBin, 0o755);

    const controller = new AbortController();
    const pending = rasterizePdfPage({
      pdfPath,
      pageNumber: 1,
      dpi: 150,
      tempDir: ocrTmpDir,
      binaryPath: fakeBin,
      signal: controller.signal,
    });

    // Wait for child process to spawn and signal readiness.
    const deadline = Date.now() + 3000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(readyFile)).toBe(true);

    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    const outPrefix = readFileSync(outPrefixFile, 'utf8').trim();
    const runDir = dirname(outPrefix);

    // Must run inside a unique per-invocation subdirectory under ocr-tmp!
    expect(dirname(runDir)).toBe(ocrTmpDir);
    expect(runDir).not.toBe(ocrTmpDir);
    // Child is alive before abort.
    expect(() => process.kill(childPid, 0)).not.toThrow();

    controller.abort(new DOMException('Mid-flight cancel', 'AbortError'));
    await expect(pending).rejects.toThrow(/abort|cancel/i);

    // Child MUST already be exited by the time rasterizePdfPage rejects!
    expect(() => process.kill(childPid, 0)).toThrow();
    // Unique run subdirectory and partial PNG MUST be completely cleaned up!
    expect(existsSync(runDir)).toBe(false);
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }
  });

  it('supports concurrent rasterizePdfPage invocations under the same ocr-tmp directory without rmdirSync collisions', async () => {
    const workDir = makeTempDir('qiandu-raster-concurrent-');
    const pdfPath = join(workDir, 'two-pages.pdf');
    const ocrTmpDir = join(workDir, 'derived', 'book_concurrent', 'ocr-tmp');

    writeFileSync(
      pdfPath,
      buildValidPdfFixture({
        pages: [
          {
            width: 144,
            height: 216,
            lines: [],
            scannedImage: { width: 20, height: 20 },
          },
          {
            width: 144,
            height: 216,
            lines: [],
            scannedImage: { width: 20, height: 20 },
          },
        ],
      }),
    );

    const results = await Promise.all([
      rasterizePdfPage({
        pdfPath,
        pageNumber: 1,
        dpi: 150,
        tempDir: ocrTmpDir,
      }),
      rasterizePdfPage({
        pdfPath,
        pageNumber: 2,
        dpi: 150,
        tempDir: ocrTmpDir,
      }),
      rasterizePdfPage({
        pdfPath,
        pageNumber: 1,
        dpi: 150,
        tempDir: ocrTmpDir,
      }),
      rasterizePdfPage({
        pdfPath,
        pageNumber: 2,
        dpi: 150,
        tempDir: ocrTmpDir,
      }),
    ]);

    for (const r of results) {
      expect(r.width).toBe(300);
      expect(r.height).toBe(450);
    }
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }
  });
});

describe('bundled pdftoppm discovery', () => {
  it('prefers explicit binaryPath, configured path, env override, bundled Poppler, then system PATH fallback', () => {
    const appRoot = makeTempDir('qiandu-pdftoppm-root-');
    const binaryName =
      process.platform === 'win32' ? 'pdftoppm.exe' : 'pdftoppm';
    const bundledDir = join(appRoot, 'poppler', 'bin');
    mkdirSync(bundledDir, { recursive: true });
    const bundled = join(bundledDir, binaryName);
    writeFileSync(bundled, 'placeholder', 'utf8');

    expect(
      resolvePdftoppmBinary({
        binaryPath: '/explicit/pdftoppm',
        pdftoppmPath: '/configured/pdftoppm',
        appRoot,
        env: { QIANDU_PDFTOPPM_PATH: '/env/pdftoppm' },
      }),
    ).toBe('/explicit/pdftoppm');
    expect(
      resolvePdftoppmBinary({
        pdftoppmPath: '/configured/pdftoppm',
        appRoot,
        env: { QIANDU_PDFTOPPM_PATH: '/env/pdftoppm' },
      }),
    ).toBe('/configured/pdftoppm');
    expect(
      resolvePdftoppmBinary({
        appRoot,
        env: { QIANDU_PDFTOPPM_PATH: '/env/pdftoppm' },
      }),
    ).toBe('/env/pdftoppm');
    expect(resolvePdftoppmBinary({ appRoot, env: {} })).toBe(bundled);

    const emptyRoot = makeTempDir('qiandu-pdftoppm-empty-');
    const emptyExecutableDir = makeTempDir('qiandu-pdftoppm-exe-empty-');
    expect(
      resolvePdftoppmBinary({
        appRoot: emptyRoot,
        executableDir: emptyExecutableDir,
        env: {},
      }),
    ).toBe('pdftoppm');
  });

  it('auto-probes the Library layout, executable directory, and platform-specific binary names', () => {
    const appRoot = makeTempDir('qiandu-pdftoppm-library-');
    const libraryBinDir = join(appRoot, 'poppler', 'Library', 'bin');
    mkdirSync(libraryBinDir, { recursive: true });
    const windowsExe = join(libraryBinDir, 'pdftoppm.exe');
    writeFileSync(windowsExe, 'placeholder', 'utf8');
    expect(resolvePdftoppmBinary({ appRoot, env: {}, platform: 'win32' })).toBe(
      windowsExe,
    );

    const executableDir = makeTempDir('qiandu-pdftoppm-execdir-');
    const execBinDir = join(executableDir, 'poppler', 'bin');
    mkdirSync(execBinDir, { recursive: true });
    const posixBin = join(execBinDir, 'pdftoppm');
    writeFileSync(posixBin, 'placeholder', 'utf8');
    const emptyRoot = makeTempDir('qiandu-pdftoppm-no-root-');
    expect(
      resolvePdftoppmBinary({
        appRoot: emptyRoot,
        executableDir,
        env: {},
        platform: 'linux',
      }),
    ).toBe(posixBin);
    // A POSIX-named binary is not selected when probing for Windows executables.
    expect(
      resolvePdftoppmBinary({
        appRoot: emptyRoot,
        executableDir,
        env: {},
        platform: 'win32',
      }),
    ).toBe('pdftoppm');
  });

  it('auto-probes the flat poppler/ layout staged for Windows portable bundles', () => {
    const appRoot = makeTempDir('qiandu-pdftoppm-flat-');
    const flatDir = join(appRoot, 'poppler');
    mkdirSync(flatDir, { recursive: true });
    const windowsFlatExe = join(flatDir, 'pdftoppm.exe');
    writeFileSync(windowsFlatExe, 'placeholder', 'utf8');
    expect(resolvePdftoppmBinary({ appRoot, env: {}, platform: 'win32' })).toBe(
      windowsFlatExe,
    );

    const posixFlatRoot = makeTempDir('qiandu-pdftoppm-flat-posix-');
    const posixFlatDir = join(posixFlatRoot, 'poppler');
    mkdirSync(posixFlatDir, { recursive: true });
    const posixFlatBin = join(posixFlatDir, 'pdftoppm');
    writeFileSync(posixFlatBin, 'placeholder', 'utf8');
    expect(
      resolvePdftoppmBinary({
        appRoot: posixFlatRoot,
        env: {},
        platform: 'linux',
      }),
    ).toBe(posixFlatBin);

    // Flat layout takes precedence over nested layouts (matching portable-paths.ts).
    const nestedBinDir = join(appRoot, 'poppler', 'bin');
    mkdirSync(nestedBinDir, { recursive: true });
    writeFileSync(join(nestedBinDir, 'pdftoppm.exe'), 'placeholder', 'utf8');
    expect(resolvePdftoppmBinary({ appRoot, env: {}, platform: 'win32' })).toBe(
      windowsFlatExe,
    );
  });

  it('spawns configured and bundled pdftoppm binaries resolved at runtime', async () => {
    const workDir = makeTempDir('qiandu-raster-bundled-');
    const marker = join(workDir, 'invoked.txt');
    const fakeScript = [
      '#!/bin/sh',
      `echo invoked >> ${JSON.stringify(marker)}`,
      'exit 1',
    ].join('\n');
    const ocrTmpDir = join(workDir, 'ocr-tmp');

    const configuredBin = join(workDir, 'configured-pdftoppm.sh');
    writeFileSync(configuredBin, fakeScript, 'utf8');
    chmodSync(configuredBin, 0o755);
    await expect(
      rasterizePdfPage({
        pdfPath: join(workDir, 'fixture.pdf'),
        pageNumber: 1,
        dpi: 150,
        tempDir: ocrTmpDir,
        pdftoppmPath: configuredBin,
      }),
    ).rejects.toThrow(/pdftoppm failed on page 1/);
    expect(existsSync(marker)).toBe(true);
    if (existsSync(ocrTmpDir)) {
      expect(readdirSync(ocrTmpDir)).toEqual([]);
    }

    // Bundled poppler/bin discovery through appRoot also reaches spawn.
    rmSync(marker);
    const bundledRoot = makeTempDir('qiandu-raster-bundled-root-');
    const bundledBinDir = join(bundledRoot, 'poppler', 'bin');
    mkdirSync(bundledBinDir, { recursive: true });
    const bundledBinary = join(
      bundledBinDir,
      process.platform === 'win32' ? 'pdftoppm.exe' : 'pdftoppm',
    );
    writeFileSync(bundledBinary, fakeScript, 'utf8');
    chmodSync(bundledBinary, 0o755);
    const previousEnv = process.env.QIANDU_PDFTOPPM_PATH;
    delete process.env.QIANDU_PDFTOPPM_PATH;
    try {
      await expect(
        rasterizePdfPage({
          pdfPath: join(workDir, 'fixture.pdf'),
          pageNumber: 1,
          dpi: 150,
          tempDir: ocrTmpDir,
          appRoot: bundledRoot,
        }),
      ).rejects.toThrow(/pdftoppm failed on page 1/);
    } finally {
      if (previousEnv === undefined) delete process.env.QIANDU_PDFTOPPM_PATH;
      else process.env.QIANDU_PDFTOPPM_PATH = previousEnv;
    }
    expect(readFileSync(marker, 'utf8')).toContain('invoked');
  });
});
