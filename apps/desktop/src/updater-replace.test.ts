import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeZipArchive } from '../../../scripts/lib/zip-archive.ts';
import { rawFs, withNoAsar } from './raw-fs.ts';
import { extractZipArchive, resolveExtractedRoot } from './updater-archive.ts';
import {
  cleanupUpdaterArtifactsAfterStartup,
  materializeReplaceHelper,
  resolveWindowsPowerShellPath,
  spawnReplaceHelper,
  stripQianduEnv,
  waitForReplaceHelperHandshake,
} from './updater-replace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function createPortableFixture(): {
  readonly exeDir: string;
  readonly dataDir: string;
  readonly updaterDir: string;
  readonly dbBytes: Buffer;
  readonly credsBytes: Buffer;
  readonly pdfBytes: Buffer;
} {
  const exeDir = makeTempDir('qiandu-portable-old-');
  const dataDir = join(exeDir, 'data');
  const updaterDir = join(dataDir, 'updater');
  mkdirSync(join(exeDir, 'resources', 'server', 'dist'), { recursive: true });
  mkdirSync(join(dataDir, 'books'), { recursive: true });
  mkdirSync(updaterDir, { recursive: true });

  writeFileSync(join(exeDir, 'Qiandu.exe'), 'OLD_EXE_V010');
  writeFileSync(join(exeDir, 'obsolete.dll'), 'OLD_ONLY_DLL');
  writeFileSync(join(exeDir, 'resources', 'app.asar'), 'OLD_ASAR_V010');
  writeFileSync(
    join(exeDir, 'resources', 'server', 'dist', 'main.js'),
    'OLD_SERVER_V010',
  );

  const dbBytes = Buffer.from([
    0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01, 0xff,
  ]);
  const credsBytes = Buffer.from('{"provider":"agy","token":"secret-v1"}');
  const pdfBytes = Buffer.from('%PDF-1.7\nhello reader book\n%%EOF\n');
  writeFileSync(join(dataDir, 'qiandu.sqlite'), dbBytes);
  writeFileSync(join(dataDir, 'ai-credentials.json'), credsBytes);
  writeFileSync(join(dataDir, 'books', 'demo.pdf'), pdfBytes);
  writeFileSync(
    join(updaterDir, 'state.json'),
    JSON.stringify({ skippedVersion: '0.1.9' }),
  );

  return { exeDir, dataDir, updaterDir, dbBytes, credsBytes, pdfBytes };
}

