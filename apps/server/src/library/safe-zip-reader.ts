import { posix, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const VIRTUAL_ROOT = resolve('/__qiandu_epub_sandbox__');

export const MAX_EPUB_ZIP_ENTRIES = 10_000;
export const MAX_EPUB_TOTAL_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_EPUB_ENTRY_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

export class EpubArchiveError extends Error {
  readonly statusCode: 400 | 422;
  readonly code = 'VALIDATION_ERROR' as const;

  constructor(message: string, statusCode: 400 | 422 = 400) {
    super(message);
    this.name = 'EpubArchiveError';
    this.statusCode = statusCode;
  }
}

interface SafeZipEntry {
  readonly path: string;
  readonly isDirectory: boolean;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

interface SafeZipReaderOptions {
  readonly maxEntries?: number;
  readonly maxTotalDecompressedBytes?: number;
  readonly maxEntryDecompressedBytes?: number;
}

export interface SafeZipReader {
  readonly entries: readonly SafeZipEntry[];
  readonly totalDecompressedBytes: number;
  hasEntry(entryPath: string): boolean;
  findEntry(entryPath: string): SafeZipEntry | undefined;
  readEntry(entryPath: string): Buffer;
}

function normalizeSlashPath(entryPath: string): string {
  return entryPath.replace(/\\/g, '/');
}

export function isSafeZipEntryPath(entryPath: string): boolean {
  if (entryPath.includes('\0')) {
    return false;
  }
  const normalized = normalizeSlashPath(entryPath);
  const trimmed = normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split('/');
  if (
    !segments.every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    )
  ) {
    return false;
  }
  const resolved = resolve(VIRTUAL_ROOT, trimmed);
  return resolved.startsWith(`${VIRTUAL_ROOT}${sep}`);
}

export function resolveArchiveRelativePath(
  baseFilePath: string,
  rawHref: string,
): string {
  const withoutQueryOrHash = rawHref.split('#', 1)[0]!.split('?', 1)[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQueryOrHash);
  } catch {
    throw new EpubArchiveError(
      `Invalid percent-encoding in EPUB path: "${rawHref}".`,
    );
  }
  const normalizedHref = normalizeSlashPath(decoded).trim();
  if (
    normalizedHref.length === 0 ||
    normalizedHref.includes('\0') ||
    normalizedHref.startsWith('/') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalizedHref)
  ) {
    throw new EpubArchiveError(
      `Unsafe or non-relative EPUB reference path: "${rawHref}".`,
    );
  }
  const baseDir = posix.dirname(normalizeSlashPath(baseFilePath));
  const joined =
    baseDir === '.'
      ? posix.normalize(normalizedHref)
      : posix.normalize(posix.join(baseDir, normalizedHref));
  if (!isSafeZipEntryPath(joined)) {
    throw new EpubArchiveError(
      `EPUB reference escapes archive root: "${rawHref}".`,
    );
  }
  return joined;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  if (buffer.length < 22) {
    return -1;
  }
  const minimumOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minimumOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength <= buffer.length) {
      return offset;
    }
  }
  return -1;
}

function hasZip64ExtraField(extra: Buffer): boolean {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    if (headerId === ZIP64_EXTRA_FIELD_ID) {
      return true;
    }
    offset += 4 + dataSize;
  }
  return false;
}

export function isZipMagicHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

