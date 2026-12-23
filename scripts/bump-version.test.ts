import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bumpWorkspaceVersion,
  isValidPackageVersion,
  readWorkspaceVersions,
  SERVER_CONFIG_VERSION_FILE,
  WORKSPACE_PACKAGE_JSON_FILES,
} from './lib/version-sync.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];

function createVersionFixture(initialVersion = '0.2.0'): string {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-version-bump-'));
  tempDirs.push(root);

  for (const relPath of WORKSPACE_PACKAGE_JSON_FILES) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(
      absPath,
      `${JSON.stringify({ name: relPath, version: initialVersion }, null, 2)}\n`,
      'utf8',
    );
  }

  const configPath = join(root, SERVER_CONFIG_VERSION_FILE);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    `export const APP_VERSION = '${initialVersion}';\n`,
    'utf8',
  );
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace version sync and bump', () => {
  it('validates semver strings without a leading v', () => {
    expect(isValidPackageVersion('0.2.0')).toBe(true);
    expect(isValidPackageVersion('1.12.3-rc.1')).toBe(true);
    expect(isValidPackageVersion('v0.2.0')).toBe(false);
    expect(isValidPackageVersion('0.2')).toBe(false);
    expect(isValidPackageVersion('')).toBe(false);
  });

  it('updates all workspace package.json files and server APP_VERSION atomically', () => {
    const root = createVersionFixture('0.2.0');

    const dry = bumpWorkspaceVersion(root, '0.3.0', { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.updatedFiles).toHaveLength(
      WORKSPACE_PACKAGE_JSON_FILES.length + 1,
    );
    expect(
      readWorkspaceVersions(root).every((e) => e.version === '0.2.0'),
    ).toBe(true);

    const applied = bumpWorkspaceVersion(root, '0.3.0');
    expect(applied.dryRun).toBe(false);
    expect(applied.updatedFiles).toHaveLength(
      WORKSPACE_PACKAGE_JSON_FILES.length + 1,
    );
    expect(
      readWorkspaceVersions(root).every((e) => e.version === '0.3.0'),
    ).toBe(true);
    expect(
      readFileSync(join(root, SERVER_CONFIG_VERSION_FILE), 'utf8'),
    ).toContain("export const APP_VERSION = '0.3.0';");

    const noop = bumpWorkspaceVersion(root, '0.3.0');
    expect(noop.updatedFiles).toEqual([]);
  });

  it('rejects invalid versions without mutating files', () => {
    const root = createVersionFixture('0.2.0');
    expect(() => bumpWorkspaceVersion(root, 'v0.3.0')).toThrow(
      /Invalid semver version/,
    );
    expect(
      readWorkspaceVersions(root).every((e) => e.version === '0.2.0'),
    ).toBe(true);
  });

  it('CLI supports --dry-run on the real repository without modifying files', () => {
    const cliPath = join(repoRoot, 'scripts', 'bump-version.ts');
    const result = spawnSync(
      process.execPath,
      [cliPath, '9.9.9', '--dry-run'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('[dry-run]');
    expect(result.stdout).toContain('9.9.9');
  });
});
