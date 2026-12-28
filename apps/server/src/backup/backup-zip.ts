import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  EpubArchiveError,
  isSafeZipEntryPath,
  openSafeZipBuffer,
} from '../library/safe-zip-reader.ts';

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIR_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;

const MAX_BACKUP_ZIP_ENTRIES = 50_000;
const MAX_BACKUP_TOTAL_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_BACKUP_ENTRY_DECOMPRESSED_BYTES = 1024 * 1024 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeRelativeZipPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
}

export function isSecretsBackupPath(rawPath: string): boolean {
  const normalized = normalizeRelativeZipPath(rawPath).toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  const segments = normalized.split('/');
  return segments[0] === 'secrets';
}

export function isForbiddenBackupPath(rawPath: string): boolean {
  const normalized = normalizeRelativeZipPath(rawPath).toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  if (isSecretsBackupPath(normalized)) {
    return true;
  }
  const segments = normalized.split('/');
  const first = segments[0]!;
  if (first === 'logs') {
    return true;
  }
  if (first === 'db' && segments.length > 1) {
    const second = segments[1]!;
    if (
      second.startsWith('rollback-') ||
      second.startsWith('.restore-staging-') ||
      second === 'snapshots'
    ) {
      return true;
    }
  }
  if (first.startsWith('rollback-') || first.startsWith('.restore-staging-')) {
    return true;
  }
  return false;
}

function assertBackupEntryAllowed(entryPath: string): string {
  if (entryPath.startsWith('/') || entryPath.startsWith('\\')) {
    throw new Error(`Unsafe backup ZIP entry path rejected: "${entryPath}".`);
  }
  const normalized = normalizeRelativeZipPath(entryPath);
  if (!isSafeZipEntryPath(normalized)) {
    throw new Error(`Unsafe backup ZIP entry path rejected: "${entryPath}".`);
  }
  if (isSecretsBackupPath(normalized)) {
    throw new Error(
      `CRITICAL_SECURITY_ABORT: Refusing to include secrets/ path in backup archive: "${entryPath}".`,
    );
  }
  if (isForbiddenBackupPath(normalized)) {
    throw new Error(
      `Forbidden path rejected for backup archive: "${entryPath}".`,
    );
  }
  return normalized;
}

export interface BackupZipSourceEntry {
  readonly zipPath: string;
  readonly absoluteSourcePath?: string;
  readonly content?: Buffer;
}

