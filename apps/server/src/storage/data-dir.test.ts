import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DATA_ZONES } from '@qiandu/shared';
import { initializeDataDir } from './data-dir.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-data-dir-'));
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

describe('five-zone data directory layout', () => {
  it('initializes all five relative zones under a single configurable root', () => {
    const root = join(makeTempDir(), 'volume');
    const layout = initializeDataDir(root);

    for (const zone of DATA_ZONES) {
      const zoneAbs = layout.zonePath(zone);
      expect(statSync(zoneAbs).isDirectory()).toBe(true);
      expect(layout.zones).toContain(zone);
    }

    if (process.platform !== 'win32') {
      const secretsMode = statSync(layout.zonePath('secrets')).mode & 0o777;
      expect(secretsMode).toBe(0o700);
    }
  });

  it('resolves relative paths inside a zone and blocks traversal escapes', () => {
    const root = makeTempDir();
    const layout = initializeDataDir(root);

    const dbFile = layout.resolveRelative('db', 'qiandu.sqlite');
    expect(dbFile.relativePath).toBe('db/qiandu.sqlite');
    expect(dbFile.absolutePath).toBe(
      join(layout.rootDir, 'db', 'qiandu.sqlite'),
    );

    const snapshotFile = layout.resolveRelative(
      'db',
      'snapshots',
      'v1-backup.sqlite',
    );
    expect(snapshotFile.relativePath).toBe('db/snapshots/v1-backup.sqlite');

    const leadingDots = layout.resolveRelative('books', '..draft.pdf');
    expect(leadingDots.relativePath).toBe('books/..draft.pdf');

    expect(() =>
      layout.resolveRelative('books', '..', 'secrets', 'master.key'),
    ).toThrow();
    expect(() => layout.resolveRelative('books', '/etc/passwd')).toThrow();
  });
});