function runNodeScript(
  scriptPath: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', rejectRun);
    child.once('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

describe('updater archive extraction and in-place replace helper', () => {
  it('extracts a wrapped portable zip safely and rejects path traversal entries', () => {
    const dir = makeTempDir('qiandu-zip-');
    const zipPath = join(dir, 'update.zip');
    const stagingDir = join(dir, 'staging');
    writeFileSync(
      zipPath,
      writeZipArchive([
        {
          path: 'Qiandu-0.2.0-win-x64-portable/Qiandu.exe',
          content: 'NEW_EXE',
        },
        {
          path: 'Qiandu-0.2.0-win-x64-portable/resources/app.asar',
          content: 'NEW_ASAR',
        },
      ]),
    );

    extractZipArchive(zipPath, stagingDir);
    const root = resolveExtractedRoot(stagingDir);
    expect(readFileSync(join(root, 'Qiandu.exe'), 'utf8')).toBe('NEW_EXE');
    expect(readFileSync(join(root, 'resources', 'app.asar'), 'utf8')).toBe(
      'NEW_ASAR',
    );

    const evilZip = join(dir, 'evil.zip');
    writeFileSync(
      evilZip,
      writeZipArchive([{ path: '../escape.txt', content: 'boom' }]),
    );
    expect(() => extractZipArchive(evilZip, join(dir, 'evil-out'))).toThrow(
      /unsafe/i,
    );
  });

  it('replaces all program files via materialized helper under data/updater while preserving data/ byte-for-byte', async () => {
    const fixture = createPortableFixture();
    const downloadsDir = join(fixture.updaterDir, 'downloads');
    const stagingDir = join(fixture.updaterDir, 'staging', '0.2.0');
    mkdirSync(downloadsDir, { recursive: true });
    const zipPath = join(downloadsDir, 'Qiandu-0.2.0-win-x64-portable.zip');
    writeFileSync(
      zipPath,
      writeZipArchive([
        {
          path: 'Qiandu-0.2.0-win-x64-portable/Qiandu.exe',
          content: 'NEW_EXE_V020',
        },
        {
          path: 'Qiandu-0.2.0-win-x64-portable/new-lib.dll',
          content: 'NEW_ONLY_DLL',
        },
        {
          path: 'Qiandu-0.2.0-win-x64-portable/resources/app.asar',
          content: 'NEW_ASAR_V020',
        },
        {
          path: 'Qiandu-0.2.0-win-x64-portable/resources/server/dist/main.js',
          content: 'NEW_SERVER_V020',
        },
        // Deliberately include a data/ entry inside the zip to prove hard protection.
        {
          path: 'Qiandu-0.2.0-win-x64-portable/data/ai-credentials.json',
          content: 'OVERWRITTEN_BY_ZIP',
        },
      ]),
    );
    extractZipArchive(zipPath, stagingDir);
    const stagingRoot = resolveExtractedRoot(stagingDir);

    const helper = materializeReplaceHelper({
      platform: 'linux',
      exeDir: fixture.exeDir,
      dataDir: fixture.dataDir,
      updaterDir: fixture.updaterDir,
      stagingRoot,
      stagingContainerDir: stagingDir,
      exePath: join(fixture.exeDir, 'Qiandu.exe'),
      parentPid: 0,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      skipRelaunch: true,
    });

    expect(helper.scriptPath.startsWith(fixture.updaterDir)).toBe(true);
    expect(existsSync(helper.scriptPath)).toBe(true);

    const env = stripQianduEnv({
      ...process.env,
      QIANDU_API_KEY: 'must-strip',
    });
    expect('QIANDU_API_KEY' in env).toBe(false);

    const run = await runNodeScript(helper.scriptPath, env);
    expect(run.code).toBe(0);

    // New program files in place; obsolete removed.
    expect(readFileSync(join(fixture.exeDir, 'Qiandu.exe'), 'utf8')).toBe(
      'NEW_EXE_V020',
    );
    expect(readFileSync(join(fixture.exeDir, 'new-lib.dll'), 'utf8')).toBe(
      'NEW_ONLY_DLL',
    );
    expect(
      readFileSync(join(fixture.exeDir, 'resources', 'app.asar'), 'utf8'),
    ).toBe('NEW_ASAR_V020');
    expect(
      readFileSync(
        join(fixture.exeDir, 'resources', 'server', 'dist', 'main.js'),
        'utf8',
      ),
    ).toBe('NEW_SERVER_V020');
    expect(existsSync(join(fixture.exeDir, 'obsolete.dll'))).toBe(false);

    // data/ preserved byte-for-byte despite data/ entry inside zip.
    expect(readFileSync(join(fixture.dataDir, 'qiandu.sqlite'))).toEqual(
      fixture.dbBytes,
    );
    expect(readFileSync(join(fixture.dataDir, 'ai-credentials.json'))).toEqual(
      fixture.credsBytes,
    );
    expect(readFileSync(join(fixture.dataDir, 'books', 'demo.pdf'))).toEqual(
      fixture.pdfBytes,
    );
    expect(existsSync(join(fixture.updaterDir, 'pending-cleanup.json'))).toBe(
      true,
    );
    expect(existsSync(helper.handshakePath)).toBe(true);
    const handshake = JSON.parse(
      readFileSync(helper.handshakePath, 'utf8'),
    ) as { pid: number; token: string; toVersion: string };
    expect(handshake.pid).toBeGreaterThan(0);
    expect(handshake.token).toBe(helper.handshakeToken);
    expect(handshake.toVersion).toBe('0.2.0');

    // Simulate clean startup of the new version.
    const startup = cleanupUpdaterArtifactsAfterStartup(
      fixture.updaterDir,
      '0.2.0',
    );
    expect(startup.cleaned).toBe(true);
    expect(startup.rollbackError).toBeUndefined();
    expect(existsSync(helper.handshakePath)).toBe(false);
    expect(existsSync(stagingDir)).toBe(false);
    expect(existsSync(downloadsDir)).toBe(false);
    expect(existsSync(join(fixture.updaterDir, 'pending-cleanup.json'))).toBe(
      false,
    );
    expect(existsSync(helper.scriptPath)).toBe(false);
    // state.json (skippedVersion) and updater.log must survive cleanup.
    expect(
      JSON.parse(readFileSync(join(fixture.updaterDir, 'state.json'), 'utf8')),
    ).toEqual({ skippedVersion: '0.1.9' });
    expect(existsSync(join(fixture.updaterDir, 'updater.log'))).toBe(true);
  });

  it('automatically rolls back old program files and preserves data/ when replace fails mid-way', async () => {
    const fixture = createPortableFixture();
    const stagingDir = join(fixture.updaterDir, 'staging', '0.2.0');
    mkdirSync(join(stagingDir, 'resources'), { recursive: true });
    writeFileSync(join(stagingDir, 'Qiandu.exe'), 'NEW_EXE_V020');
    writeFileSync(join(stagingDir, 'new-lib.dll'), 'NEW_ONLY_DLL');
    writeFileSync(join(stagingDir, 'resources', 'app.asar'), 'NEW_ASAR_V020');

    const helper = materializeReplaceHelper({
      platform: 'linux',
      exeDir: fixture.exeDir,
      dataDir: fixture.dataDir,
      updaterDir: fixture.updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(fixture.exeDir, 'Qiandu.exe'),
      parentPid: 0,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      skipRelaunch: true,
      faultAfterPlacedCount: 1,
    });

    const run = await runNodeScript(
      helper.scriptPath,
      stripQianduEnv(process.env),
    );
    expect(run.code).not.toBe(0);

    // Every original program file restored and partial new file removed.
    expect(readFileSync(join(fixture.exeDir, 'Qiandu.exe'), 'utf8')).toBe(
      'OLD_EXE_V010',
    );
    expect(readFileSync(join(fixture.exeDir, 'obsolete.dll'), 'utf8')).toBe(
      'OLD_ONLY_DLL',
    );
    expect(
      readFileSync(join(fixture.exeDir, 'resources', 'app.asar'), 'utf8'),
    ).toBe('OLD_ASAR_V010');
    expect(existsSync(join(fixture.exeDir, 'new-lib.dll'))).toBe(false);

    // data/ untouched byte-for-byte.
    expect(readFileSync(join(fixture.dataDir, 'qiandu.sqlite'))).toEqual(
      fixture.dbBytes,
    );
    expect(readFileSync(join(fixture.dataDir, 'ai-credentials.json'))).toEqual(
      fixture.credsBytes,
    );
    expect(readFileSync(join(fixture.dataDir, 'books', 'demo.pdf'))).toEqual(
      fixture.pdfBytes,
    );

    // last-error.json emitted and surfaced once on next startup.
    const startup = cleanupUpdaterArtifactsAfterStartup(
      fixture.updaterDir,
      '0.1.0',
    );
    expect(startup.rollbackError).toBeDefined();
    expect(startup.rollbackError?.logPath).toBe(
      join(fixture.updaterDir, 'updater.log'),
    );
    expect(existsSync(join(fixture.updaterDir, 'last-error.json'))).toBe(false);
  });

  it('materializes a UTF-8 BOM PowerShell replace script for win32 with hard data/ guard and rollback', () => {
    const exeDir = makeTempDir('qiandu-win-script-');
    const dataDir = join(exeDir, 'data');
    const updaterDir = join(dataDir, 'updater');
    const stagingDir = join(updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });

    const helper = materializeReplaceHelper({
      platform: 'win32',
      exeDir,
      dataDir,
      updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(exeDir, 'Qiandu.exe'),
      parentPid: 12345,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
    });

    expect(helper.scriptPath.endsWith('apply-update.ps1')).toBe(true);
    expect(helper.scriptPath.startsWith(updaterDir)).toBe(true);
    const bytes = readFileSync(helper.scriptPath);
    // UTF-8 BOM for Windows PowerShell 5.1 Chinese path safety.
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const script = bytes.subarray(3).toString('utf8');
    expect(script).toContain('$_.Name -ine "data"');
    expect(script).toContain('Assert-NotDataPath');
    expect(script).toContain('pending-cleanup.json');
    expect(script).toContain('last-error.json');
    expect(script).toContain('UTF8Encoding]::new($false)');
    expect(script).not.toContain('Set-Content -Path $pendingCleanupPath');
    expect(script).not.toContain('Set-Content -Path $lastErrorPath');
    expect(script).toContain('Start-Process');
    expect(script).toContain('catch');
  });

  it('escapes Unicode smart single quotes in PowerShell single-quoted paths', () => {
    const exeDir = makeTempDir('qiandu-smart-quote-');
    const pathWithSmartQuotes = join(
      exeDir,
      'Reader\u2019s\u2018Book\u201A\u201B',
    );
    const dataDir = join(pathWithSmartQuotes, 'data');
    const updaterDir = join(dataDir, 'updater');
    const stagingDir = join(updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });

    const helper = materializeReplaceHelper({
      platform: 'win32',
      exeDir: pathWithSmartQuotes,
      dataDir,
      updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(pathWithSmartQuotes, 'Qiandu.exe'),
      parentPid: 12345,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
    });

    const script = readFileSync(helper.scriptPath).subarray(3).toString('utf8');
    expect(script).toContain(
      'Reader\u2019\u2019s\u2018\u2018Book\u201A\u201A\u201B\u201B',
    );
  });

  it('parses UTF-8 BOM-prefixed last-error.json and cleans staged artifacts, backups, and failed-new on rollback while keeping state.json and updater.log', () => {
    const fixture = createPortableFixture();
    const downloadsDir = join(fixture.updaterDir, 'downloads');
    const stagingDir = join(fixture.updaterDir, 'staging', '0.2.0');
    const backupDir = join(fixture.updaterDir, 'backup-123');
    const failedNewDir = join(fixture.updaterDir, 'failed-new-123');
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    mkdirSync(failedNewDir, { recursive: true });
    writeFileSync(
      join(fixture.updaterDir, 'staged.json'),
      '{"version":"0.2.0"}',
    );
    writeFileSync(join(fixture.updaterDir, 'apply-update.ps1'), 'script');
    writeFileSync(join(fixture.updaterDir, 'updater.log'), 'rollback log\n');
    const bomErrorJson = JSON.stringify({
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      message: 'File locked by antivirus',
      logPath: join(fixture.updaterDir, 'updater.log'),
      timestamp: '2026-12-23T00:00:00.000Z',
    });
    writeFileSync(
      join(fixture.updaterDir, 'last-error.json'),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(bomErrorJson, 'utf8'),
      ]),
    );

    const startup = cleanupUpdaterArtifactsAfterStartup(
      fixture.updaterDir,
      '0.1.0',
    );
    expect(startup.cleaned).toBe(true);
    expect(startup.rollbackError?.toVersion).toBe('0.2.0');
    expect(startup.rollbackError?.message).toBe('File locked by antivirus');
    expect(existsSync(join(fixture.updaterDir, 'last-error.json'))).toBe(false);
    expect(existsSync(join(fixture.updaterDir, 'staged.json'))).toBe(false);
    expect(existsSync(join(fixture.updaterDir, 'staging'))).toBe(false);
    expect(existsSync(downloadsDir)).toBe(false);
    expect(existsSync(backupDir)).toBe(false);
    expect(existsSync(failedNewDir)).toBe(false);
    expect(existsSync(join(fixture.updaterDir, 'apply-update.ps1'))).toBe(
      false,
    );
    // state.json and updater.log must survive.
    expect(
      JSON.parse(readFileSync(join(fixture.updaterDir, 'state.json'), 'utf8')),
    ).toEqual({ skippedVersion: '0.1.9' });
    expect(existsSync(join(fixture.updaterDir, 'updater.log'))).toBe(true);
  });

  it('preserves backup-* and pending-cleanup.json when currentVersion does not match pending-cleanup toVersion', () => {
    const fixture = createPortableFixture();
    const backupDir = join(fixture.updaterDir, 'backup-456');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'Qiandu.exe'), 'OLD_EXE');
    const bomCleanup = JSON.stringify({
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      backupDir,
      stagingContainerDir: join(fixture.updaterDir, 'staging', '0.2.0'),
      completedAt: '2026-12-23T00:00:00.000Z',
    });
    writeFileSync(
      join(fixture.updaterDir, 'pending-cleanup.json'),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(bomCleanup, 'utf8'),
      ]),
    );

    // Still running old 0.1.0: must NOT delete backup-*.
    const mismatch = cleanupUpdaterArtifactsAfterStartup(
      fixture.updaterDir,
      '0.1.0',
    );
    expect(mismatch.cleaned).toBe(false);
    expect(existsSync(backupDir)).toBe(true);
    expect(existsSync(join(fixture.updaterDir, 'pending-cleanup.json'))).toBe(
      true,
    );

    // Once 0.2.0 actually starts (even with leading v): cleans up backup-*.
    const matched = cleanupUpdaterArtifactsAfterStartup(
      fixture.updaterDir,
      'v0.2.0',
    );
    expect(matched.cleaned).toBe(true);
    expect(existsSync(backupDir)).toBe(false);
    expect(existsSync(join(fixture.updaterDir, 'pending-cleanup.json'))).toBe(
      false,
    );
  });

  it('fails promptly on EPERM instead of spinning 30s in POSIX waitForParentExit script', () => {
    const fixture = createPortableFixture();
    const stagingDir = join(fixture.updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });
    const helper = materializeReplaceHelper({
      platform: 'linux',
      exeDir: fixture.exeDir,
      dataDir: fixture.dataDir,
      updaterDir: fixture.updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(fixture.exeDir, 'Qiandu.exe'),
      parentPid: 99999,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      skipRelaunch: true,
    });
    const script = readFileSync(helper.scriptPath, 'utf8');
    expect(script).toContain("err.code === 'EPERM'");
  });

  it('bypasses Electron ASAR virtual FS via rawFs + process.noAsar when extracting and cleaning up app.asar', () => {
    const proc = process as unknown as { noAsar?: boolean };
    expect(proc.noAsar).toBeUndefined();

    // Verify withNoAsar restores prior state even on exception.
    expect(() =>
      withNoAsar(() => {
        expect(proc.noAsar).toBe(true);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(proc.noAsar).toBeUndefined();

    const dir = makeTempDir('qiandu-asar-extract-');
    const zipPath = join(dir, 'update.zip');
    const stagingDir = join(dir, 'staging', '0.2.3');
    writeFileSync(
      zipPath,
      writeZipArchive([
        { path: 'Qiandu.exe', content: 'NEW_EXE' },
        { path: 'resources/app.asar', content: 'FAKE_ASAR_PAYLOAD' },
      ]),
    );

    const observedWriteNoAsar: boolean[] = [];
    const origWriteFileSync = rawFs.writeFileSync.bind(rawFs);
    const writeSpy = vi
      .spyOn(rawFs, 'writeFileSync')
      .mockImplementation((file, data, options) => {
        if (String(file).endsWith('app.asar')) {
          observedWriteNoAsar.push(proc.noAsar === true);
          if (proc.noAsar !== true) {
            throw new Error(`Invalid package ${String(file)}`);
          }
        }
        return origWriteFileSync(file, data, options);
      });

    try {
      extractZipArchive(zipPath, stagingDir);
    } finally {
      writeSpy.mockRestore();
    }

    expect(observedWriteNoAsar).toEqual([true]);
    expect(proc.noAsar).toBeUndefined();
    expect(
      readFileSync(join(stagingDir, 'resources', 'app.asar'), 'utf8'),
    ).toBe('FAKE_ASAR_PAYLOAD');

    // Also verify startup cleanup deletes staging/ and backup-* with process.noAsar === true.
    const updaterDir = join(dir, 'updater');
    const backupAsarDir = join(updaterDir, 'backup-0.2.0', 'resources');
    mkdirSync(backupAsarDir, { recursive: true });
    writeFileSync(join(backupAsarDir, 'app.asar'), 'OLD_ASAR');
    writeFileSync(
      join(updaterDir, 'pending-cleanup.json'),
      JSON.stringify({ toVersion: '0.2.3' }),
    );

    const observedRmNoAsar: boolean[] = [];
    const origRmSync = rawFs.rmSync.bind(rawFs);
    const rmSpy = vi
      .spyOn(rawFs, 'rmSync')
      .mockImplementation((target, options) => {
        if (String(target).includes('backup-0.2.0')) {
          observedRmNoAsar.push(proc.noAsar === true);
        }
        return origRmSync(target, options);
      });

    try {
      const cleanup = cleanupUpdaterArtifactsAfterStartup(updaterDir, '0.2.3');
      expect(cleanup.cleaned).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }

    expect(observedRmNoAsar).toEqual([true]);
    expect(proc.noAsar).toBeUndefined();
    expect(existsSync(join(updaterDir, 'backup-0.2.0'))).toBe(false);
  });

  it('resolves Windows powershell.exe via absolute SystemRoot path with fallback and spawns in updaterDir without conflicting flags', () => {
    const altRoot = ['D:', 'WinNT'].join('\\');
    const defaultRoot = ['C:', 'Windows'].join('\\');
    const psRelative = [
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ].join('\\');
    expect(resolveWindowsPowerShellPath({ SystemRoot: `${altRoot}\\` })).toBe(
      `${altRoot}\\${psRelative}`,
    );
    expect(resolveWindowsPowerShellPath({ SYSTEMROOT: defaultRoot })).toBe(
      `${defaultRoot}\\${psRelative}`,
    );
    expect(resolveWindowsPowerShellPath({})).toBe(
      `${defaultRoot}\\${psRelative}`,
    );

    const exeDir = makeTempDir('qiandu-win-spawn-');
    const dataDir = join(exeDir, 'data');
    const updaterDir = join(dataDir, 'updater');
    const stagingDir = join(updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });
    const helper = materializeReplaceHelper({
      platform: 'win32',
      exeDir,
      dataDir,
      updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(exeDir, 'Qiandu.exe'),
      parentPid: 12345,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
    });

    const recorded: Array<{
      command: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const fakeChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
    }) as unknown as ChildProcess;
    const receivedErrors: Error[] = [];

    spawnReplaceHelper(
      helper,
      {
        SystemRoot: altRoot,
        PATH: `${defaultRoot}\\system32`,
        QIANDU_API_KEY: 'must-strip',
      },
      {
        spawnProcess: ((
          command: string,
          args: readonly string[],
          options: Record<string, unknown>,
        ) => {
          recorded.push({ command, args, options });
          return fakeChild;
        }) as unknown as typeof spawn,
        onError: (err) => receivedErrors.push(err),
      },
    );

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.command).toBe(`${altRoot}\\${psRelative}`);
    expect(recorded[0]?.options.cwd).toBe(updaterDir);
    expect(recorded[0]?.options.detached).toBe(false);
    expect(recorded[0]?.options.windowsHide).toBe(true);
    expect(
      'QIANDU_API_KEY' in (recorded[0]?.options.env as Record<string, string>),
    ).toBe(false);
    expect(recorded[0]?.args).toContain(helper.scriptPath);

    const boom = new Error('ENOENT powershell');
    fakeChild.emit('error', boom);
    expect(receivedErrors).toEqual([boom]);
  });

  it('hardens the Windows PowerShell script with non-fatal logging, handshake marker before exit-wait, and install-dir process waiting', () => {
    const exeDir = makeTempDir('qiandu-win-harden-');
    const dataDir = join(exeDir, 'data');
    const updaterDir = join(dataDir, 'updater');
    const stagingDir = join(updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });

    const helper = materializeReplaceHelper({
      platform: 'win32',
      exeDir,
      dataDir,
      updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(exeDir, 'Qiandu.exe'),
      parentPid: 12345,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
    });

    const script = readFileSync(helper.scriptPath).subarray(3).toString('utf8');

    // Directory initialization must be non-fatal.
    expect(script).toMatch(
      /try\s*\{[\s\S]*?New-Item -ItemType Directory -Force -Path \$updaterDir[\s\S]*?\}\s*catch\s*\{/,
    );
    // Write-Log must wrap Add-Content in non-fatal try/catch.
    expect(script).toMatch(
      /function Write-Log\(\[string\]\$msg\)\s*\{[\s\S]*?try\s*\{[\s\S]*?Add-Content[\s\S]*?\}\s*catch\s*\{[\s\S]*?\}/,
    );
    // Handshake marker must be written with PID, timestamp, token before calling Wait-ParentExit.
    expect(script).toContain(helper.handshakeToken);
    expect(script).toContain(helper.handshakePath);
    const handshakeWriteIdx = script.indexOf(
      'WriteAllText($handshakePath, $handshake',
    );
    const waitCallIdx = script.indexOf('Wait-ParentExit $parentPid');
    expect(handshakeWriteIdx).toBeGreaterThan(-1);
    expect(waitCallIdx).toBeGreaterThan(handshakeWriteIdx);
    // Process wait must check both parent PID and executable paths under $exeDir, excluding $PID.
    expect(script).toContain('Get-InstallDirProcesses');
    expect(script).toContain('$proc.Id -eq $PID');
    expect(script).toContain('$proc.Path');
    expect(script).toContain('Wait-ParentExit $parentPid $exeDir');
    // Rollback last-error.json write must be wrapped in try/catch so relaunch still executes.
    expect(script).toMatch(
      /try\s*\{[\s\S]*?WriteAllText\(\$lastErrorPath[\s\S]*?\}\s*catch\s*\{/,
    );
    // data/ protection must remain intact.
    expect(script).toContain('Assert-NotDataPath');
    expect(script).toContain('$_.Name -ine "data"');
  });

  it('validates startup handshake marker, fails fast on spawn error or early exit, times out cleanly, honors abort, and cleans stale markers on startup', async () => {
    const exeDir = makeTempDir('qiandu-handshake-');
    const dataDir = join(exeDir, 'data');
    const updaterDir = join(dataDir, 'updater');
    const stagingDir = join(updaterDir, 'staging', '0.2.0');
    mkdirSync(stagingDir, { recursive: true });

    // Pre-existing stale handshake marker must be cleared by materializeReplaceHelper.
    writeFileSync(
      join(updaterDir, 'helper-handshake.json'),
      JSON.stringify({ pid: 999, token: 'stale' }),
    );
    const helper = materializeReplaceHelper({
      platform: 'linux',
      exeDir,
      dataDir,
      updaterDir,
      stagingRoot: stagingDir,
      stagingContainerDir: stagingDir,
      exePath: join(exeDir, 'Qiandu.exe'),
      parentPid: process.pid,
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      skipRelaunch: true,
    });
    expect(existsSync(helper.handshakePath)).toBe(false);

    // 1. Wrong token is ignored until timeout.
    writeFileSync(
      helper.handshakePath,
      JSON.stringify({
        pid: 1234,
        token: 'wrong-token',
        startedAt: new Date().toISOString(),
      }),
    );
    await expect(
      waitForReplaceHelperHandshake(helper, {
        timeoutMs: 80,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/超时/);

    // 2. Async spawn error fails immediately before timeout.
    const errChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
    }) as unknown as ChildProcess;
    const errWait = waitForReplaceHelperHandshake(helper, {
      child: errChild,
      timeoutMs: 5_000,
      pollIntervalMs: 10,
    });
    errChild.emit('error', new Error('spawn EACCES'));
    await expect(errWait).rejects.toThrow(/EACCES/);

    // 3. Early exit without handshake fails immediately before timeout.
    rmSync(helper.handshakePath, { force: true });
    const exitChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
    }) as unknown as ChildProcess;
    const exitWait = waitForReplaceHelperHandshake(helper, {
      child: exitChild,
      timeoutMs: 5_000,
      pollIntervalMs: 10,
    });
    exitChild.emit('close', 1, null);
    await expect(exitWait).rejects.toThrow(/退出/);

    // 4. AbortSignal cancels polling cleanly.
    const ac = new AbortController();
    const abortWait = waitForReplaceHelperHandshake(helper, {
      timeoutMs: 5_000,
      pollIntervalMs: 10,
      signal: ac.signal,
    });
    ac.abort();
    await expect(abortWait).rejects.toThrow(/取消|abort/i);

    // 5. Real handshake marker succeeds with matching token and positive PID.
    const successChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
    }) as unknown as ChildProcess;
    const successWait = waitForReplaceHelperHandshake(helper, {
      child: successChild,
      timeoutMs: 2_000,
      pollIntervalMs: 10,
    });
    writeFileSync(
      helper.handshakePath,
      JSON.stringify({
        pid: 43210,
        token: helper.handshakeToken,
        startedAt: '2026-12-28T00:00:00.000Z',
      }),
    );
    const handshake = await successWait;
    expect(handshake.pid).toBe(43210);
    expect(handshake.token).toBe(helper.handshakeToken);

    // 6. Startup cleanup removes stale helper-handshake.json even without pending-cleanup.json or last-error.json.
    const cleanup = cleanupUpdaterArtifactsAfterStartup(updaterDir, '0.1.0');
    expect(cleanup.rollbackError).toBeUndefined();
    expect(existsSync(helper.handshakePath)).toBe(false);
  });
});
