import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readDesktopSettings,
  updateDesktopSettings,
} from './desktop-settings.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-desktop-settings-'));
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

describe('desktop-settings', () => {
  it('defaults both keepRunningInTray and lanAccessEnabled to false', () => {
    const dataDir = makeTempDir();
    expect(readDesktopSettings(dataDir)).toEqual({
      keepRunningInTray: false,
      lanAccessEnabled: false,
    });
  });

  it('merges partial updates without overwriting sibling desktop preferences', () => {
    const dataDir = makeTempDir();
    updateDesktopSettings(dataDir, { lanAccessEnabled: true });
    expect(readDesktopSettings(dataDir)).toEqual({
      keepRunningInTray: false,
      lanAccessEnabled: true,
    });

    updateDesktopSettings(dataDir, { keepRunningInTray: true });
    expect(readDesktopSettings(dataDir)).toEqual({
      keepRunningInTray: true,
      lanAccessEnabled: true,
    });

    updateDesktopSettings(dataDir, { lanAccessEnabled: false });
    expect(readDesktopSettings(dataDir)).toEqual({
      keepRunningInTray: true,
      lanAccessEnabled: false,
    });

    const persisted = JSON.parse(
      readFileSync(join(dataDir, 'desktop-settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(persisted).toEqual({
      keepRunningInTray: true,
      lanAccessEnabled: false,
    });
  });

  it('preserves defaults when existing JSON is corrupt', () => {
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, 'desktop-settings.json'), '{not-json', 'utf8');
    expect(readDesktopSettings(dataDir)).toEqual({
      keepRunningInTray: false,
      lanAccessEnabled: false,
    });
  });
});
