import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { writeZipArchive } from '../../../../scripts/lib/zip-archive.ts';
import {
  EpubArchiveError,
  MAX_EPUB_ENTRY_DECOMPRESSED_BYTES,
  MAX_EPUB_TOTAL_DECOMPRESSED_BYTES,
  MAX_EPUB_ZIP_ENTRIES,
  assertValidEpubArchive,
  isSafeZipEntryPath,
  openSafeZipBuffer,
} from './safe-zip-reader.ts';

function makeValidMinimalEpubZip(
  extraEntries: ReadonlyArray<{
    readonly path: string;
    readonly content?: string | Uint8Array;
    readonly symlinkTarget?: string;
  }> = [],
): Buffer {
  return writeZipArchive([
    { path: 'mimetype', content: 'application/epub+zip' },
    {
      path: 'META-INF/container.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    ...extraEntries,
  ]);
}

function buildMultiEntrySamePayloadZip(
  entryCount: number,
  rawPayload: Buffer,
  namePrefix = 'OEBPS/part',
): Buffer {
  const compressed = deflateRawSync(rawPayload);
  // Precompute CRC32 for the single payload once.
  let crc = 0xffffffff;
  for (let i = 0; i < rawPayload.length; i += 1) {
    crc ^= rawPayload[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (let idx = 0; idx < entryCount; idx += 1) {
    const name = Buffer.from(`${namePrefix}-${idx}.txt`, 'utf8');
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawPayload.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, name, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawPayload.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, name);

    localOffset += localHeader.length + name.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('safe-zip-reader', () => {
  it('validates magic header and META-INF/container.xml and reads entries', () => {
    const zip = makeValidMinimalEpubZip([
      { path: 'OEBPS/ch1.xhtml', content: '<html/>' },
    ]);
    const reader = openSafeZipBuffer(zip);
    assertValidEpubArchive(reader);

    expect(reader.hasEntry('META-INF/container.xml')).toBe(true);
    expect(reader.readEntry('OEBPS/ch1.xhtml').toString('utf8')).toBe(
      '<html/>',
    );
  });

  it('rejects non-ZIP buffers and archives missing META-INF/container.xml', () => {
    expect(() => openSafeZipBuffer(Buffer.from('not a zip'))).toThrow(
      EpubArchiveError,
    );
    expect(() =>
      openSafeZipBuffer(Buffer.from('PK\x03\x04fake-epub-zip')),
    ).toThrow(EpubArchiveError);

    const zipWithoutContainer = writeZipArchive([
      { path: 'OEBPS/ch1.xhtml', content: '<html/>' },
    ]);
    const reader = openSafeZipBuffer(zipWithoutContainer);
    expect(() => assertValidEpubArchive(reader)).toThrow(/container\.xml/i);
  });

  it('blocks Zip Slip paths, absolute paths, NUL bytes, and symlink entries', () => {
    expect(isSafeZipEntryPath('../../secrets/master.key')).toBe(false);
    expect(isSafeZipEntryPath('/etc/passwd')).toBe(false);
    expect(isSafeZipEntryPath(['X:', 'dir', 'file.xhtml'].join('\\'))).toBe(
      false,
    );
    expect(isSafeZipEntryPath('OEBPS/a\0b.xhtml')).toBe(false);
    expect(isSafeZipEntryPath('OEBPS/sub/../../evil.xhtml')).toBe(false);
    expect(isSafeZipEntryPath('OEBPS/chapter1.xhtml')).toBe(true);

    const zipSlip = makeValidMinimalEpubZip([
      { path: '../../secrets/master.key', content: 'top-secret' },
    ]);
    expect(() => openSafeZipBuffer(zipSlip)).toThrow(/Zip Slip|unsafe/i);

    const symlinkZip = makeValidMinimalEpubZip([
      { path: 'OEBPS/link.xhtml', symlinkTarget: '/etc/passwd' },
    ]);
    expect(() => openSafeZipBuffer(symlinkZip)).toThrow(
      /symbolic link|symlink/i,
    );
  });

  it('enforces the 10,000 entry count hard limit', () => {
    const entries = Array.from(
      { length: MAX_EPUB_ZIP_ENTRIES + 1 },
      (_, i) => ({
        path: `OEBPS/e${i}.txt`,
        content: '',
      }),
    );
    const zip = writeZipArchive(entries);
    expect(() => openSafeZipBuffer(zip)).toThrow(/maximum entry limit/i);
  });

  it('aborts on zip bombs exceeding per-entry (64MB) or cumulative (512MB) decompressed limits', () => {
    // 1. Per-entry cap (> 64MB) with honest header
    const bigChunk = Buffer.alloc(MAX_EPUB_ENTRY_DECOMPRESSED_BYTES + 1024);
    const singleEntryBomb = buildMultiEntrySamePayloadZip(1, bigChunk);
    const singleReader = openSafeZipBuffer(singleEntryBomb);
    expect(() => singleReader.readEntry('OEBPS/part-0.txt')).toThrow(
      /maximum.*size|decompressed/i,
    );

    // 2. Cumulative cap (> 512MB) across multiple entries
    const chunk16Mb = Buffer.alloc(16 * 1024 * 1024);
    const countOver512Mb =
      Math.floor(MAX_EPUB_TOTAL_DECOMPRESSED_BYTES / chunk16Mb.length) + 1;
    const totalBomb = buildMultiEntrySamePayloadZip(countOver512Mb, chunk16Mb);
    const totalReader = openSafeZipBuffer(totalBomb);
    expect(() => {
      for (const entry of totalReader.entries) {
        if (!entry.isDirectory) {
          totalReader.readEntry(entry.path);
        }
      }
    }).toThrow(/maximum.*decompressed/i);

    // 3. Lying header claiming uncompressedSize = 10 while stream actually exceeds cap
    const real = Buffer.alloc(64 * 1024);
    const lyingZip = buildMultiEntrySamePayloadZip(1, real);
    // Overwrite local & central header uncompressedSize to 10 bytes
    const localIdx = lyingZip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    lyingZip.writeUInt32LE(10, localIdx + 22);
    const centralIdx = lyingZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lyingZip.writeUInt32LE(10, centralIdx + 24);
    const lyingReader = openSafeZipBuffer(lyingZip, {
      maxEntryDecompressedBytes: 1024,
      maxTotalDecompressedBytes: 2048,
    });
    expect(() => lyingReader.readEntry('OEBPS/part-0.txt')).toThrow(
      /maximum.*decompressed|size/i,
    );
  });

  it('rejects duplicate normalized ZIP entry paths and does not double-count repeated reads', () => {
    const duplicateZip = makeValidMinimalEpubZip([
      { path: 'OEBPS/chapter.xhtml', content: '<p>first</p>' },
      { path: 'OEBPS\\chapter.xhtml', content: '<p>second</p>' },
    ]);
    expect(() => openSafeZipBuffer(duplicateZip)).toThrow(EpubArchiveError);
    expect(() => openSafeZipBuffer(duplicateZip)).toThrow(/duplicate/i);

    const singleZip = makeValidMinimalEpubZip([
      { path: 'OEBPS/chapter.xhtml', content: 'A'.repeat(100) },
    ]);
    const reader = openSafeZipBuffer(singleZip, {
      maxTotalDecompressedBytes: 120,
      maxEntryDecompressedBytes: 120,
    });
    const first = reader.readEntry('OEBPS/chapter.xhtml');
    const second = reader.readEntry('OEBPS/chapter.xhtml');
    expect(first.length).toBe(100);
    expect(second.length).toBe(100);
    expect(reader.totalDecompressedBytes).toBe(100);
  });
});
