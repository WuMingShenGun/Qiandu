import { readFileSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;

export interface ZipEntry {
  readonly path: string;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ZipArchive {
  readonly entries: readonly ZipEntry[];
  readEntry(entry: ZipEntry): Buffer;
}

export interface ZipWriteEntry {
  readonly path: string;
  readonly content?: string | Uint8Array;
  readonly symlinkTarget?: string;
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

export function openZipArchive(archivePath: string): ZipArchive {
  const buffer = readFileSync(archivePath);
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new Error(
      `Not a ZIP archive (missing end-of-central-directory record): ${archivePath}`,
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
    throw new Error(`Unsupported multi-disk ZIP archive: ${archivePath}`);
  }
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new Error(`ZIP64 archives are not supported: ${archivePath}`);
  }
  if (centralDirectoryOffset + centralDirectorySize > buffer.length) {
    throw new Error(`Truncated ZIP central directory: ${archivePath}`);
  }

  const entries: ZipEntry[] = [];
  const directoryEnd = centralDirectoryOffset + centralDirectorySize;
  let offset = centralDirectoryOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (
      offset + 46 > directoryEnd ||
      buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      throw new Error(
        `Invalid ZIP central directory entry #${String(index)} in ${archivePath}`,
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
      throw new Error(
        `Encrypted ZIP entries are not supported: ${archivePath}`,
      );
    }
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    const entryEnd = nameEnd + extraLength + commentLength;
    if (nameEnd > directoryEnd || entryEnd > directoryEnd) {
      throw new Error(
        `Truncated ZIP central directory entry #${String(index)} in ${archivePath}`,
      );
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      hasZip64ExtraField(buffer.subarray(nameEnd, nameEnd + extraLength))
    ) {
      throw new Error(`ZIP64 entries are not supported: ${archivePath}`);
    }
    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');
    const path = rawName.replace(/\\/g, '/');
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    entries.push({
      path,
      isDirectory: path.endsWith('/'),
      isSymlink: (unixMode & 0o170000) === 0o120000,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset = entryEnd;
  }

  return {
    entries,
    readEntry(entry: ZipEntry): Buffer {
      const localOffset = entry.localHeaderOffset;
      if (
        localOffset + 30 > buffer.length ||
        buffer.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE
      ) {
        throw new Error(
          `Invalid ZIP local file header for "${entry.path}" in ${archivePath}`,
        );
      }
      const nameLength = buffer.readUInt16LE(localOffset + 26);
      const extraLength = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + nameLength + extraLength;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > buffer.length) {
        throw new Error(
          `Truncated ZIP entry data for "${entry.path}" in ${archivePath}`,
        );
      }
      const compressed = buffer.subarray(dataStart, dataEnd);
      let content: Buffer;
      if (entry.method === 0) {
        content = Buffer.from(compressed);
      } else if (entry.method === 8) {
        content = inflateRawSync(compressed);
      } else {
        throw new Error(
          `Unsupported ZIP compression method ${String(entry.method)} for "${entry.path}" in ${archivePath}`,
        );
      }
      if (content.length !== entry.uncompressedSize) {
        throw new Error(
          `ZIP entry size mismatch for "${entry.path}" in ${archivePath}`,
        );
      }
      return content;
    },
  };
}

let crcTable: Uint32Array | null = null;

function crc32(data: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[index] = value >>> 0;
    }
  }
  const table = crcTable;
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index] ?? 0;
    crc = (table[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function writeZipArchive(entries: readonly ZipWriteEntry[]): Buffer {
  if (entries.length > 0xffff) {
    throw new Error('Too many ZIP entries for a non-ZIP64 archive.');
  }
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const isDirectory = entry.path.endsWith('/');
    const isSymlink = entry.symlinkTarget !== undefined;
    let uncompressed: Buffer;
    let externalAttributes: number;
    if (isSymlink) {
      uncompressed = Buffer.from(entry.symlinkTarget ?? '', 'utf8');
      externalAttributes = (0o120777 << 16) >>> 0;
    } else if (isDirectory) {
      uncompressed = Buffer.alloc(0);
      externalAttributes = (0o040755 << 16) >>> 0;
    } else {
      uncompressed =
        typeof entry.content === 'string'
          ? Buffer.from(entry.content, 'utf8')
          : Buffer.from(entry.content ?? new Uint8Array());
      externalAttributes = (0o100644 << 16) >>> 0;
    }
    const shouldCompress = !isDirectory && uncompressed.length > 0;
    const method = shouldCompress ? 8 : 0;
    const payload = shouldCompress
      ? deflateRawSync(uncompressed)
      : uncompressed;
    const crc = crc32(uncompressed);
    const flags = 0x0800;
    const compressedSize = payload.length;
    const uncompressedSize = uncompressed.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, name, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, name);

    localOffset += localHeader.length + name.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}
