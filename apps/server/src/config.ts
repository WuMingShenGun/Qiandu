import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_MODES,
  LOCAL_PPOCR_ENV_VARS,
  type AuthMode,
} from '@qiandu/shared';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly webDistDir: string;
  readonly promptsDir?: string;
  readonly pdfjsAssetsDir?: string;
  readonly pdftoppmPath?: string;
  readonly localOcrBinPath?: string;
  readonly localOcrModelDir?: string;
  readonly authMode: AuthMode;
  readonly logLevel: LogLevel;
  readonly appVersion: string;
  readonly masterKey?: string;
  readonly ownerUsername?: string;
  readonly ownerPassword?: string;
  readonly externalHttpsUrl?: string;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3721;
const DEFAULT_AUTH_MODE: AuthMode = 'password';
const DEFAULT_LOG_LEVEL: LogLevel = 'info';
export const APP_VERSION = '0.7.4';
const VALID_LOG_LEVELS: readonly LogLevel[] = [
  'debug',
  'info',
  'warn',
  'error',
];

export function resolveAppRoot(
  moduleUrl: string = import.meta.url,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = readTrimmedEnv(env, 'QIANDU_APP_ROOT');
  if (override !== undefined) {
    return resolve(override);
  }
  // Module resides at <appRoot>/apps/server/{src|dist}/<file>
  const currentDir = dirname(fileURLToPath(moduleUrl));
  return resolve(currentDir, '..', '..', '..');
}

function readTrimmedEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function resolveConfiguredExecutablePath(raw: string, appRoot: string): string {
  if (isAbsolute(raw) || !/[\\/]/.test(raw)) {
    return raw;
  }
  return resolve(appRoot, raw);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(
      `Invalid QIANDU_PORT "${raw}": expected an integer between 0 and 65535.`,
    );
  }
  return parsed;
}

function parseAuthMode(
  qianduAuthMode: string | undefined,
  authModeAlias: string | undefined,
): AuthMode {
  const raw = qianduAuthMode ?? authModeAlias ?? DEFAULT_AUTH_MODE;
  if (!AUTH_MODES.includes(raw as AuthMode)) {
    throw new Error(
      `Invalid QIANDU_AUTH_MODE "${raw}": expected one of ${AUTH_MODES.join(', ')}.`,
    );
  }
  return raw as AuthMode;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined) {
    return DEFAULT_LOG_LEVEL;
  }
  const normalized = raw.toLowerCase();
  if (!VALID_LOG_LEVELS.includes(normalized as LogLevel)) {
    throw new Error(
      `Invalid QIANDU_LOG_LEVEL "${raw}": expected one of ${VALID_LOG_LEVELS.join(', ')}.`,
    );
  }
  return normalized as LogLevel;
}

function parseExternalHttpsUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid QIANDU_EXTERNAL_HTTPS_URL "${raw}": expected a valid https:// URL.`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid QIANDU_EXTERNAL_HTTPS_URL "${raw}": protocol must be https:.`,
    );
  }
  return parsed.origin;
}

export function loadServerConfig(
  env: Readonly<Record<string, string | undefined>>,
  appRoot: string,
): ServerConfig {
  const host = readTrimmedEnv(env, 'QIANDU_HOST') ?? DEFAULT_HOST;
  const port = parsePort(readTrimmedEnv(env, 'QIANDU_PORT'));
  const authMode = parseAuthMode(
    readTrimmedEnv(env, 'QIANDU_AUTH_MODE'),
    readTrimmedEnv(env, 'AUTH_MODE'),
  );
  const logLevel = parseLogLevel(readTrimmedEnv(env, 'QIANDU_LOG_LEVEL'));

  const dataDir = resolve(
    appRoot,
    readTrimmedEnv(env, 'QIANDU_DATA_DIR') ?? 'data',
  );
  const webDistDir = resolve(
    appRoot,
    readTrimmedEnv(env, 'QIANDU_WEB_DIST_DIR') ?? 'apps/web/dist',
  );
  const promptsDirRaw = readTrimmedEnv(env, 'QIANDU_PROMPTS_DIR');
  const promptsDir =
    promptsDirRaw !== undefined ? resolve(appRoot, promptsDirRaw) : undefined;
  const pdfjsAssetsDirRaw = readTrimmedEnv(env, 'QIANDU_PDFJS_ASSETS_DIR');
  const pdfjsAssetsDir =
    pdfjsAssetsDirRaw !== undefined
      ? resolve(appRoot, pdfjsAssetsDirRaw)
      : undefined;
  const pdftoppmPathRaw = readTrimmedEnv(env, 'QIANDU_PDFTOPPM_PATH');
  const pdftoppmPath =
    pdftoppmPathRaw !== undefined
      ? resolveConfiguredExecutablePath(pdftoppmPathRaw, appRoot)
      : undefined;
  const localOcrBinPathRaw = readTrimmedEnv(env, LOCAL_PPOCR_ENV_VARS.bin);
  const localOcrBinPath =
    localOcrBinPathRaw !== undefined
      ? resolveConfiguredExecutablePath(localOcrBinPathRaw, appRoot)
      : undefined;
  const localOcrModelDirRaw = readTrimmedEnv(
    env,
    LOCAL_PPOCR_ENV_VARS.modelDir,
  );
  const localOcrModelDir =
    localOcrModelDirRaw !== undefined
      ? resolve(appRoot, localOcrModelDirRaw)
      : undefined;
  const masterKey = readTrimmedEnv(env, 'QIANDU_MASTER_KEY');
  const ownerUsername = readTrimmedEnv(env, 'QIANDU_OWNER_USERNAME');
  const rawOwnerPassword = env.QIANDU_OWNER_PASSWORD;
  const ownerPassword =
    rawOwnerPassword !== undefined && rawOwnerPassword.length > 0
      ? rawOwnerPassword
      : undefined;
  const externalHttpsUrl = parseExternalHttpsUrl(
    readTrimmedEnv(env, 'QIANDU_EXTERNAL_HTTPS_URL'),
  );

  return {
    host,
    port,
    dataDir,
    webDistDir,
    ...(promptsDir !== undefined ? { promptsDir } : {}),
    ...(pdfjsAssetsDir !== undefined ? { pdfjsAssetsDir } : {}),
    ...(pdftoppmPath !== undefined ? { pdftoppmPath } : {}),
    ...(localOcrBinPath !== undefined ? { localOcrBinPath } : {}),
    ...(localOcrModelDir !== undefined ? { localOcrModelDir } : {}),
    authMode,
    logLevel,
    appVersion: APP_VERSION,
    ...(masterKey !== undefined ? { masterKey } : {}),
    ...(ownerUsername !== undefined ? { ownerUsername } : {}),
    ...(ownerPassword !== undefined ? { ownerPassword } : {}),
    ...(externalHttpsUrl !== undefined ? { externalHttpsUrl } : {}),
  };
}