export function openSafeZipBuffer(
  source: Uint8Array,
  options?: SafeZipReaderOptions,
): SafeZipReader {
  const buffer = Buffer.isBuffer(source)
    ? source
    : Buffer.from(source.buffer, source.byteOffset, source.byteLength);

  if (!isZipMagicHeader(buffer)) {
    throw new EpubArchiveError(
      'Invalid EPUB header: archive does not start with PK\\x03\\x04 ZIP magic bytes.',
    );
  }

  const maxEntries = options?.maxEntries ?? MAX_EPUB_ZIP_ENTRIES;
  const maxTotalBytes =
    options?.maxTotalDecompressedBytes ?? MAX_EPUB_TOTAL_DECOMPRESSED_BYTES;
  const maxEntryBytes =
    options?.maxEntryDecompressedBytes ?? MAX_EPUB_ENTRY_DECOMPRESSED_BYTES;

  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new EpubArchiveError(
      'Invalid EPUB ZIP archive: missing end-of-central-directory record.',
    );
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== totalEntries
  ) {
    throw new EpubArchiveError('Unsupported multi-disk EPUB ZIP archive.');
  }
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new EpubArchiveError('ZIP64 EPUB archives are not supported.');
  }
  if (totalEntries > maxEntries) {
    throw new EpubArchiveError(
      `EPUB archive exceeds maximum entry limit (${maxEntries}).`,
    );
  }
  if (centralDirectoryOffset + centralDirectorySize > buffer.length) {
    throw new EpubArchiveError('Truncated EPUB ZIP central directory.');
  }

  const entries: SafeZipEntry[] = [];
  const entryMap = new Map<string, SafeZipEntry>();
  const directoryEnd = centralDirectoryOffset + centralDirectorySize;
  let offset = centralDirectoryOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (
      offset + 46 > directoryEnd ||
      buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      throw new EpubArchiveError(
        `Invalid EPUB ZIP central directory entry #${String(index)}.`,
      );
    }

    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    if ((flags & 0x1) !== 0) {
      throw new EpubArchiveError(
        'Encrypted EPUB ZIP entries are not supported.',
      );
    }

    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    const entryEnd = nameEnd + extraLength + commentLength;
    if (nameEnd > directoryEnd || entryEnd > directoryEnd) {
      throw new EpubArchiveError(
        `Truncated EPUB ZIP central directory entry #${String(index)}.`,
      );
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      hasZip64ExtraField(buffer.subarray(nameEnd, nameEnd + extraLength))
    ) {
      throw new EpubArchiveError('ZIP64 EPUB entries are not supported.');
    }

    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');
    const normalizedPath = normalizeSlashPath(rawName);
    if (!isSafeZipEntryPath(normalizedPath)) {
      throw new EpubArchiveError(
        `Unsafe EPUB ZIP entry path rejected (Zip Slip protection): "${rawName}".`,
      );
    }

    const unixMode = (externalAttributes >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new EpubArchiveError(
        `Symbolic link entry rejected in EPUB archive: "${rawName}".`,
      );
    }

    if (entryMap.has(normalizedPath)) {
      throw new EpubArchiveError(
        `Duplicate EPUB ZIP entry path rejected: "${rawName}".`,
      );
    }
    const entry: SafeZipEntry = {
      path: normalizedPath,
      isDirectory: normalizedPath.endsWith('/'),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    };
    entries.push(entry);
    entryMap.set(normalizedPath, entry);
    offset = entryEnd;
  }

  let totalDecompressed = 0;
  const readEntryPaths = new Set<string>();

  function readEntry(entryPath: string): Buffer {
    const normalizedPath = normalizeSlashPath(entryPath);
    const entry = entryMap.get(normalizedPath);
    if (!entry) {
      throw new EpubArchiveError(
        `EPUB archive entry not found: "${normalizedPath}".`,
        422,
      );
    }
    if (entry.isDirectory) {
      throw new EpubArchiveError(
        `Cannot read directory entry as file: "${normalizedPath}".`,
      );
    }

    const alreadyCounted = readEntryPaths.has(normalizedPath);
    const remainingTotal = maxTotalBytes - totalDecompressed;
    if (remainingTotal < 0 || entry.uncompressedSize > maxEntryBytes) {
      throw new EpubArchiveError(
        `EPUB entry "${normalizedPath}" exceeds maximum decompressed size limit.`,
      );
    }
    if (!alreadyCounted && entry.uncompressedSize > remainingTotal) {
      throw new EpubArchiveError(
        `EPUB archive exceeds maximum decompressed size limit (${maxTotalBytes} bytes).`,
      );
    }

    const localOffset = entry.localHeaderOffset;
    if (
      localOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE
    ) {
      throw new EpubArchiveError(
        `Invalid ZIP local header for "${normalizedPath}".`,
      );
    }

    const nameLength = buffer.readUInt16LE(localOffset + 26);
    const extraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + nameLength + extraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) {
      throw new EpubArchiveError(
        `Truncated ZIP entry payload for "${normalizedPath}".`,
      );
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    const hardCap = alreadyCounted
      ? maxEntryBytes
      : Math.min(maxEntryBytes, remainingTotal);

    let content: Buffer;
    if (entry.method === 0) {
      if (compressed.byteLength > hardCap) {
        throw new EpubArchiveError(
          `EPUB archive exceeds maximum decompressed size limit (${maxTotalBytes} bytes).`,
        );
      }
      content = Buffer.from(compressed);
    } else if (entry.method === 8) {
      try {
        content = inflateRawSync(compressed, { maxOutputLength: hardCap });
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new EpubArchiveError(
            `EPUB archive exceeds maximum decompressed size limit (${hardCap} bytes).`,
          );
        }
        throw new EpubArchiveError(
          `Failed to decompress EPUB entry "${normalizedPath}".`,
        );
      }
    } else {
      throw new EpubArchiveError(
        `Unsupported ZIP compression method ${String(entry.method)} for "${normalizedPath}".`,
      );
    }

    if (content.byteLength !== entry.uncompressedSize) {
      throw new EpubArchiveError(
        `EPUB entry size mismatch for "${normalizedPath}".`,
      );
    }

    if (!alreadyCounted) {
      totalDecompressed += content.byteLength;
      readEntryPaths.add(normalizedPath);
      if (totalDecompressed > maxTotalBytes) {
        throw new EpubArchiveError(
          `EPUB archive exceeds maximum decompressed size limit (${maxTotalBytes} bytes).`,
        );
      }
    }

    return content;
  }

  return {
    entries,
    get totalDecompressedBytes(): number {
      return totalDecompressed;
    },
    hasEntry(entryPath: string): boolean {
      return entryMap.has(normalizeSlashPath(entryPath));
    },
    findEntry(entryPath: string): SafeZipEntry | undefined {
      return entryMap.get(normalizeSlashPath(entryPath));
    },
    readEntry,
  };
}

export function assertValidEpubArchive(reader: SafeZipReader): void {
  if (!reader.hasEntry('META-INF/container.xml')) {
    throw new EpubArchiveError(
      'Invalid EPUB archive: missing META-INF/container.xml.',
    );
  }
  if (reader.hasEntry('mimetype')) {
    const mimetype = reader
      .readEntry('mimetype')
      .toString('utf8')
      .trim()
      .toLowerCase();
    if (mimetype !== '' && mimetype !== 'application/epub+zip') {
      throw new EpubArchiveError(
        `Invalid EPUB mimetype entry: expected "application/epub+zip", got "${mimetype}".`,
      );
    }
  }
}
