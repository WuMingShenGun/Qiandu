import { mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_PREFERRED_PORT = 3721;
export const DESKTOP_DEFAULT_AUTH_MODE = 'none';
export const DESKTOP_HOST = '127.0.0.1';
export const DESKTOP_LAN_HOST = '0.0.0.0';
const DEV_PORTABLE_ROOT_ENV = 'QIANDU_DESKTOP_PORTABLE_ROOT';
// Must stay aligned with packages/shared/src/local-ppocr-manifest.ts
// (desktop shell keeps zero runtime dependency on @qiandu/shared).
const LOCAL_OCR_BUNDLED_DIR_NAME = 'local-ocr';
const LOCAL_OCR_BINARY_BASENAME = 'qiandu-local-ocr';
const LOCAL_OCR_SMALL_FILENAMES = [
  'pp-ocrv6_small_det.onnx',
  'pp-ocrv6_small_rec.onnx',
  'ppocrv6_dict.txt',
] as const;
const LOCAL_OCR_BIN_ENV = 'QIANDU_LOCAL_OCR_BIN';
const LOCAL_OCR_MODEL_DIR_ENV = 'QIANDU_LOCAL_OCR_MODEL_DIR';

interface ResolvePortablePathsInput {
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly resourcesPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly devRepoRoot?: string;
  readonly portableRootOverride?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface PortablePaths {
  readonly portableRoot: string;
  readonly dataDir: string;
  readonly electronUserDataDir: string;
  readonly electronCrashDumpsDir: string;
  readonly electronLogsDir: string;
  readonly logsDir: string;
  readonly appRoot: string;
  readonly webDistDir: string;
  readonly promptsDir: string;
  readonly pdfjsAssetsDir: string;
  readonly serverEntryPath: string;
  readonly backendExecPath: string;
  readonly pdftoppmPath?: string;
  readonly localOcrBinPath?: string;
  readonly localOcrModelDir?: string;
}

function readTrimmedEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function detectBundledPdftoppm(
  roots: readonly string[],
  platform: NodeJS.Platform,
): string | undefined {
  const binaryName = platform === 'win32' ? 'pdftoppm.exe' : 'pdftoppm';
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) {
      continue;
    }
    seen.add(root);
    const candidates = [
      join(root, 'poppler', binaryName),
      join(root, 'poppler', 'bin', binaryName),
      join(root, 'poppler', 'Library', 'bin', binaryName),
    ];
    for (const candidate of candidates) {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
  }
  return undefined;
}

function detectBundledLocalOcr(
  roots: readonly string[],
  platform: NodeJS.Platform,
): { readonly binPath?: string; readonly modelDir?: string } {
  const binaryName =
    platform === 'win32'
      ? `${LOCAL_OCR_BINARY_BASENAME}.exe`
      : LOCAL_OCR_BINARY_BASENAME;
  const seen = new Set<string>();
  let binPath: string | undefined;
  let modelDir: string | undefined;

  for (const root of roots) {
    if (seen.has(root)) {
      continue;
    }
    seen.add(root);
    const localOcrDir = join(root, LOCAL_OCR_BUNDLED_DIR_NAME);
    if (binPath === undefined) {
      const candidateBin = join(localOcrDir, binaryName);
      if (statSync(candidateBin, { throwIfNoEntry: false })?.isFile()) {
        binPath = candidateBin;
      }
    }
    if (modelDir === undefined) {
      const modelsRoot = join(localOcrDir, 'models');
      const smallDir = join(modelsRoot, 'small');
      const hasAllSmall = LOCAL_OCR_SMALL_FILENAMES.every((filename) => {
        const stats = statSync(join(smallDir, filename), {
          throwIfNoEntry: false,
        });
        return stats?.isFile() === true && stats.size > 0;
      });
      if (hasAllSmall) {
        modelDir = modelsRoot;
      }
    }
    if (binPath !== undefined && modelDir !== undefined) {
      break;
    }
  }

  return {
    ...(binPath !== undefined ? { binPath } : {}),
    ...(modelDir !== undefined ? { modelDir } : {}),
  };
}

/**
 * Determines the portable root and all derived runtime paths early in desktop
 * startup. A packaged shell always anchors its data root at the executable
 * directory so user data and Electron browser state never scatter into system
 * profile directories. Development and test runs use an explicit override or
 * the repository root.
 */
export function resolvePortablePaths(
  input: ResolvePortablePathsInput,
): PortablePaths {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? {};
  const execPath = resolve(input.execPath);

  let portableRoot: string;
  let resourcesRoot: string;
  if (input.isPackaged) {
    portableRoot = dirname(execPath);
    resourcesRoot = input.resourcesPath?.trim()
      ? resolve(input.resourcesPath)
      : join(portableRoot, 'resources');
  } else {
    const devRepoRoot = input.devRepoRoot?.trim()
      ? resolve(input.devRepoRoot)
      : resolve(import.meta.dirname, '..', '..', '..');
    const override =
      input.portableRootOverride?.trim() ||
      readTrimmedEnv(env, DEV_PORTABLE_ROOT_ENV);
    portableRoot = override ? resolve(override) : devRepoRoot;
    resourcesRoot = devRepoRoot;
  }

  const dataDir = join(portableRoot, 'data');
  const electronUserDataDir = join(dataDir, 'electron-user-data');
  const appRelativeRoot = input.isPackaged
    ? resourcesRoot
    : join(resourcesRoot, 'apps');
  const webDistDir = join(appRelativeRoot, 'web', 'dist');
  const pdftoppmPath = detectBundledPdftoppm(
    [resourcesRoot, portableRoot],
    platform,
  );
  const bundledLocalOcr = detectBundledLocalOcr(
    [resourcesRoot, portableRoot],
    platform,
  );

  return {
    portableRoot,
    dataDir,
    electronUserDataDir,
    electronCrashDumpsDir: join(electronUserDataDir, 'crash-dumps'),
    electronLogsDir: join(electronUserDataDir, 'logs'),
    logsDir: join(dataDir, 'logs'),
    appRoot: resourcesRoot,
    webDistDir,
    promptsDir: join(appRelativeRoot, 'server', 'prompts'),
    pdfjsAssetsDir: join(webDistDir, 'pdfjs'),
    serverEntryPath: join(appRelativeRoot, 'server', 'dist', 'main.js'),
    backendExecPath: execPath,
    ...(pdftoppmPath !== undefined ? { pdftoppmPath } : {}),
    ...(bundledLocalOcr.binPath !== undefined
      ? { localOcrBinPath: bundledLocalOcr.binPath }
      : {}),
    ...(bundledLocalOcr.modelDir !== undefined
      ? { localOcrModelDir: bundledLocalOcr.modelDir }
      : {}),
  };
}

/**
 * Creates the portable data tree before Electron `setPath` calls so early
 * `userData`, `sessionData`, crash dump and log writes stay inside `data/`.
 */
export function preparePortableDirectories(paths: PortablePaths): void {
  for (const dir of [
    paths.dataDir,
    paths.electronUserDataDir,
    paths.electronCrashDumpsDir,
    paths.electronLogsDir,
    paths.logsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
}

interface BuildBackendEnvInput {
  readonly paths: PortablePaths;
  readonly port: number;
  readonly lanEnabled?: boolean;
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Builds the environment for the supervised backend process. Desktop owns the
 * portable data directory, runtime asset locations, listen host, auth mode and
 * chosen port. When `lanEnabled` is true, the backend always binds `0.0.0.0`
 * with `authMode=password`. Otherwise it binds loopback `127.0.0.1` and
 * defaults to `authMode=none` (preserving explicit parent env overrides).
 */
export function buildBackendEnv(
  input: BuildBackendEnvInput,
): Record<string, string> {
  const parent = input.parentEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  env.ELECTRON_RUN_AS_NODE = '1';
  env.QIANDU_APP_ROOT = input.paths.appRoot;
  env.QIANDU_DATA_DIR = input.paths.dataDir;
  env.QIANDU_WEB_DIST_DIR = input.paths.webDistDir;
  env.QIANDU_PROMPTS_DIR = input.paths.promptsDir;
  env.QIANDU_PDFJS_ASSETS_DIR = input.paths.pdfjsAssetsDir;
  env.QIANDU_HOST = input.lanEnabled ? DESKTOP_LAN_HOST : DESKTOP_HOST;
  env.QIANDU_PORT = String(input.port);

  if (input.paths.pdftoppmPath !== undefined) {
    env.QIANDU_PDFTOPPM_PATH = input.paths.pdftoppmPath;
  }
  if (
    input.paths.localOcrBinPath !== undefined &&
    readTrimmedEnv(parent, LOCAL_OCR_BIN_ENV) === undefined
  ) {
    env[LOCAL_OCR_BIN_ENV] = input.paths.localOcrBinPath;
  }
  if (
    input.paths.localOcrModelDir !== undefined &&
    readTrimmedEnv(parent, LOCAL_OCR_MODEL_DIR_ENV) === undefined
  ) {
    env[LOCAL_OCR_MODEL_DIR_ENV] = input.paths.localOcrModelDir;
  }

  if (input.lanEnabled) {
    env.QIANDU_AUTH_MODE = 'password';
  } else {
    const explicitAuthMode =
      readTrimmedEnv(parent, 'QIANDU_AUTH_MODE') ??
      readTrimmedEnv(parent, 'AUTH_MODE');
    if (explicitAuthMode === undefined) {
      env.QIANDU_AUTH_MODE = DESKTOP_DEFAULT_AUTH_MODE;
    } else if (readTrimmedEnv(parent, 'QIANDU_AUTH_MODE') === undefined) {
      // Leave QIANDU_AUTH_MODE unset so the server's AUTH_MODE alias applies.
      delete env.QIANDU_AUTH_MODE;
    }
  }

  return env;
}
