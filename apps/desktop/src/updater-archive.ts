import { dirname, join, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { rawFs, withNoAsar } from './raw-fs.ts';

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;

function isSafeZipEntryPath(entryPath: string): boolean {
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

function readExact(
  fd: number,
  length: number,
  position: number,
  archivePath: string,
): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const chunk = rawFs.readSync(
      fd,
      buf,
      bytesRead,
      length - bytesRead,
      position + bytesRead,
    );
    if (chunk === 0) {
      throw new Error(`Unexpected end of ZIP archive: ${archivePath}`);
    }
    bytesRead += chunk;
  }
  return buf;
}

function readUInt64AsSafeNumber(buf: Buffer, offset: number): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ZIP64 field exceeds safe integer range.');
  }
  return Number(value);
}

interface ArchiveDirectory {
  readonly totalEntries: number;
  readonly centralDirectorySize: number;
  readonly centralDirectoryOffset: number;
}

function locateCentralDirectory(
  fd: number,
  fileSize: number,
  archivePath: string,
): ArchiveDirectory {
  if (fileSize < 22) {
    throw new Error(`Not a valid ZIP archive: ${archivePath}`);
  }
  const searchLength = Math.min(fileSize, 22 + 0xffff);
  const searchStart = fileSize - searchLength;
  const tail = readExact(fd, searchLength, searchStart, archivePath);

  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = tail.readUInt16LE(i + 20);
    if (i + 22 + commentLength <= tail.length) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error(
      `Not a valid ZIP archive (missing EOCD record): ${archivePath}`,
    );
  }

  let totalEntries = tail.readUInt16LE(eocdPos + 10);
  let centralDirectorySize = tail.readUInt32LE(eocdPos + 12);
  let centralDirectoryOffset = tail.readUInt32LE(eocdPos + 16);

  const needsZip64 =
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff;

  if (needsZip64) {
    const eocdFileOffset = searchStart + eocdPos;
    if (eocdFileOffset < 20) {
      throw new Error(`Truncated ZIP64 EOCD locator: ${archivePath}`);
    }
    const locator = readExact(fd, 20, eocdFileOffset - 20, archivePath);
    if (locator.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIGNATURE) {
      throw new Error(`Missing ZIP64 EOCD locator: ${archivePath}`);
    }
    const eocd64Offset = readUInt64AsSafeNumber(locator, 8);
    const eocd64 = readExact(fd, 56, eocd64Offset, archivePath);
    if (eocd64.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
      throw new Error(`Invalid ZIP64 EOCD record: ${archivePath}`);
    }
    totalEntries = readUInt64AsSafeNumber(eocd64, 32);
    centralDirectorySize = readUInt64AsSafeNumber(eocd64, 40);
    centralDirectoryOffset = readUInt64AsSafeNumber(eocd64, 48);
  }

  if (centralDirectoryOffset + centralDirectorySize > fileSize) {
    throw new Error(`Truncated ZIP central directory: ${archivePath}`);
  }
  return { totalEntries, centralDirectorySize, centralDirectoryOffset };
}

function resolveZip64Fields(
  extra: Buffer,
  compressedSize: number,
  uncompressedSize: number,
  localHeaderOffset: number,
): {
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
} {
  let outCompressed = compressedSize;
  let outUncompressed = uncompressedSize;
  let outLocalOffset = localHeaderOffset;
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    if (headerId === ZIP64_EXTRA_FIELD_ID) {
      let cursor = offset + 4;
      const end = cursor + dataSize;
      if (outUncompressed === 0xffffffff && cursor + 8 <= end) {
        outUncompressed = readUInt64AsSafeNumber(extra, cursor);
        cursor += 8;
      }
      if (outCompressed === 0xffffffff && cursor + 8 <= end) {
        outCompressed = readUInt64AsSafeNumber(extra, cursor);
        cursor += 8;
      }
      if (outLocalOffset === 0xffffffff && cursor + 8 <= end) {
        outLocalOffset = readUInt64AsSafeNumber(extra, cursor);
      }
      break;
    }
    offset += 4 + dataSize;
  }
  return {
    compressedSize: outCompressed,
    uncompressedSize: outUncompressed,
    localHeaderOffset: outLocalOffset,
  };
}

