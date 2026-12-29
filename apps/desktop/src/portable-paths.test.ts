import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBackendEnv,
  DEFAULT_PREFERRED_PORT,
  DESKTOP_DEFAULT_AUTH_MODE,
  preparePortableDirectories,
  resolvePortablePaths,
} from './portable-paths.ts';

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

describe('portable desktop paths', () => {
  it('keeps data, desktop profile, logs and runtime assets inside the executable directory when packaged', () => {
    const installRoot = makeTempDir('qiandu-desktop-install-');
    const exePath = join(installRoot, 'Qiandu.exe');
    writeFileSync(exePath, 'stub');
    const resourcesRoot = join(installRoot, 'resources');
    mkdirSync(join(resourcesRoot, 'poppler', 'bin'), { recursive: true });
    const pdftoppm = join(resourcesRoot, 'poppler', 'bin', 'pdftoppm.exe');
    writeFileSync(pdftoppm, 'stub');
    const ignoredOverride = makeTempDir('qiandu-desktop-override-');

    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'win32',
      portableRootOverride: ignoredOverride,
      env: { QIANDU_DESKTOP_PORTABLE_ROOT: ignoredOverride },
    });

    expect(paths.portableRoot).toBe(installRoot);
    expect(paths.dataDir).toBe(join(installRoot, 'data'));
    expect(paths.electronUserDataDir).toBe(
      join(installRoot, 'data', 'electron-user-data'),
    );
    expect(paths.logsDir).toBe(join(installRoot, 'data', 'logs'));
    expect(paths.appRoot).toBe(resourcesRoot);
    expect(paths.webDistDir).toBe(join(resourcesRoot, 'web', 'dist'));
    expect(paths.promptsDir).toBe(join(resourcesRoot, 'server', 'prompts'));
    expect(paths.pdfjsAssetsDir).toBe(
      join(resourcesRoot, 'web', 'dist', 'pdfjs'),
    );
    expect(paths.serverEntryPath).toBe(
      join(resourcesRoot, 'server', 'dist', 'main.js'),
    );
    expect(paths.backendExecPath).toBe(exePath);
    expect(paths.pdftoppmPath).toBe(pdftoppm);
    for (const candidate of [
      paths.dataDir,
      paths.electronUserDataDir,
      paths.electronCrashDumpsDir,
      paths.electronLogsDir,
      paths.logsDir,
    ]) {
      expect(candidate.startsWith(installRoot + sep)).toBe(true);
    }
  });

  it('omits the bundled pdftoppm path when no poppler binary is present', () => {
    const installRoot = makeTempDir('qiandu-desktop-install-');
    const exePath = join(installRoot, 'Qiandu.exe');
    writeFileSync(exePath, 'stub');
    const resourcesRoot = join(installRoot, 'resources');
    mkdirSync(resourcesRoot, { recursive: true });

    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'win32',
    });

    expect(paths.pdftoppmPath).toBeUndefined();
    expect(paths.appRoot).toBe(resourcesRoot);
  });

  it('detects a flat resources/poppler binary with the platform-specific name', () => {
    const installRoot = makeTempDir('qiandu-desktop-install-');
    const exePath = join(installRoot, 'Qiandu.exe');
    writeFileSync(exePath, 'stub');
    const resourcesRoot = join(installRoot, 'resources');
    mkdirSync(join(resourcesRoot, 'poppler'), { recursive: true });
    const pdftoppm = join(resourcesRoot, 'poppler', 'pdftoppm');
    writeFileSync(pdftoppm, 'stub');

    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'linux',
    });

    expect(paths.pdftoppmPath).toBe(pdftoppm);
  });

  it('resolves development paths from the repo root with an explicit portable root override', () => {
    const devRepo = makeTempDir('qiandu-desktop-repo-');
    const portableRoot = makeTempDir('qiandu-desktop-portable-');

    const paths = resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: devRepo,
      portableRootOverride: portableRoot,
    });

    expect(paths.portableRoot).toBe(portableRoot);
    expect(paths.dataDir).toBe(join(portableRoot, 'data'));
    expect(paths.appRoot).toBe(devRepo);
    expect(paths.webDistDir).toBe(join(devRepo, 'apps', 'web', 'dist'));
    expect(paths.promptsDir).toBe(join(devRepo, 'apps', 'server', 'prompts'));
    expect(paths.pdfjsAssetsDir).toBe(
      join(devRepo, 'apps', 'web', 'dist', 'pdfjs'),
    );
    expect(paths.serverEntryPath).toBe(
      join(devRepo, 'apps', 'server', 'dist', 'main.js'),
    );
    expect(paths.backendExecPath).toBe(process.execPath);

    const defaultPaths = resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: devRepo,
    });
    expect(defaultPaths.portableRoot).toBe(devRepo);
    expect(defaultPaths.dataDir).toBe(join(devRepo, 'data'));
  });

  it('honors the dev portable root override environment variable like the explicit override', () => {
    const devRepo = makeTempDir('qiandu-desktop-repo-');
    const portableRoot = makeTempDir('qiandu-desktop-portable-');
    const paths = resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: devRepo,
      env: { QIANDU_DESKTOP_PORTABLE_ROOT: portableRoot },
    });
    expect(paths.portableRoot).toBe(portableRoot);
    expect(paths.dataDir).toBe(join(portableRoot, 'data'));
    expect(paths.appRoot).toBe(devRepo);
  });

  it('creates the portable data, desktop profile and log directories before startup', () => {
    const devRepo = makeTempDir('qiandu-desktop-repo-');
    const portableRoot = makeTempDir('qiandu-desktop-portable-');
    const paths = resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: devRepo,
      portableRootOverride: portableRoot,
    });

    preparePortableDirectories(paths);

    expect(existsSync(paths.dataDir)).toBe(true);
    expect(existsSync(paths.electronUserDataDir)).toBe(true);
    expect(existsSync(paths.electronCrashDumpsDir)).toBe(true);
    expect(existsSync(paths.electronLogsDir)).toBe(true);
    expect(existsSync(paths.logsDir)).toBe(true);
  });

  it('injects backend runtime env and defaults desktop auth mode to loopback none while preserving overrides', () => {
    const installRoot = makeTempDir('qiandu-desktop-install-');
    const exePath = join(installRoot, 'Qiandu.exe');
    writeFileSync(exePath, 'stub');
    const resourcesRoot = join(installRoot, 'resources');
    mkdirSync(join(resourcesRoot, 'poppler'), { recursive: true });
    const pdftoppm = join(resourcesRoot, 'poppler', 'pdftoppm.exe');
    writeFileSync(pdftoppm, 'stub');

    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'win32',
    });

    const env = buildBackendEnv({
      paths,
      port: 0,
      parentEnv: {
        PATH: '/usr/bin',
        QIANDU_DATA_DIR: '/tmp/elsewhere',
        QIANDU_PORT: '9999',
        QIANDU_AUTH_MODE: '',
        QIANDU_LOG_LEVEL: 'debug',
      },
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      QIANDU_APP_ROOT: paths.appRoot,
      QIANDU_DATA_DIR: paths.dataDir,
      QIANDU_WEB_DIST_DIR: paths.webDistDir,
      QIANDU_PROMPTS_DIR: paths.promptsDir,
      QIANDU_PDFJS_ASSETS_DIR: paths.pdfjsAssetsDir,
      QIANDU_PDFTOPPM_PATH: pdftoppm,
      QIANDU_HOST: '127.0.0.1',
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: DESKTOP_DEFAULT_AUTH_MODE,
      QIANDU_LOG_LEVEL: 'debug',
    });
    expect(env.QIANDU_DATA_DIR).not.toBe('/tmp/elsewhere');
    expect(env.QIANDU_PORT).not.toBe('9999');
    expect(DEFAULT_PREFERRED_PORT).toBe(3721);
    expect(DESKTOP_DEFAULT_AUTH_MODE).toBe('none');

    const custom = buildBackendEnv({
      paths,
      port: 3721,
      parentEnv: { QIANDU_AUTH_MODE: 'password' },
    });
    expect(custom.QIANDU_AUTH_MODE).toBe('password');
    expect(custom.QIANDU_PORT).toBe('3721');

    const aliasOverride = buildBackendEnv({
      paths,
      port: 3721,
      parentEnv: { AUTH_MODE: 'password' },
    });
    expect(aliasOverride.QIANDU_AUTH_MODE).toBeUndefined();
    expect(aliasOverride.AUTH_MODE).toBe('password');

    const noPopplerPaths = resolvePortablePaths({
      isPackaged: true,
      execPath: join(installRoot, 'Qiandu.exe'),
      resourcesPath: makeTempDir('qiandu-desktop-empty-resources-'),
      platform: 'win32',
    });
    const envWithoutPoppler = buildBackendEnv({
      paths: noPopplerPaths,
      port: 0,
      parentEnv: {},
    });
    expect('QIANDU_PDFTOPPM_PATH' in envWithoutPoppler).toBe(false);
  });

  it('binds 0.0.0.0 with password auth when lanEnabled is true and restores loopback none when false', () => {
    const portableRoot = makeTempDir('qiandu-desktop-lan-env-');
    const paths = resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: portableRoot,
      portableRootOverride: portableRoot,
    });

    const lanEnv = buildBackendEnv({
      paths,
      port: 3721,
      lanEnabled: true,
      parentEnv: { QIANDU_AUTH_MODE: 'none' },
    });
    expect(lanEnv.QIANDU_HOST).toBe('0.0.0.0');
    expect(lanEnv.QIANDU_AUTH_MODE).toBe('password');
    expect(lanEnv.QIANDU_PORT).toBe('3721');

    const localEnv = buildBackendEnv({
      paths,
      port: 3721,
      lanEnabled: false,
      parentEnv: {},
    });
    expect(localEnv.QIANDU_HOST).toBe('127.0.0.1');
    expect(localEnv.QIANDU_AUTH_MODE).toBe('none');
  });

  it('detects bundled local-ocr sidecar and complete Small weights and injects backend env while preserving overrides', () => {
    const installRoot = makeTempDir('qiandu-desktop-local-ocr-');
    const exePath = join(installRoot, 'Qiandu.exe');
    writeFileSync(exePath, 'stub');
    const resourcesRoot = join(installRoot, 'resources');
    const localOcrRoot = join(resourcesRoot, 'local-ocr');
    const smallDir = join(localOcrRoot, 'models', 'small');
    mkdirSync(smallDir, { recursive: true });
    const binPath = join(localOcrRoot, 'qiandu-local-ocr.exe');
    writeFileSync(binPath, 'MZ-sidecar-stub');
    writeFileSync(join(smallDir, 'pp-ocrv6_small_det.onnx'), 'det');
    writeFileSync(join(smallDir, 'pp-ocrv6_small_rec.onnx'), 'rec');
    writeFileSync(join(smallDir, 'ppocrv6_dict.txt'), 'dict');

    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'win32',
    });
    expect(paths.localOcrBinPath).toBe(binPath);
    expect(paths.localOcrModelDir).toBe(join(localOcrRoot, 'models'));

    const env = buildBackendEnv({
      paths,
      port: 3721,
      parentEnv: { PATH: '/usr/bin' },
    });
    expect(env.QIANDU_LOCAL_OCR_BIN).toBe(binPath);
    expect(env.QIANDU_LOCAL_OCR_MODEL_DIR).toBe(join(localOcrRoot, 'models'));

    // Explicit parent overrides take precedence over bundled detection
    const customOverrideRoot = makeTempDir('qiandu-desktop-ocr-override-');
    const customBinPath = join(customOverrideRoot, 'custom-ocr.exe');
    const customModelDir = join(customOverrideRoot, 'custom-models');
    const overriddenEnv = buildBackendEnv({
      paths,
      port: 3721,
      parentEnv: {
        QIANDU_LOCAL_OCR_BIN: customBinPath,
        QIANDU_LOCAL_OCR_MODEL_DIR: customModelDir,
      },
    });
    expect(overriddenEnv.QIANDU_LOCAL_OCR_BIN).toBe(customBinPath);
    expect(overriddenEnv.QIANDU_LOCAL_OCR_MODEL_DIR).toBe(customModelDir);

    // Missing any Small weight file omits localOcrModelDir
    rmSync(join(smallDir, 'ppocrv6_dict.txt'));
    const incompletePaths = resolvePortablePaths({
      isPackaged: true,
      execPath: exePath,
      resourcesPath: resourcesRoot,
      platform: 'win32',
    });
    expect(incompletePaths.localOcrBinPath).toBe(binPath);
    expect(incompletePaths.localOcrModelDir).toBeUndefined();
    const incompleteEnv = buildBackendEnv({
      paths: incompletePaths,
      port: 3721,
      parentEnv: {},
    });
    expect(incompleteEnv.QIANDU_LOCAL_OCR_BIN).toBe(binPath);
    expect('QIANDU_LOCAL_OCR_MODEL_DIR' in incompleteEnv).toBe(false);
  });
});