interface CentralDirRecord {
  readonly nameBytes: Buffer;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export function sha256FileHex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function writeBackupZipFile(
  outputPath: string,
  entries: readonly BackupZipSourceEntry[],
): void {
  mkdirSync(dirname(outputPath), { recursive: true });
  const fd = openSync(outputPath, 'w', 0o600);
  const centralRecords: CentralDirRecord[] = [];
  const seen = new Set<string>();
  let offset = 0;

  try {
    for (const entry of entries) {
      const normalized = assertBackupEntryAllowed(entry.zipPath);
      if (seen.has(normalized)) {
        throw new Error(`Duplicate backup ZIP entry path: "${normalized}".`);
      }
      seen.add(normalized);

      const raw =
        entry.content ??
        (entry.absoluteSourcePath
          ? readFileSync(entry.absoluteSourcePath)
          : Buffer.alloc(0));
      const uncompressedSize = raw.byteLength;
      const crc = crc32(raw);

      // Use DEFLATE unless storing an already-compressed or tiny payload.
      const deflated =
        uncompressedSize > 0 ? deflateRawSync(raw, { level: 6 }) : raw;
      const useDeflate =
        uncompressedSize > 0 && deflated.byteLength < uncompressedSize;
      const method = useDeflate ? 8 : 0;
      const payload = useDeflate ? deflated : raw;
      const compressedSize = payload.byteLength;
      const nameBytes = Buffer.from(normalized, 'utf8');

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
      localHeader.writeUInt16LE(20, 4); // version needed: 2.0
      localHeader.writeUInt16LE(UTF8_FLAG, 6);
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0x21, 12); // mod date (1980-01-01)
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(compressedSize, 18);
      localHeader.writeUInt32LE(uncompressedSize, 22);
      localHeader.writeUInt16LE(nameBytes.byteLength, 26);
      localHeader.writeUInt16LE(0, 28); // extra len

      const localHeaderOffset = offset;
      writeSync(fd, localHeader);
      writeSync(fd, nameBytes);
      if (payload.byteLength > 0) {
        writeSync(fd, payload);
      }
      offset +=
        localHeader.byteLength + nameBytes.byteLength + payload.byteLength;

      centralRecords.push({
        nameBytes,
        method,
        crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;

    for (const record of centralRecords) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL_DIR_HEADER_SIGNATURE, 0);
      header.writeUInt16LE(20, 4); // version made by
      header.writeUInt16LE(20, 6); // version needed
      header.writeUInt16LE(UTF8_FLAG, 8);
      header.writeUInt16LE(record.method, 10);
      header.writeUInt16LE(0, 12); // mod time
      header.writeUInt16LE(0x21, 14); // mod date
      header.writeUInt32LE(record.crc, 16);
      header.writeUInt32LE(record.compressedSize, 20);
      header.writeUInt32LE(record.uncompressedSize, 24);
      header.writeUInt16LE(record.nameBytes.byteLength, 28);
      header.writeUInt16LE(0, 30); // extra len
      header.writeUInt16LE(0, 32); // comment len
      header.writeUInt16LE(0, 34); // disk start
      header.writeUInt16LE(0, 36); // internal attrs
      header.writeUInt32LE(0, 38); // external attrs
      header.writeUInt32LE(record.localHeaderOffset, 42);

      writeSync(fd, header);
      writeSync(fd, record.nameBytes);
      centralDirSize += header.byteLength + record.nameBytes.byteLength;
    }

    if (centralRecords.length > 0xffff) {
      throw new Error(
        `Backup ZIP entry count (${centralRecords.length}) exceeds standard ZIP limit (65535).`,
      );
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(END_OF_CENTRAL_DIR_SIGNATURE, 0);
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // central dir disk
    eocd.writeUInt16LE(centralRecords.length, 8);
    eocd.writeUInt16LE(centralRecords.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20); // comment len
    writeSync(fd, eocd);
  } finally {
    closeSync(fd);
  }
}

export class BackupArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupArchiveError';
  }
}

export function extractBackupZipSafe(
  zipBytes: Uint8Array,
  targetDir: string,
): string[] {
  let reader;
  try {
    reader = openSafeZipBuffer(zipBytes, {
      maxEntries: MAX_BACKUP_ZIP_ENTRIES,
      maxTotalDecompressedBytes: MAX_BACKUP_TOTAL_DECOMPRESSED_BYTES,
      maxEntryDecompressedBytes: MAX_BACKUP_ENTRY_DECOMPRESSED_BYTES,
    });
  } catch (error) {
    if (error instanceof EpubArchiveError) {
      throw new BackupArchiveError(
        error.message.replace(/\bEPUB\b/g, 'backup'),
      );
    }
    throw error;
  }

  const resolvedRoot = resolve(targetDir);
  mkdirSync(resolvedRoot, { recursive: true });
  const extractedPaths: string[] = [];

  for (const entry of reader.entries) {
    if (isSecretsBackupPath(entry.path)) {
      throw new BackupArchiveError(
        `Backup archive rejected: contains forbidden secrets/ path "${entry.path}".`,
      );
    }
    if (isForbiddenBackupPath(entry.path)) {
      throw new BackupArchiveError(
        `Backup archive rejected: contains forbidden path "${entry.path}".`,
      );
    }
    if (entry.isDirectory) {
      continue;
    }
    const targetPath = resolve(resolvedRoot, entry.path);
    if (!targetPath.startsWith(`${resolvedRoot}${sep}`)) {
      throw new BackupArchiveError(
        `Backup archive rejected: path escapes staging directory "${entry.path}".`,
      );
    }
    let content: Buffer;
    try {
      content = reader.readEntry(entry.path);
    } catch (error) {
      if (error instanceof EpubArchiveError) {
        throw new BackupArchiveError(
          error.message.replace(/\bEPUB\b/g, 'backup'),
        );
      }
      throw error;
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
    extractedPaths.push(entry.path);
  }

  return extractedPaths;
}
