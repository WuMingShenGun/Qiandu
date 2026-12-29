import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;

const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export interface ZipBufferEntry {
  readonly path: string;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ZipBufferArchive {
  readonly entries: readonly ZipBufferEntry[];
  readEntry(entry: ZipBufferEntry): Buffer;
}

interface OpenZipBufferOptions {
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
}

export function isSafeZipEntryPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, '/');
  const trimmed = normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
  if (trimmed.length === 0) {
    return false;
  }
  if (
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes('\0')
  ) {
    return false;
  }
  return trimmed
    .split('/')
    .every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    );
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

export function openZipBuffer(
  rawBytes: Buffer | Uint8Array,
  options?: OpenZipBufferOptions,
): ZipBufferArchive {
  const buffer = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new Error('Not a ZIP archive (missing end-of-central-directory).');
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
    throw new Error('Unsupported multi-disk ZIP archive.');
  }
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new Error('ZIP64 archives are not supported.');
  }
  if (centralDirectoryOffset + centralDirectorySize > buffer.length) {
    throw new Error('Truncated ZIP central directory.');
  }

  const entries: ZipBufferEntry[] = [];
  const directoryEnd = centralDirectoryOffset + centralDirectorySize;
  let offset = centralDirectoryOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (
      offset + 46 > directoryEnd ||
      buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      throw new Error(`Invalid ZIP central directory entry #${index}.`);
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
      throw new Error('Encrypted ZIP entries are not supported.');
    }
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    const entryEnd = nameEnd + extraLength + commentLength;
    if (nameEnd > directoryEnd || entryEnd > directoryEnd) {
      throw new Error(`Truncated ZIP central directory entry #${index}.`);
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      hasZip64ExtraField(buffer.subarray(nameEnd, nameEnd + extraLength))
    ) {
      throw new Error('ZIP64 entries are not supported.');
    }

    const path = buffer
      .subarray(nameStart, nameEnd)
      .toString('utf8')
      .replace(/\\/g, '/');
    if (!isSafeZipEntryPath(path)) {
      throw new Error(`Unsafe ZIP entry path rejected: "${path}".`);
    }

    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const isSymlink = (unixMode & 0o170000) === 0o120000;
    if (isSymlink) {
      throw new Error(`ZIP symlink entry rejected: "${path}".`);
    }

    entries.push({
      path,
      isDirectory: path.endsWith('/'),
      isSymlink: false,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset = entryEnd;
  }

  let totalReadBytes = 0;

  return {
    entries,
    readEntry(entry: ZipBufferEntry): Buffer {
      if (entry.uncompressedSize > maxEntryBytes) {
        throw new Error(
          `ZIP entry "${entry.path}" exceeds uncompressed size limit (${maxEntryBytes} bytes).`,
        );
      }
      const remainingBudget = maxTotalBytes - totalReadBytes;
      const effectiveLimit = Math.min(maxEntryBytes, remainingBudget);
      if (effectiveLimit < 0 || entry.uncompressedSize > remainingBudget) {
        throw new Error(
          `ZIP archive exceeds total uncompressed size limit (${maxTotalBytes} bytes).`,
        );
      }

      const localOffset = entry.localHeaderOffset;
      if (
        localOffset + 30 > buffer.length ||
        buffer.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE
      ) {
        throw new Error(`Invalid ZIP local file header for "${entry.path}".`);
      }
      const nameLength = buffer.readUInt16LE(localOffset + 26);
      const extraLength = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + nameLength + extraLength;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > buffer.length) {
        throw new Error(`Truncated ZIP entry data for "${entry.path}".`);
      }

      const compressed = buffer.subarray(dataStart, dataEnd);
      let content: Buffer;
      if (entry.method === 0) {
        if (compressed.length > effectiveLimit) {
          throw new Error(
            `ZIP entry "${entry.path}" exceeds uncompressed size limit.`,
          );
        }
        content = Buffer.from(compressed);
      } else if (entry.method === 8) {
        try {
          content = inflateRawSync(compressed, {
            maxOutputLength: Math.max(0, effectiveLimit),
          });
        } catch (error) {
          const code =
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code: unknown }).code)
              : '';
          if (code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error(
              `ZIP entry "${entry.path}" exceeds uncompressed size limit.`,
              { cause: error },
            );
          }
          throw error;
        }
      } else {
        throw new Error(
          `Unsupported ZIP compression method ${entry.method} for "${entry.path}".`,
        );
      }

      if (content.length !== entry.uncompressedSize) {
        throw new Error(`ZIP entry size mismatch for "${entry.path}".`);
      }
      totalReadBytes += content.length;
      return content;
    },
  };
}
