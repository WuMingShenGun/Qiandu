import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { CapabilityCatalogUpdateError } from './capability-catalog-errors.ts';

const TAR_BLOCK_BYTES = 512;
const DEFAULT_MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const PI_CATALOG_PATH_PREFIX = 'package/dist/providers/data/';

interface ExtractPiCatalogTarballOptions {
  readonly maxCompressedBytes?: number;
  readonly maxDecompressedBytes?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
}

function readCString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return slice.subarray(0, end).toString('utf8').trim();
}

function parseOctalField(
  buffer: Buffer,
  offset: number,
  length: number,
): number {
  const field = buffer.subarray(offset, offset + length);
  if (field.length > 0 && (field[0]! & 0x80) !== 0) {
    let value = 0;
    for (let index = 1; index < field.length; index += 1) {
      value = value * 256 + field[index]!;
    }
    return value;
  }
  const text = readCString(buffer, offset, length).replace(/\0/g, '').trim();
  if (text.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(text)) {
    throw new CapabilityCatalogUpdateError(
      'corrupt_tarball',
      `Tarball header contains an invalid numeric field: "${text.slice(0, 32)}".`,
    );
  }
  return Number.parseInt(text, 8);
}

function verifyHeaderChecksum(header: Buffer): void {
  const stored = parseOctalField(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : header[index]!;
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new CapabilityCatalogUpdateError(
      'corrupt_tarball',
      'Tarball header checksum is invalid.',
    );
  }
}

function assertSafeTarPath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\0') ||
    path.includes('\\')
  ) {
    throw new CapabilityCatalogUpdateError(
      'corrupt_tarball',
      'Tarball contains an unsafe absolute or malformed member path.',
    );
  }
  if (path.split('/').some((segment) => segment === '..')) {
    throw new CapabilityCatalogUpdateError(
      'corrupt_tarball',
      'Tarball contains a path traversal member path.',
    );
  }
}

function isPiProviderDataPath(path: string): boolean {
  if (!path.startsWith(PI_CATALOG_PATH_PREFIX)) {
    return false;
  }
  const relative = path.slice(PI_CATALOG_PATH_PREFIX.length);
  if (relative.includes('/') || !relative.endsWith('.json')) {
    return false;
  }
  return !relative.startsWith('.');
}

function parsePaxPath(content: Buffer): string | null {
  const text = content.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(' ', offset);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length);
    const newline = record.endsWith('\n') ? record.length - 1 : record.length;
    const equals = record.indexOf('=');
    if (equals > 0) {
      const key = record.slice(0, equals);
      const value = record.slice(equals + 1, newline);
      if (key === 'path') {
        return value;
      }
    }
    offset += length;
  }
  return null;
}

interface PendingFile {
  readonly path: string;
  readonly collect: boolean;
  readonly metadataOnly: 'gnu-long-name' | 'pax' | 'global-pax' | null;
  remaining: number;
  paddingRemaining: number;
  readonly chunks: Buffer[];
  size: number;
}

class UstarTarStreamParser {
  private pending = Buffer.alloc(0);
  private current: PendingFile | null = null;
  private ended = false;
  private pendingLongName: string | null = null;
  private pendingPaxPath: string | null = null;
  private readonly files = new Map<string, string>();
  private readonly maxFileBytes: number;

  constructor(options: { readonly maxFileBytes: number }) {
    this.maxFileBytes = options.maxFileBytes;
  }

  feed(chunk: Buffer): void {
    if (this.ended) {
      return;
    }
    this.pending =
      this.pending.length === 0
        ? Buffer.from(chunk)
        : Buffer.concat([this.pending, chunk]);

    while (true) {
      if (this.current === null) {
        if (this.pending.length < TAR_BLOCK_BYTES) {
          return;
        }
        const header = this.pending.subarray(0, TAR_BLOCK_BYTES);
        this.pending = this.pending.subarray(TAR_BLOCK_BYTES);
        this.beginEntry(header);
        continue;
      }

      if (this.current.remaining === 0) {
        if (this.current.paddingRemaining === 0) {
          this.finishEntry();
          continue;
        }
        if (this.pending.length === 0) {
          return;
        }
        const skip = Math.min(
          this.current.paddingRemaining,
          this.pending.length,
        );
        this.pending = this.pending.subarray(skip);
        this.current.paddingRemaining -= skip;
        if (this.current.paddingRemaining === 0) {
          this.finishEntry();
        } else {
          return;
        }
        continue;
      }
      if (this.pending.length === 0) {
        return;
      }
      const take = Math.min(this.current.remaining, this.pending.length);
      const slice = this.pending.subarray(0, take);
      if (this.current.collect && this.current.metadataOnly === null) {
        this.current.chunks.push(Buffer.from(slice));
        this.current.size += take;
      } else if (this.current.metadataOnly !== null) {
        this.current.chunks.push(Buffer.from(slice));
        this.current.size += take;
        if (this.current.size > 1024 * 1024) {
          throw new CapabilityCatalogUpdateError(
            'corrupt_tarball',
            'Tarball metadata header exceeds the allowed size.',
          );
        }
      }
      this.pending = this.pending.subarray(take);
      this.current.remaining -= take;
      if (this.current.remaining > 0) {
        return;
      }
    }
  }

  private beginEntry(header: Buffer): void {
    if (header.every((byte) => byte === 0)) {
      this.ended = true;
      if (this.pending.some((byte) => byte !== 0)) {
        throw new CapabilityCatalogUpdateError(
          'corrupt_tarball',
          'Tarball contains non-zero bytes after the end-of-archive marker.',
        );
      }
      this.pending = Buffer.alloc(0);
      return;
    }

    verifyHeaderChecksum(header);
    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const rawPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    const typeFlag =
      header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const size = parseOctalField(header, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        'Tarball member size is invalid.',
      );
    }

