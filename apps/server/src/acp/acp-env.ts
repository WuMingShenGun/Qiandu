import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { AcpDriver } from '@qiandu/shared';
import { SecretDecryptionError, type SecretCipher } from '../secrets/crypto.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';

const VALID_ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SENSITIVE_ENV_KEY_REGEX =
  /(?:KEY|TOKEN|SECRET|PASS|AUTH|COOKIE|CREDENTIAL)/i;
const PROXY_ENV_KEY_REGEX = /(?:^|_)PROXY$/i;
const STRIPPED_QIANDU_EXACT_KEYS = new Set([
  'QIANDU_MASTER_KEY',
  'QIANDU_OWNER_PASSWORD',
  'QIANDU_OWNER_USERNAME',
]);
const STRIPPED_QIANDU_SECRET_REGEX =
  /^QIANDU_.*(?:KEY|TOKEN|SECRET|PASS|PWD|AUTH|COOKIE|CREDENTIAL|OWNER)/i;
const MIN_ACP_ENV_SECRET_LENGTH = 8;
const COMMON_NON_SECRET_TOKENS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
  'development',
  'production',
  'test',
]);

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function registerSafeSecretCandidate(
  candidate: string | undefined | null,
  redactor: SecretRedactor,
): void {
  if (typeof candidate !== 'string') {
    return;
  }
  const trimmed = candidate.trim();
  if (
    trimmed.length < MIN_ACP_ENV_SECRET_LENGTH ||
    COMMON_NON_SECRET_TOKENS.has(trimmed.toLowerCase())
  ) {
    return;
  }
  redactor.register(trimmed);
}

function registerProxyUrlCredentials(
  rawUrl: string,
  redactor: SecretRedactor,
): void {
  const trimmed = rawUrl.trim();
  if (!trimmed.includes('@')) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    try {
      parsed = new URL(`http://${trimmed}`);
    } catch {
      return;
    }
  }
  if (parsed.password) {
    registerSafeSecretCandidate(parsed.password, redactor);
    registerSafeSecretCandidate(
      safeDecodeURIComponent(parsed.password),
      redactor,
    );
    if (parsed.username) {
      registerSafeSecretCandidate(
        `${parsed.username}:${parsed.password}`,
        redactor,
      );
      registerSafeSecretCandidate(
        `${safeDecodeURIComponent(parsed.username)}:${safeDecodeURIComponent(parsed.password)}`,
        redactor,
      );
    }
  } else if (parsed.username) {
    registerSafeSecretCandidate(parsed.username, redactor);
    registerSafeSecretCandidate(
      safeDecodeURIComponent(parsed.username),
      redactor,
    );
  }
}

function registerAcpEnvSecrets(
  entries: AcpEnvEntries,
  redactor: SecretRedactor,
): void {
  for (const [key, value] of Object.entries(entries)) {
    if (typeof value !== 'string') {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (PROXY_ENV_KEY_REGEX.test(key) && upperKey !== 'NO_PROXY') {
      registerProxyUrlCredentials(value, redactor);
    }
    if (SENSITIVE_ENV_KEY_REGEX.test(key)) {
      registerSafeSecretCandidate(value, redactor);
    }
  }
}

function isStrippedInheritedServerEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    STRIPPED_QIANDU_EXACT_KEYS.has(upper) ||
    STRIPPED_QIANDU_SECRET_REGEX.test(key)
  );
}

type AcpEnvEntries = Readonly<Record<string, string | null>>;

export interface ParsedAcpEnv {
  readonly entries: AcpEnvEntries;
  readonly set: Readonly<Record<string, string>>;
  readonly unset: readonly string[];
  readonly keys: readonly string[];
  readonly hash: string;
}

export class AcpEnvParseError extends Error {
  readonly line: number;

  constructor(line: number, detail: string) {
    super(`Line ${line}: ${detail}`);
    this.name = 'AcpEnvParseError';
    this.line = line;
  }
}

function parseRawEnvValue(rawValue: string, lineNumber: number): string | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    // Explicit KEY= deletion from inherited process environment.
    return null;
  }

  if (trimmed.includes('\0')) {
    throw new AcpEnvParseError(
      lineNumber,
      'environment value must not contain NUL bytes.',
    );
  }

  const first = trimmed[0];
  if (first === '"' || first === "'") {
    if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== first) {
      throw new AcpEnvParseError(
        lineNumber,
        `unclosed ${first === '"' ? 'double' : 'single'}-quoted value.`,
      );
    }
    const inner = trimmed.slice(1, -1);
    if (first === "'") {
      return inner;
    }
    // Unescape common escapes in double-quoted strings without expanding ${VAR}.
    return inner.replace(/\\(["\\nrt])/g, (_match, seq: string) => {
      switch (seq) {
        case '"':
          return '"';
        case '\\':
          return '\\';
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        default:
          return seq;
      }
    });
  }

  return trimmed;
}

