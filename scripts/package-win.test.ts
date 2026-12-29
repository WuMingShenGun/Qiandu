import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { stripQianduEnv } from './lib/child-env.ts';
import {
  assertReleaseTagMatchesVersion,
  findPackagedZip,
  readDesktopPackageVersion,
  stageWindowsResources,
  UPDATE_MANIFEST_FILENAME,
  verifyUpdateManifest,
  writeSha256Sums,
  writeUpdateManifest,
} from './lib/win-package.ts';
import {
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
} from '../packages/shared/src/local-ppocr-manifest.ts';
import {
  stagePopplerFromArchive,
  stagePopplerFromDirectory,
  verifyPinnedPopplerArchive,
  WINDOWS_POPPLER_PIN,
} from './lib/win-poppler.ts';
import { writeZipArchive } from './lib/zip-archive.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const promptsDir = join(repoRoot, 'apps', 'server', 'prompts');
const promptNames = readdirSync(promptsDir)
  .filter((name) => name.endsWith('.md'))
  .sort();

const sharedTempDirs: string[] = [];
const testTempDirs: string[] = [];

function makeSharedTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sharedTempDirs.push(dir);
  return dir;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  testTempDirs.push(dir);
  return dir;
}

function cleanupDirs(dirs: string[]): void {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

afterEach(() => {
  cleanupDirs(testTempDirs);
});

afterAll(() => {
  cleanupDirs(sharedTempDirs);
});

function createMockPopplerDir(): string {
  const root = makeSharedTempDir('qiandu-mock-poppler-');
  const binDir = join(root, 'Library', 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'pdftoppm.exe'), 'MZ-mock-pdftoppm');
  writeFileSync(join(binDir, 'poppler.dll'), 'MZ-mock-poppler-dll');
  writeFileSync(join(binDir, 'freetype.dll'), 'MZ-mock-freetype-dll');
  writeFileSync(join(binDir, 'unrelated.exe'), 'MZ-other-tool-exe');
  const shareDir = join(root, 'Library', 'share', 'poppler');
  mkdirSync(join(shareDir, 'cMap'), { recursive: true });
  writeFileSync(join(shareDir, 'COPYING'), 'GPL license text');
  writeFileSync(join(shareDir, 'cMap', 'Adobe-GB1-UCS2'), 'cmap data');
  return root;
}

function createMockLocalOcrDir(): {
  readonly root: string;
  readonly shaOverrides: Readonly<Record<string, string>>;
} {
  const root = makeSharedTempDir('qiandu-mock-local-ocr-');
  const smallDir = join(root, 'models', 'small');
  mkdirSync(smallDir, { recursive: true });
  writeFileSync(
    join(root, `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`),
    'MZ-mock-local-ocr-exe',
  );
  writeFileSync(join(root, 'onnxruntime.dll'), 'MZ-mock-onnxruntime-dll');
  const shaOverrides: Record<string, string> = {};
  for (const spec of LOCAL_PPOCR_MODELS.small.files) {
    const content = Buffer.from(`mock-local-ocr-weight:${spec.filename}`);
    writeFileSync(join(smallDir, spec.filename), content);
    shaOverrides[spec.filename] = createHash('sha256')
      .update(content)
      .digest('hex');
  }
  return { root, shaOverrides };
}

function collectStagedFiles(
  directory: string,
  relativePrefix = '',
  files: string[] = [],
): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    const relPath =
      relativePrefix.length > 0
        ? `${relativePrefix}/${entry.name}`
        : entry.name;
    const stats = lstatSync(fullPath);
    expect(stats.isSymbolicLink(), fullPath).toBe(false);
    if (stats.isDirectory()) {
      collectStagedFiles(fullPath, relPath, files);
    } else {
      files.push(relPath);
    }
  }
  return files;
}

function startCatalogStub(): Promise<{
  readonly url: string;
  readonly hits: () => number;
  readonly close: () => Promise<void>;
}> {
  let hits = 0;
  const stub = createServer((_request, response) => {
    hits += 1;
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"NOT_FOUND"}');
  });
  return new Promise((resolveStub, rejectStub) => {
    stub.once('error', rejectStub);
    stub.listen(0, '127.0.0.1', () => {
      const address = stub.address() as AddressInfo;
      resolveStub({
        url: `http://127.0.0.1:${String(address.port)}`,
        hits: () => hits,
        close: () =>
          new Promise<void>((resolveClose) => {
            stub.close(() => resolveClose());
            stub.closeAllConnections?.();
          }),
      });
    });
  });
}