    const paddingRemaining =
      (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
    let path = rawPath;
    if (typeFlag !== 'L' && typeFlag !== 'x' && typeFlag !== 'g') {
      if (this.pendingPaxPath !== null) {
        path = this.pendingPaxPath;
        this.pendingPaxPath = null;
      } else if (this.pendingLongName !== null) {
        path = this.pendingLongName;
        this.pendingLongName = null;
      }
    }

    if (typeFlag === 'L') {
      this.current = {
        path: rawPath,
        collect: false,
        metadataOnly: 'gnu-long-name',
        remaining: size,
        paddingRemaining,
        chunks: [],
        size: 0,
      };
      if (size === 0) this.finishEntry();
      return;
    }
    if (typeFlag === 'x') {
      this.current = {
        path: rawPath,
        collect: false,
        metadataOnly: 'pax',
        remaining: size,
        paddingRemaining,
        chunks: [],
        size: 0,
      };
      if (size === 0) this.finishEntry();
      return;
    }
    if (typeFlag === 'g') {
      this.current = {
        path: rawPath,
        collect: false,
        metadataOnly: 'global-pax',
        remaining: size,
        paddingRemaining,
        chunks: [],
        size: 0,
      };
      if (size === 0) this.finishEntry();
      return;
    }

    assertSafeTarPath(path);

    if (typeFlag === '2' || typeFlag === '1') {
      const linkName = readCString(header, 157, 100);
      assertSafeTarPath(linkName.length > 0 ? linkName : 'invalid-link');
      this.current = {
        path,
        collect: false,
        metadataOnly: null,
        remaining: size,
        paddingRemaining,
        chunks: [],
        size: 0,
      };
      if (size === 0) this.finishEntry();
      return;
    }

    if (
      typeFlag === '5' ||
      typeFlag === '3' ||
      typeFlag === '4' ||
      typeFlag === '6'
    ) {
      this.current = {
        path,
        collect: false,
        metadataOnly: null,
        remaining: size,
        paddingRemaining,
        chunks: [],
        size: 0,
      };
      if (size === 0) this.finishEntry();
      return;
    }
    if (typeFlag !== '0') {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        `Tarball contains an unsupported entry type "${typeFlag}".`,
      );
    }

    const collect = isPiProviderDataPath(path);
    if (collect && size > this.maxFileBytes) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        `Tarball model data file "${path}" exceeds the allowed size.`,
      );
    }
    this.current = {
      path,
      collect,
      metadataOnly: null,
      remaining: size,
      paddingRemaining,
      chunks: [],
      size: 0,
    };
    if (size === 0) {
      this.finishEntry();
    }
  }

  private finishEntry(): void {
    const entry = this.current;
    if (!entry) {
      return;
    }
    if (entry.remaining !== 0) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        'Tarball ended in the middle of a member payload.',
      );
    }
    this.current = null;
    const content = Buffer.concat(entry.chunks);
    if (entry.metadataOnly === 'gnu-long-name') {
      const zero = content.indexOf(0);
      this.pendingLongName = content
        .subarray(0, zero === -1 ? content.length : zero)
        .toString('utf8')
        .trim();
      return;
    }
    if (entry.metadataOnly === 'pax') {
      const path = parsePaxPath(content);
      if (path !== null) {
        this.pendingPaxPath = path;
      }
      return;
    }
    if (entry.metadataOnly === 'global-pax') {
      return;
    }
    if (entry.collect) {
      const relative = entry.path.slice(PI_CATALOG_PATH_PREFIX.length);
      this.files.set(relative, content.toString('utf8'));
    }
  }

  finish(): Map<string, string> {
    if (this.current !== null) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        'Tarball ended in the middle of a member header or payload.',
      );
    }
    if (this.pending.length > 0 && this.pending.some((byte) => byte !== 0)) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        'Tarball ended with truncated member data.',
      );
    }
    if (this.files.size === 0) {
      throw new CapabilityCatalogUpdateError(
        'empty_catalog',
        'Tarball did not contain any package/dist/providers/data/*.json model files.',
      );
    }
    return this.files;
  }
}

/**
 * Streams a gzipped npm tarball in memory and extracts only
 * package/dist/providers/data/*.json files after validating ustar headers.
 * No files are extracted to disk and no package code is executed.
 */
export async function extractPiProviderDataFromTarballGzip(
  source: AsyncIterable<Uint8Array | Buffer>,
  options?: ExtractPiCatalogTarballOptions,
): Promise<Map<string, string>> {
  const maxCompressedBytes =
    options?.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
  const maxDecompressedBytes =
    options?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const parser = new UstarTarStreamParser({ maxFileBytes });

  let compressedBytes = 0;
  let decompressedBytes = 0;
  const compressedGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length;
      if (compressedBytes > maxCompressedBytes) {
        callback(
          new CapabilityCatalogUpdateError(
            'corrupt_tarball',
            'Tarball exceeds the maximum allowed compressed size.',
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  const decompressedGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxDecompressedBytes) {
        callback(
          new CapabilityCatalogUpdateError(
            'corrupt_tarball',
            'Tarball exceeds the maximum allowed decompressed size.',
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        parser.feed(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });

  try {
    await pipeline(
      Readable.from(source),
      compressedGuard,
      createGunzip(),
      decompressedGuard,
      sink,
    );
  } catch (error) {
    if (options?.signal?.aborted) {
      throw error;
    }
    if (error instanceof CapabilityCatalogUpdateError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new CapabilityCatalogUpdateError(
      'corrupt_tarball',
      `Tarball could not be decompressed or parsed: ${detail}`,
      { cause: error },
    );
  }
  return parser.finish();
}