function computeAcpEnvHash(entries: AcpEnvEntries): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) {
    return '';
  }
  const canonical: Record<string, string | null> = {};
  for (const key of keys) {
    canonical[key] = entries[key] ?? null;
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function buildParsedAcpEnvFromEntries(
  entries: AcpEnvEntries,
): ParsedAcpEnv {
  const keys = Object.keys(entries).sort();
  const normalized: Record<string, string | null> = {};
  const set: Record<string, string> = {};
  const unset: string[] = [];

  for (const key of keys) {
    const val = entries[key] ?? null;
    normalized[key] = val;
    if (val === null) {
      unset.push(key);
    } else {
      set[key] = val;
    }
  }

  return {
    entries: normalized,
    set,
    unset,
    keys,
    hash: computeAcpEnvHash(normalized),
  };
}

export function parseAcpEnv(rawText: string): ParsedAcpEnv {
  const lines = rawText.split(/\r?\n/);
  const entries: Record<string, string | null> = {};

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const trimmedLine = lines[i]!.trim();

    if (trimmedLine.length === 0 || trimmedLine.startsWith('#')) {
      continue;
    }

    const withoutExport = /^export\s+/.test(trimmedLine)
      ? trimmedLine.replace(/^export\s+/, '')
      : trimmedLine;

    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex === -1) {
      throw new AcpEnvParseError(
        lineNumber,
        'expected KEY=VALUE assignment (missing "=").',
      );
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!VALID_ENV_KEY_REGEX.test(key)) {
      throw new AcpEnvParseError(
        lineNumber,
        `invalid environment variable key "${key}" (must match ^[A-Za-z_][A-Za-z0-9_]*$).`,
      );
    }

    const rawValue = withoutExport.slice(eqIndex + 1);
    entries[key] = parseRawEnvValue(rawValue, lineNumber);
  }

  return buildParsedAcpEnvFromEntries(entries);
}

function acpEnvAad(providerId: string): string {
  return `acp:${providerId}:env`;
}

export function encryptAcpEnv(
  providerId: string,
  parsed: ParsedAcpEnv,
  cipher: SecretCipher,
  redactor: SecretRedactor,
): string | null {
  registerAcpEnvSecrets(parsed.entries, redactor);
  if (parsed.keys.length === 0) {
    return null;
  }
  return cipher.encrypt(JSON.stringify(parsed.entries), acpEnvAad(providerId));
}

export function decryptAcpEnv(
  providerId: string,
  encrypted: string | null,
  cipher: SecretCipher,
  redactor: SecretRedactor,
): ParsedAcpEnv {
  if (!encrypted) {
    return buildParsedAcpEnvFromEntries({});
  }
  let rawJson: string;
  try {
    rawJson = cipher.decrypt(encrypted, acpEnvAad(providerId));
  } catch (error) {
    if (error instanceof SecretDecryptionError) {
      return buildParsedAcpEnvFromEntries({});
    }
    throw error;
  }
  const rawObj = JSON.parse(rawJson) as Record<string, unknown>;
  const entries: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(rawObj)) {
    if (typeof val === 'string') {
      entries[key] = val;
    } else if (val === null) {
      entries[key] = null;
    }
  }
  registerAcpEnvSecrets(entries, redactor);
  return buildParsedAcpEnvFromEntries(entries);
}

interface BuildChildEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly parsedEnv: ParsedAcpEnv;
  readonly authHomeAbsPath: string;
  readonly driver: AcpDriver;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export function buildChildProcessEnv(
  options: BuildChildEnvOptions,
): NodeJS.ProcessEnv {
  const { authHomeAbsPath, parsedEnv, extraEnv } = options;
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };

  // Strip sensitive Qiandu server secrets from inherited process.env before applying acp.env.
  for (const key of Object.keys(env)) {
    if (isStrippedInheritedServerEnvKey(key)) {
      delete env[key];
    }
  }

  // Isolate CLI credentials & caches inside authHome without touching host home config.
  env.HOME = authHomeAbsPath;
  env.XDG_CONFIG_HOME = join(authHomeAbsPath, '.config');
  env.XDG_DATA_HOME = join(authHomeAbsPath, '.local', 'share');
  env.XDG_STATE_HOME = join(authHomeAbsPath, '.local', 'state');
  env.XDG_CACHE_HOME = join(authHomeAbsPath, '.cache');
  env.AGY_HOME = authHomeAbsPath;
  env.GEMINI_CLI_HOME = authHomeAbsPath;
  env.QIANDU_ACP_AUTH_HOME = authHomeAbsPath;

  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      env[key] = val;
    }
  }

  for (const [key, value] of Object.entries(parsedEnv.entries)) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return env;
}
