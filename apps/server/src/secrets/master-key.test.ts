import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeDataDir } from '../storage/data-dir.ts';
import { loadOrCreateMasterKey, parseMasterKey } from './master-key.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-master-key-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('master key lifecycle', () => {
  it('auto-generates a 32-byte 0600 master.key on first boot and reuses it across restarts', () => {
    const dataDir = initializeDataDir(makeTempDir());

    const first = loadOrCreateMasterKey({ dataDir });
    expect(first.source).toBe('file');
    expect(first.key.byteLength).toBe(32);
    expect(first.keyRelativePath).toBe('secrets/master.key');

    const keyAbsPath = dataDir.resolveRelative('secrets', 'master.key').absolutePath;
    expect(existsSync(keyAbsPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(keyAbsPath).mode & 0o777).toBe(0o600);
    }

    const second = loadOrCreateMasterKey({ dataDir });
    expect(second.source).toBe('file');
    expect(second.key.equals(first.key)).toBe(true);

    // No temp files left behind in secrets/.
    expect(readdirSync(dataDir.zonePath('secrets'))).toEqual(['master.key']);

    // Loosened permissions on existing master.key are tightened back to 0600 on read.
    if (process.platform !== 'win32') {
      chmodSync(keyAbsPath, 0o644);
      const third = loadOrCreateMasterKey({ dataDir });
      expect(third.key.equals(first.key)).toBe(true);
      expect(statSync(keyAbsPath).mode & 0o777).toBe(0o600);
    }
  });

  it('uses QIANDU_MASTER_KEY override (64-char hex or base64) without writing master.key to disk', () => {
    const rawKey = randomBytes(32);
    const hexDir = initializeDataDir(makeTempDir());
    const fromHex = loadOrCreateMasterKey({
      dataDir: hexDir,
      envMasterKey: rawKey.toString('hex'),
    });
    expect(fromHex.source).toBe('env');
    expect(fromHex.key.equals(rawKey)).toBe(true);
    expect(
      existsSync(hexDir.resolveRelative('secrets', 'master.key').absolutePath),
    ).toBe(false);

    const b64Dir = initializeDataDir(makeTempDir());
    const fromBase64 = loadOrCreateMasterKey({
      dataDir: b64Dir,
      envMasterKey: rawKey.toString('base64'),
    });
    expect(fromBase64.source).toBe('env');
    expect(fromBase64.key.equals(rawKey)).toBe(true);
    expect(
      existsSync(b64Dir.resolveRelative('secrets', 'master.key').absolutePath),
    ).toBe(false);
  });

  it('rejects malformed or wrong-length keys without echoing secret input', () => {
    const badShortHex = 'deadbeef12345678secretvalue';
    let caught: unknown;
    try {
      parseMasterKey(badShortHex);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/32 bytes/i);
    expect((caught as Error).message).not.toContain(badShortHex);

    const badGarbage = 'not-a-valid-key-$$$-value-of-sufficient-length-to-fool-loose-base64';
    expect(() => parseMasterKey(badGarbage)).toThrow(/32 bytes/i);
    try {
      parseMasterKey(badGarbage);
    } catch (error) {
      expect((error as Error).message).not.toContain(badGarbage);
    }

    const dataDir = initializeDataDir(makeTempDir());
    const keyPath = dataDir.resolveRelative('secrets', 'master.key').absolutePath;
    writeFileSync(keyPath, 'corrupted-key-material', { mode: 0o600 });
    expect(() => loadOrCreateMasterKey({ dataDir })).toThrow(/master\.key/i);
  });
});
