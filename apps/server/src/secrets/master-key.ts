import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { DataDirLayout, ResolvedDataPath } from '../storage/data-dir.ts';

export const MASTER_KEY_BYTES = 32;
const MASTER_KEY_FILE_NAME = 'master.key';

interface LoadMasterKeyOptions {
  readonly dataDir: DataDirLayout;
  readonly envMasterKey?: string;
}

export interface MasterKeyHandle {
  readonly key: Buffer;
  readonly source: 'env' | 'file';
  readonly keyRelativePath?: string;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function decodeStrictBase64(value: string): Buffer | null {
  const isStd = BASE64_STD_RE.test(value);
  const isUrl = !isStd && BASE64_URL_RE.test(value);
  if (!isStd && !isUrl) {
    return null;
  }

  const normalized = isUrl
    ? value.replace(/-/g, '+').replace(/_/g, '/')
    : value;
  const unpadded = normalized.replace(/=+$/, '');
  if (unpadded.length !== 43) {
    return null;
  }
  if (normalized.length !== 43 && normalized.length !== 44) {
    return null;
  }

  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.byteLength !== MASTER_KEY_BYTES) {
    return null;
  }

  // Verify canonical encoding (rejects non-zero trailing pad bits).
  const canonicalUnpadded = decoded.toString('base64').replace(/=+$/, '');
  if (canonicalUnpadded !== unpadded) {
    return null;
  }
  return decoded;
}

export function parseMasterKey(
  raw: string,
  sourceLabel = 'QIANDU_MASTER_KEY',
): Buffer {
  const trimmed = raw.trim();
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const fromBase64 = decodeStrictBase64(trimmed);
  if (fromBase64 !== null) {
    return fromBase64;
  }

  throw new Error(
    `Invalid ${sourceLabel}: expected exactly 32 bytes encoded as 64-character hex or base64.`,
  );
}

function readExistingMasterKeyFile(keyLocation: ResolvedDataPath): MasterKeyHandle {
  if (process.platform !== 'win32') {
    chmodSync(keyLocation.absolutePath, 0o600);
  }
  const content = readFileSync(keyLocation.absolutePath, 'utf8');
  return {
    key: parseMasterKey(content, keyLocation.relativePath),
    source: 'file',
    keyRelativePath: keyLocation.relativePath,
  };
}

export function loadOrCreateMasterKey(
  options: LoadMasterKeyOptions,
): MasterKeyHandle {
  const envValue = options.envMasterKey?.trim();
  if (envValue) {
    return {
      key: parseMasterKey(envValue, 'QIANDU_MASTER_KEY'),
      source: 'env',
    };
  }

  const keyLocation = options.dataDir.resolveRelative(
    'secrets',
    MASTER_KEY_FILE_NAME,
  );

  if (existsSync(keyLocation.absolutePath)) {
    return readExistingMasterKeyFile(keyLocation);
  }

  const generated = randomBytes(MASTER_KEY_BYTES);
  const encoded = `${generated.toString('hex')}\n`;
  const tempFileName = `.${MASTER_KEY_FILE_NAME}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const tempLocation = options.dataDir.resolveRelative('secrets', tempFileName);

  // Write complete key material to a 0600 temp file, then atomically link to master.key.
  writeFileSync(tempLocation.absolutePath, encoded, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  try {
    if (process.platform !== 'win32') {
      chmodSync(tempLocation.absolutePath, 0o600);
    }
    linkSync(tempLocation.absolutePath, keyLocation.absolutePath);
    if (process.platform !== 'win32') {
      chmodSync(keyLocation.absolutePath, 0o600);
    }
    return {
      key: generated,
      source: 'file',
      keyRelativePath: keyLocation.relativePath,
    };
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === 'EEXIST') {
      return readExistingMasterKeyFile(keyLocation);
    }
    throw error;
  } finally {
    try {
      unlinkSync(tempLocation.absolutePath);
    } catch {
      // Ignore cleanup errors if temp file was already removed.
    }
  }
}