function waitForIpcType(
  child: ChildProcess,
  type: string,
  readOutput: () => string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolveWait, rejectWait) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('close', onClose);
    };
    const onMessage = (message: unknown): void => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        (message as { type?: unknown }).type === type
      ) {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolveWait(message as Record<string, unknown>);
      }
    };
    const onClose = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectWait(
        new Error(
          `Server child exited before "${type}" IPC message (code=${String(code)}, signal=${String(signal)}). Output:\n${readOutput()}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectWait(
        new Error(
          `Timed out after ${String(timeoutMs)}ms waiting for "${type}" IPC message. Output:\n${readOutput()}`,
        ),
      );
    }, timeoutMs);
    child.on('message', onMessage);
    child.once('close', onClose);
  });
}

function waitForClose(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      rejectWait(
        new Error(
          `Timed out after ${String(timeoutMs)}ms waiting for child close.`,
        ),
      );
    }, timeoutMs);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveWait({ code, signal });
    });
  });
}

const REQUIRED_RUNTIME_FILES = [
  'server/node_modules/@qiandu/shared/package.json',
  'server/node_modules/@qiandu/shared/dist/index.js',
  'server/node_modules/ts-fsrs/package.json',
  'server/node_modules/ts-fsrs/dist/index.mjs',
  'server/node_modules/@open-spaced-repetition/srs-kit/package.json',
  'server/node_modules/@open-spaced-repetition/srs-kit/dist/esm/index.js',
  'server/node_modules/pdfjs-dist/package.json',
  'server/node_modules/pdfjs-dist/legacy/build/pdf.mjs',
  'server/node_modules/undici/package.json',
  'server/node_modules/undici/index.js',
] as const;

interface AppBuilderFileMatcherModule {
  readonly getFileMatchers: (
    config: { readonly extraResources?: readonly unknown[] },
    name: 'extraResources',
    defaultDestination: string,
    options: {
      readonly macroExpander: (pattern: string) => string;
      readonly customBuildOptions: Readonly<Record<string, never>>;
      readonly globalOutDir: string;
      readonly defaultSrc: string;
    },
  ) => readonly unknown[] | null;
  readonly copyFiles: (matchers: readonly unknown[] | null) => Promise<void>;
}

function loadAppBuilderFileMatcher(): AppBuilderFileMatcherModule {
  const requireFromDesktop = createRequire(
    join(repoRoot, 'apps', 'desktop', 'package.json'),
  );
  const electronBuilderManifest = requireFromDesktop.resolve(
    'electron-builder/package.json',
  );
  const requireFromBuilder = createRequire(electronBuilderManifest);
  return requireFromBuilder(
    'app-builder-lib/out/fileMatcher.js',
  ) as AppBuilderFileMatcherModule;
}

let fakeDesktopDir: string;
let stagedDir: string;
let mockPopplerDir: string;
let mockLocalOcrDir: string;
let mockLocalOcrShaOverrides: Readonly<Record<string, string>>;

beforeAll(async () => {
  if (
    !existsSync(join(repoRoot, 'apps', 'server', 'dist', 'main.js')) ||
    !existsSync(join(repoRoot, 'apps', 'web', 'dist', 'index.html'))
  ) {
    throw new Error(
      'Build artifacts are missing: run pnpm build before scripts/package-win.test.ts',
    );
  }
  fakeDesktopDir = makeSharedTempDir('qiandu-win-stage-root-');
  stagedDir = join(fakeDesktopDir, 'dist', 'stage');
  mockPopplerDir = createMockPopplerDir();
  const mockLocalOcr = createMockLocalOcrDir();
  mockLocalOcrDir = mockLocalOcr.root;
  mockLocalOcrShaOverrides = mockLocalOcr.shaOverrides;
  const result = await stageWindowsResources({
    repoRoot,
    stageDir: stagedDir,
    popplerDir: mockPopplerDir,
    localOcrDir: mockLocalOcrDir,
    localOcrSha256Overrides: mockLocalOcrShaOverrides,
  });
  expect(result.stageDir).toBe(stagedDir);
  expect(result.popplerSource).toBe('directory');
  expect(result.localOcrSource).toBe('directory');
}, 60_000);

describe('Windows portable resource staging', () => {
  it('stages real server/web builds, dereferenced runtime dependencies and bundled Poppler', () => {
    expect(existsSync(join(stagedDir, 'server', 'dist', 'main.js'))).toBe(true);
    expect(
      readdirSync(join(stagedDir, 'server', 'prompts'))
        .filter((name) => name.endsWith('.md'))
        .sort(),
    ).toEqual(promptNames);

    const serverManifest = JSON.parse(
      readFileSync(join(stagedDir, 'server', 'package.json'), 'utf8'),
    ) as {
      readonly type?: string;
      readonly main?: string;
      readonly dependencies?: Readonly<Record<string, string>>;
    };
    expect(serverManifest.type).toBe('module');
    expect(serverManifest.main).toBe('./dist/main.js');
    const sharedVersion = (
      JSON.parse(
        readFileSync(
          join(repoRoot, 'packages', 'shared', 'package.json'),
          'utf8',
        ),
      ) as { readonly version: string }
    ).version;
    expect(serverManifest.dependencies?.['@qiandu/shared']).toBe(sharedVersion);
    expect(serverManifest.dependencies?.['pdfjs-dist']).toBeDefined();
    expect(serverManifest.dependencies?.['undici']).toBeDefined();

    for (const relativePath of REQUIRED_RUNTIME_FILES) {
      const absolutePath = join(stagedDir, relativePath);
      expect(existsSync(absolutePath), relativePath).toBe(true);
      expect(statSync(absolutePath).isFile(), relativePath).toBe(true);
      expect(lstatSync(absolutePath).isSymbolicLink(), relativePath).toBe(
        false,
      );
    }

    for (const relativePath of [
      'web/dist/index.html',
      'web/dist/pdfjs/wasm/jbig2.wasm',
      'web/dist/pdfjs/wasm/openjpeg.wasm',
      'web/dist/pdfjs/wasm/qcms_bg.wasm',
      'web/dist/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap',
      'web/dist/pdfjs/iccs/CGATS001Compat-v2-micro.icc',
    ]) {
      expect(existsSync(join(stagedDir, relativePath)), relativePath).toBe(
        true,
      );
    }
    expect(
      readdirSync(join(stagedDir, 'web', 'dist', 'pdfjs', 'standard_fonts'))
        .length,
    ).toBeGreaterThan(0);

    expect(
      readFileSync(join(stagedDir, 'poppler', 'pdftoppm.exe'), 'utf8'),
    ).toBe('MZ-mock-pdftoppm');
    expect(
      readFileSync(join(stagedDir, 'poppler', 'poppler.dll'), 'utf8'),
    ).toBe('MZ-mock-poppler-dll');
    expect(
      readFileSync(join(stagedDir, 'poppler', 'freetype.dll'), 'utf8'),
    ).toBe('MZ-mock-freetype-dll');
    expect(existsSync(join(stagedDir, 'poppler', 'unrelated.exe'))).toBe(false);
    expect(
      readFileSync(
        join(stagedDir, 'poppler', 'share', 'poppler', 'COPYING'),
        'utf8',
      ),
    ).toBe('GPL license text');
    expect(
      readFileSync(
        join(
          stagedDir,
          'poppler',
          'share',
          'poppler',
          'cMap',
          'Adobe-GB1-UCS2',
        ),
        'utf8',
      ),
    ).toBe('cmap data');

    const notice = readFileSync(
      join(stagedDir, 'THIRD-PARTY-NOTICES.md'),
      'utf8',
    );
    expect(notice).toContain('Poppler');
    expect(notice).toContain(WINDOWS_POPPLER_PIN.version);
    expect(notice).toContain(WINDOWS_POPPLER_PIN.releaseTag);
    expect(notice).toContain(WINDOWS_POPPLER_PIN.sha256);
    expect(notice).toContain('AGPL-3.0-only');
    expect(notice).toContain('PP-OCRv6');
    expect(notice).toContain('ONNX Runtime');
    expect(notice).toContain('Apache-2.0');
    expect(notice).toContain('MIT');
    for (const spec of LOCAL_PPOCR_MODELS.small.files) {
      expect(notice).toContain(spec.sha256);
      expect(
        existsSync(
          join(stagedDir, 'local-ocr', 'models', 'small', spec.filename),
        ),
      ).toBe(true);
    }
    expect(
      readFileSync(
        join(
          stagedDir,
          'local-ocr',
          `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`,
        ),
        'utf8',
      ),
    ).toBe('MZ-mock-local-ocr-exe');
    expect(
      readFileSync(join(stagedDir, 'local-ocr', 'onnxruntime.dll'), 'utf8'),
    ).toBe('MZ-mock-onnxruntime-dll');
    expect(existsSync(join(stagedDir, 'local-ocr', 'models', 'medium'))).toBe(
      false,
    );
    expect(
      readFileSync(
        join(stagedDir, 'poppler', 'THIRD-PARTY-NOTICES.md'),
        'utf8',
      ),
    ).toContain('Poppler');
    expect(
      readFileSync(
        join(stagedDir, 'local-ocr', 'THIRD-PARTY-NOTICES.md'),
        'utf8',
      ),
    ).toContain('PP-OCRv6');
    expect(existsSync(join(stagedDir, 'LICENSE'))).toBe(true);

    const stagedFiles = collectStagedFiles(stagedDir);
    expect(stagedFiles.length).toBeGreaterThan(100);
  });

  it('boots the staged server with node against a temp data dir and serves health, UI and PDF.js assets', async () => {
    const runtimeRoot = makeTempDir('qiandu-portable-runtime-');
    const dataDir = join(runtimeRoot, 'data');
    const catalogStub = await startCatalogStub();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('QIANDU_')) {
        delete env[key];
      }
    }
    Object.assign(env, {
      QIANDU_APP_ROOT: stagedDir,
      QIANDU_DATA_DIR: dataDir,
      QIANDU_WEB_DIST_DIR: join(stagedDir, 'web', 'dist'),
      QIANDU_PROMPTS_DIR: join(stagedDir, 'server', 'prompts'),
      QIANDU_PDFJS_ASSETS_DIR: join(stagedDir, 'web', 'dist', 'pdfjs'),
      QIANDU_PDFTOPPM_PATH: join(stagedDir, 'poppler', 'pdftoppm.exe'),
      QIANDU_HOST: '127.0.0.1',
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: 'none',
      QIANDU_LOG_LEVEL: 'info',
      QIANDU_PI_CATALOG_REGISTRY_URL: catalogStub.url,
    });
    const child = fork(join(stagedDir, 'server', 'dist', 'main.js'), [], {
      cwd: runtimeRoot,
      env,
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const readOutput = (): string =>
      `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`;
    try {
      const ready = await waitForIpcType(
        child,
        'qiandu:ready',
        readOutput,
        15000,
      );
      const port = ready.port;
      expect(typeof port).toBe('number');
      expect(port as number).toBeGreaterThan(0);
      expect(ready).toMatchObject({
        type: 'qiandu:ready',
        host: '127.0.0.1',
        authMode: 'none',
      });
      const baseUrl = String(ready.url);

      const healthResponse = await fetch(`${baseUrl}/v1/health`);
      expect(healthResponse.status).toBe(200);
      const health = (await healthResponse.json()) as { status?: string };
      expect(health.status).toBe('ok');

      const indexResponse = await fetch(`${baseUrl}/`);
      expect(indexResponse.status).toBe(200);
      const indexHtml = await indexResponse.text();
      expect(indexHtml).toContain('<!doctype html>');
      expect(indexHtml).toContain('潜读');

      const wasmResponse = await fetch(`${baseUrl}/pdfjs/wasm/jbig2.wasm`);
      expect(wasmResponse.status).toBe(200);
      expect(wasmResponse.headers.get('content-type')).toBe('application/wasm');
      expect((await wasmResponse.arrayBuffer()).byteLength).toBeGreaterThan(0);

      const catalogDeadline = Date.now() + 3000;
      while (catalogStub.hits() === 0 && Date.now() < catalogDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(catalogStub.hits()).toBeGreaterThan(0);

      expect(typeof child.send).toBe('function');
      child.send({ type: 'qiandu:shutdown' });
      const exit = await waitForClose(child, 8000);
      expect(exit.signal).toBeNull();
      expect(exit.code).toBe(0);
      expect(stdout).toContain('[qiandu] received ipc:qiandu:shutdown');
      for (const zone of ['db', 'books', 'derived', 'secrets', 'logs']) {
        expect(existsSync(join(dataDir, zone)), zone).toBe(true);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await catalogStub.close();
    }
  }, 25000);

  it('stages Poppler from a pinned-layout zip archive with companion DLLs and share data', () => {
    const archiveRoot = 'poppler-26.09.0/';
    const archiveDir = makeTempDir('qiandu-poppler-archive-');
    const archivePath = join(archiveDir, 'Release-test.zip');
    writeFileSync(
      archivePath,
      writeZipArchive([
        {
          path: `${archiveRoot}Library/bin/pdftoppm.exe`,
          content: 'MZ-archive-pdftoppm',
        },
        {
          path: `${archiveRoot}Library/bin/poppler.dll`,
          content: 'MZ-archive-poppler-dll',
        },
        {
          path: `${archiveRoot}Library/bin/other.exe`,
          content: 'MZ-archive-other-exe',
        },
        {
          path: `${archiveRoot}share/poppler/COPYING`,
          content: 'poppler copying',
        },
        {
          path: `${archiveRoot}share/poppler/cMap/Adobe-GB1-UCS2`,
          content: 'archive cmap',
        },
      ]),
    );
    const destDir = join(makeTempDir('qiandu-poppler-dest-'), 'poppler');
    const summary = stagePopplerFromArchive(archivePath, destDir);
    expect(summary.dllCount).toBe(1);
    expect(summary.hasShareData).toBe(true);
    expect(readFileSync(join(destDir, 'pdftoppm.exe'), 'utf8')).toBe(
      'MZ-archive-pdftoppm',
    );
    expect(readFileSync(join(destDir, 'poppler.dll'), 'utf8')).toBe(
      'MZ-archive-poppler-dll',
    );
    expect(existsSync(join(destDir, 'other.exe'))).toBe(false);
    expect(
      readFileSync(join(destDir, 'share', 'poppler', 'COPYING'), 'utf8'),
    ).toBe('poppler copying');
    expect(
      readFileSync(
        join(destDir, 'share', 'poppler', 'cMap', 'Adobe-GB1-UCS2'),
        'utf8',
      ),
    ).toBe('archive cmap');
    expect(
      readFileSync(join(destDir, 'THIRD-PARTY-NOTICES.md'), 'utf8'),
    ).toContain(WINDOWS_POPPLER_PIN.version);
  });

  it('rejects directories without pdftoppm.exe or companion DLLs', () => {
    const emptyDir = makeTempDir('qiandu-empty-poppler-');
    expect(() =>
      stagePopplerFromDirectory(emptyDir, join(emptyDir, 'out')),
    ).toThrow(/pdftoppm\.exe/);

    const noDllDir = makeTempDir('qiandu-nodll-poppler-');
    mkdirSync(join(noDllDir, 'Library', 'bin'), { recursive: true });
    writeFileSync(
      join(noDllDir, 'Library', 'bin', 'pdftoppm.exe'),
      'MZ-mock-pdftoppm',
    );
    expect(() =>
      stagePopplerFromDirectory(noDllDir, join(noDllDir, 'out')),
    ).toThrow(/\.dll/);
  });

  it('verifies pinned Poppler archive SHA-256 and rejects tampered archives', () => {
    const filePath = join(makeTempDir('qiandu-poppler-sha-'), 'archive.zip');
    const bytes = Buffer.from('synthetic-poppler-archive-bytes');
    writeFileSync(filePath, bytes);
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(verifyPinnedPopplerArchive(filePath, expected)).toBe(expected);
    expect(() => verifyPinnedPopplerArchive(filePath, '0'.repeat(64))).toThrow(
      /SHA-256 mismatch/,
    );
    expect(() => verifyPinnedPopplerArchive(filePath, '0'.repeat(64))).toThrow(
      new RegExp(WINDOWS_POPPLER_PIN.releaseTag.replace(/\./g, '\\.')),
    );
  });

  it('fails fast with actionable errors when build artifacts are missing', async () => {
    const fakeRepo = makeTempDir('qiandu-fake-repo-');
    const stageDir = join(fakeRepo, 'apps', 'desktop', 'dist', 'stage');
    await expect(
      stageWindowsResources({
        repoRoot: fakeRepo,
        stageDir,
        popplerDir: mockPopplerDir,
      }),
    ).rejects.toThrow(/main\.js/);
    await expect(
      stageWindowsResources({
        repoRoot: fakeRepo,
        stageDir,
        popplerDir: mockPopplerDir,
      }),
    ).rejects.toThrow(/pnpm build/);
  });

  it('strips QIANDU_* variables from third-party child process environments', () => {
    expect(
      stripQianduEnv({
        PATH: '/usr/bin',
        NODE_ENV: 'test',
        QIANDU_MASTER_KEY: 'secret',
        qiandu_owner_password: 'secret',
        QIANDU_POPPLER_DIR: 'poppler',
        QIANDU_PACKAGE_SKIP_BUILD: '1',
      }),
    ).toEqual({ PATH: '/usr/bin', NODE_ENV: 'test' });
  });

  it('writes SHA256SUMS.txt and locates the single packaged zip', () => {
    const outputDir = makeTempDir('qiandu-package-output-');
    const zipPath = join(outputDir, 'Qiandu-0.1.0-win-x64-portable.zip');
    const bytes = Buffer.from('portable-zip-bytes');
    writeFileSync(zipPath, bytes);
    expect(findPackagedZip(outputDir)).toBe(zipPath);

    const sums = writeSha256Sums(zipPath);
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(sums.checksum).toBe(expected);
    expect(sums.checksumsPath).toBe(join(outputDir, 'SHA256SUMS.txt'));
    expect(readFileSync(sums.checksumsPath, 'utf8')).toBe(
      `${expected}  Qiandu-0.1.0-win-x64-portable.zip\n`,
    );

    writeFileSync(join(outputDir, 'second.zip'), 'another-zip');
    expect(() => findPackagedZip(outputDir)).toThrow(
      /Expected exactly one Windows portable \.zip/,
    );

    const emptyDir = makeTempDir('qiandu-empty-output-');
    expect(() => findPackagedZip(emptyDir)).toThrow(
      /No Windows portable \.zip/,
    );
  });

  it('validates release tags strictly against the desktop package version', () => {
    const desktopVersion = (
      JSON.parse(
        readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8'),
      ) as { readonly version: string }
    ).version;
    expect(readDesktopPackageVersion(repoRoot)).toBe(desktopVersion);
    expect(assertReleaseTagMatchesVersion('v0.1.0', '0.1.0')).toEqual({
      version: '0.1.0',
      tag: 'v0.1.0',
    });
    expect(
      assertReleaseTagMatchesVersion('  v1.2.3-rc.1  ', '1.2.3-rc.1'),
    ).toEqual({
      version: '1.2.3-rc.1',
      tag: 'v1.2.3-rc.1',
    });
    expect(() => assertReleaseTagMatchesVersion('0.1.0', '0.1.0')).toThrow(
      /must start with "v"/,
    );
    expect(() => assertReleaseTagMatchesVersion('v0.2.0', '0.1.0')).toThrow(
      /does not match/,
    );
    expect(() =>
      assertReleaseTagMatchesVersion('v0.1.0-beta.1', '0.1.0'),
    ).toThrow(/does not match/);
    expect(() => assertReleaseTagMatchesVersion('', '0.1.0')).toThrow(
      /Release tag is empty/,
    );
    expect(() => assertReleaseTagMatchesVersion('v0.1.0', '')).toThrow(
      /Package version is empty/,
    );
  });

  it('writes and verifies latest-win-x64.json matching the packaged zip', () => {
    const outputDir = makeTempDir('qiandu-manifest-output-');
    const zipPath = join(outputDir, 'Qiandu-0.1.0-win-x64-portable.zip');
    const bytes = Buffer.from('portable-zip-manifest-bytes');
    writeFileSync(zipPath, bytes);
    const expectedSha = createHash('sha256').update(bytes).digest('hex');

    const result = writeUpdateManifest({
      zipPath,
      version: '0.1.0',
      tag: 'v0.1.0',
      releaseNotes: 'Fix ACP sync and add auto-updater.',
      publishedAt: '2026-12-23T09:30:00.000Z',
    });
    expect(UPDATE_MANIFEST_FILENAME).toBe('latest-win-x64.json');
    expect(result.manifestPath).toBe(join(outputDir, 'latest-win-x64.json'));
    const written = JSON.parse(
      readFileSync(result.manifestPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(written).toEqual({
      version: '0.1.0',
      tag: 'v0.1.0',
      assetName: 'Qiandu-0.1.0-win-x64-portable.zip',
      sha256: expectedSha,
      size: bytes.byteLength,
      releaseNotes: 'Fix ACP sync and add auto-updater.',
      publishedAt: '2026-12-23T09:30:00.000Z',
    });

    expect(
      verifyUpdateManifest({
        manifestPath: result.manifestPath,
        zipPath,
        expectedVersion: '0.1.0',
        expectedTag: 'v0.1.0',
      }),
    ).toEqual({
      ok: true,
      violations: [],
      manifest: written,
    });

    expect(() =>
      writeUpdateManifest({ zipPath, version: '0.1.0', tag: 'v0.2.0' }),
    ).toThrow(/does not match/);

    expect(
      verifyUpdateManifest({
        manifestPath: result.manifestPath,
        zipPath,
        expectedVersion: '0.2.0',
        expectedTag: 'v0.2.0',
      }).ok,
    ).toBe(false);

    // Tampered asset name, hash, size, and publishedAt are rejected
    const badManifestPath = join(outputDir, 'bad-manifest.json');
    writeFileSync(
      badManifestPath,
      JSON.stringify({
        version: '0.1.0',
        tag: 'v0.1.0',
        assetName: 'Other.zip',
        sha256: '0'.repeat(64),
        size: bytes.byteLength + 10,
        releaseNotes: '',
        publishedAt: 'not-a-date',
      }),
    );
    const badCheck = verifyUpdateManifest({
      manifestPath: badManifestPath,
      zipPath,
    });
    expect(badCheck.ok).toBe(false);
    const combined = badCheck.violations.join('\n');
    expect(combined).toContain('assetName');
    expect(combined).toContain('sha256');
    expect(combined).toContain('size');
    expect(combined).toContain('publishedAt');

    // Tampered zip bytes fail verification against the original manifest
    writeFileSync(zipPath, Buffer.from('tampered-zip-bytes'));
    const tamperedZipCheck = verifyUpdateManifest({
      manifestPath: result.manifestPath,
      zipPath,
    });
    expect(tamperedZipCheck.ok).toBe(false);
    expect(tamperedZipCheck.violations.join('\n')).toContain('sha256');

    // Malformed JSON fails cleanly
    writeFileSync(badManifestPath, '{not json');
    const parseFail = verifyUpdateManifest({
      manifestPath: badManifestPath,
      zipPath,
    });
    expect(parseFail.ok).toBe(false);
    expect(parseFail.violations.join('\n')).toContain('Invalid JSON');
  });

  it('package-win CLI enforces tag vs desktop version match with --check-tag-only', () => {
    const cliPath = join(repoRoot, 'scripts', 'package-win.ts');
    const desktopVersion = readDesktopPackageVersion(repoRoot);
    const matchingTag = `v${desktopVersion}`;
    const okRun = spawnSync(
      process.execPath,
      [cliPath, '--tag', matchingTag, '--check-tag-only'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toContain(matchingTag);
    expect(okRun.stdout).toContain(desktopVersion);

    const mismatchRun = spawnSync(
      process.execPath,
      [cliPath, '--tag', 'v9.9.9', '--check-tag-only'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(mismatchRun.status).toBe(1);
    expect(mismatchRun.stderr).toContain('does not match');

    const noPrefixRun = spawnSync(
      process.execPath,
      [cliPath, '--check-tag-only'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, QIANDU_RELEASE_TAG: '0.1.0' },
      },
    );
    expect(noPrefixRun.status).toBe(1);
    expect(noPrefixRun.stderr).toContain('must start with "v"');

    const missingRun = spawnSync(
      process.execPath,
      [cliPath, '--check-tag-only'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: stripQianduEnv(process.env),
      },
    );
    expect(missingRun.status).toBe(1);
    expect(missingRun.stderr).toContain('--tag');
  }, 30_000);

  it('release-windows workflow enforces version gate, verifies manifest, and uploads all 3 artifacts', () => {
    const workflow = readFileSync(
      join(repoRoot, '.github', 'workflows', 'release-windows.yml'),
      'utf8',
    );
    expect(workflow).toContain('package-win.ts --check-tag-only');
    expect(workflow).toContain('--manifest');
    expect(workflow).toContain('latest-win-x64.json');
    expect(workflow).toContain('QIANDU_RELEASE_TAG');

    const checkTagIndex = workflow.indexOf('package-win.ts --check-tag-only');
    const fetchLocalOcrIndex = workflow.indexOf('pnpm fetch:win-local-ocr');
    const packageIndex = workflow.indexOf('pnpm package:win');
    expect(checkTagIndex).toBeGreaterThan(-1);
    expect(fetchLocalOcrIndex).toBeGreaterThan(checkTagIndex);
    expect(packageIndex).toBeGreaterThan(fetchLocalOcrIndex);
    expect(workflow).toContain('qiandu-local-ocr.exe');
    expect(workflow).toContain('--version');

    const artifactMatches = workflow.match(
      /apps\/desktop\/dist\/package\/latest-win-x64\.json/g,
    );
    expect(artifactMatches?.length ?? 0).toBeGreaterThanOrEqual(2);
    const checksumMatches = workflow.match(
      /apps\/desktop\/dist\/package\/SHA256SUMS\.txt/g,
    );
    expect(checksumMatches?.length ?? 0).toBeGreaterThanOrEqual(2);
    const zipMatches = workflow.match(/apps\/desktop\/dist\/package\/\*\.zip/g);
    expect(zipMatches?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('configures electron-builder for Windows x64 portable zip only', () => {
    const desktopManifest = JSON.parse(
      readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8'),
    ) as {
      readonly devDependencies?: Readonly<Record<string, string>>;
      readonly build?: {
        readonly productName?: string;
        readonly executableName?: string;
        readonly files?: readonly string[];
        readonly extraResources?: readonly {
          readonly from?: string;
          readonly to?: string;
          readonly filter?: readonly string[];
        }[];
        readonly extraFiles?: readonly {
          readonly from?: string;
          readonly to?: string;
        }[];
        readonly win?: {
          readonly executableName?: string;
          readonly target?: readonly {
            readonly target?: string;
            readonly arch?: readonly string[];
          }[];
          readonly artifactName?: string;
        };
      };
    };
    expect(desktopManifest.devDependencies?.['electron-builder']).toBeTruthy();
    expect(desktopManifest.build?.productName).toBe('Qiandu');
    expect(desktopManifest.build?.executableName).toBe('Qiandu');
    expect(desktopManifest.build?.win?.executableName).toBe('Qiandu');
    expect(desktopManifest.build?.win?.target).toEqual([
      { target: 'zip', arch: ['x64'] },
    ]);
    expect(JSON.stringify(desktopManifest.build?.win?.target)).not.toContain(
      'portable',
    );
    expect(desktopManifest.build?.win?.artifactName).toContain(
      'Qiandu-${version}-win-${arch}-portable.${ext}',
    );
    const buildConfigJson = JSON.stringify(desktopManifest.build);
    expect(buildConfigJson).not.toMatch(/nsis|msi/i);
    const extraResourceTargets = (
      desktopManifest.build?.extraResources ?? []
    ).map((entry) => entry.to);
    expect(extraResourceTargets).toEqual([
      'server',
      'server/node_modules',
      'web',
      'poppler',
      'local-ocr',
    ]);
    for (const entry of desktopManifest.build?.extraResources ?? []) {
      expect(entry.from?.startsWith('dist/stage/')).toBe(true);
    }
    const extraFileTargets = (desktopManifest.build?.extraFiles ?? []).map(
      (entry) => entry.to,
    );
    expect(extraFileTargets).toEqual(['THIRD-PARTY-NOTICES.md', 'LICENSE']);
    expect(desktopManifest.build?.files).toEqual([
      'dist/*.js',
      'dist/*.js.map',
      'package.json',
    ]);
  });

  it('preserves server/node_modules through app-builder-lib extraResources filtering', async () => {
    const desktopManifest = JSON.parse(
      readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf8'),
    ) as {
      readonly build?: {
        readonly extraResources?: readonly {
          readonly from?: string;
          readonly to?: string;
          readonly filter?: readonly string[];
        }[];
      };
    };
    const fileMatcher = loadAppBuilderFileMatcher();
    const outputRoot = makeTempDir('qiandu-eb-extra-resources-');
    const copiedResources = join(outputRoot, 'resources');
    const globalOutDir = join(outputRoot, 'package');
    const matchers = fileMatcher.getFileMatchers(
      { extraResources: desktopManifest.build?.extraResources ?? [] },
      'extraResources',
      copiedResources,
      {
        macroExpander: (pattern) => pattern,
        customBuildOptions: {},
        globalOutDir,
        defaultSrc: fakeDesktopDir,
      },
    );
    expect(matchers).not.toBeNull();
    await fileMatcher.copyFiles(matchers);

    for (const relativePath of REQUIRED_RUNTIME_FILES) {
      const copiedPath = join(copiedResources, relativePath);
      expect(existsSync(copiedPath), relativePath).toBe(true);
      const stats = statSync(copiedPath);
      expect(stats.isFile(), relativePath).toBe(true);
      expect(stats.size, relativePath).toBeGreaterThan(0);
    }

    const expectedFiles = collectStagedFiles(stagedDir)
      .filter(
        (relPath) =>
          relPath.startsWith('server/') ||
          relPath.startsWith('web/') ||
          relPath.startsWith('poppler/') ||
          relPath.startsWith('local-ocr/'),
      )
      .filter((relPath) => {
        const baseName = relPath.split('/').pop();
        return baseName !== '.DS_Store' && baseName !== '.gitkeep';
      })
      .sort();
    const copiedFiles = collectStagedFiles(copiedResources).sort();
    expect(copiedFiles).toEqual(expectedFiles);
  }, 60_000);
});