export function extractZipArchive(zipPath: string, destDir: string): void {
  withNoAsar(() => {
    const resolvedDest = resolve(destDir);
    rawFs.mkdirSync(resolvedDest, { recursive: true });
    const fd = rawFs.openSync(zipPath, 'r');
    try {
      const fileSize = rawFs.fstatSync(fd).size;
      const directory = locateCentralDirectory(fd, fileSize, zipPath);
      const cdBuf = readExact(
        fd,
        directory.centralDirectorySize,
        directory.centralDirectoryOffset,
        zipPath,
      );

      let offset = 0;
      for (let index = 0; index < directory.totalEntries; index += 1) {
        if (
          offset + 46 > cdBuf.length ||
          cdBuf.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE
        ) {
          throw new Error(
            `Invalid ZIP central directory entry #${String(index)} in ${zipPath}`,
          );
        }
        const flags = cdBuf.readUInt16LE(offset + 8);
        const method = cdBuf.readUInt16LE(offset + 10);
        const rawCompressed = cdBuf.readUInt32LE(offset + 20);
        const rawUncompressed = cdBuf.readUInt32LE(offset + 24);
        const nameLength = cdBuf.readUInt16LE(offset + 28);
        const extraLength = cdBuf.readUInt16LE(offset + 30);
        const commentLength = cdBuf.readUInt16LE(offset + 32);
        const externalAttrs = cdBuf.readUInt32LE(offset + 38);
        const rawLocalOffset = cdBuf.readUInt32LE(offset + 42);
        if ((flags & 0x1) !== 0) {
          throw new Error(
            `Encrypted ZIP entries are not supported: ${zipPath}`,
          );
        }
        const nameStart = offset + 46;
        const nameEnd = nameStart + nameLength;
        const extraEnd = nameEnd + extraLength;
        const entryEnd = extraEnd + commentLength;
        if (entryEnd > cdBuf.length) {
          throw new Error(
            `Truncated ZIP central directory entry #${String(index)} in ${zipPath}`,
          );
        }
        const entryPath = cdBuf
          .subarray(nameStart, nameEnd)
          .toString('utf8')
          .replace(/\\/g, '/');
        if (!isSafeZipEntryPath(entryPath)) {
          throw new Error(`Unsafe ZIP entry path rejected: "${entryPath}"`);
        }
        const unixMode = (externalAttrs >>> 16) & 0xffff;
        if ((unixMode & 0xf000) === 0xa000) {
          throw new Error(
            `Symlink ZIP entries are not supported: "${entryPath}"`,
          );
        }

        const sizes = resolveZip64Fields(
          cdBuf.subarray(nameEnd, extraEnd),
          rawCompressed,
          rawUncompressed,
          rawLocalOffset,
        );
        offset = entryEnd;

        const targetPath = resolve(resolvedDest, entryPath);
        if (
          targetPath !== resolvedDest &&
          !targetPath.startsWith(resolvedDest + sep)
        ) {
          throw new Error(`Unsafe ZIP entry target rejected: "${entryPath}"`);
        }

        if (entryPath.endsWith('/')) {
          rawFs.mkdirSync(targetPath, { recursive: true });
          continue;
        }

        const localHeader = readExact(fd, 30, sizes.localHeaderOffset, zipPath);
        if (localHeader.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
          throw new Error(`Invalid ZIP local header for "${entryPath}"`);
        }
        const localNameLen = localHeader.readUInt16LE(26);
        const localExtraLen = localHeader.readUInt16LE(28);
        const dataOffset =
          sizes.localHeaderOffset + 30 + localNameLen + localExtraLen;
        if (dataOffset + sizes.compressedSize > fileSize) {
          throw new Error(`Truncated ZIP entry data for "${entryPath}"`);
        }

        const compressed =
          sizes.compressedSize === 0
            ? Buffer.alloc(0)
            : readExact(fd, sizes.compressedSize, dataOffset, zipPath);
        let content: Buffer;
        if (method === 0) {
          content = compressed;
        } else if (method === 8) {
          content = inflateRawSync(compressed);
        } else {
          throw new Error(
            `Unsupported ZIP compression method ${String(method)} for "${entryPath}"`,
          );
        }
        if (content.length !== sizes.uncompressedSize) {
          throw new Error(
            `ZIP entry size mismatch for "${entryPath}": expected ${String(sizes.uncompressedSize)}, got ${String(content.length)}`,
          );
        }
        rawFs.mkdirSync(dirname(targetPath), { recursive: true });
        rawFs.writeFileSync(targetPath, content);
      }
    } finally {
      rawFs.closeSync(fd);
    }
  });
}

export function resolveExtractedRoot(stagingDir: string): string {
  return withNoAsar(() => {
    const entries = rawFs.readdirSync(stagingDir, { withFileTypes: true });
    if (entries.length === 1) {
      const only = entries[0];
      if (only && only.isDirectory()) {
        return join(stagingDir, only.name);
      }
    }
    return stagingDir;
  });
}
