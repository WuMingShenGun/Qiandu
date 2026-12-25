import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { rawFs, withNoAsar } from './raw-fs.ts';

interface RollbackErrorRecord {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly message: string;
  readonly logPath: string;
  readonly timestamp: string;
}

interface StartupUpdaterCleanupResult {
  readonly cleaned: boolean;
  readonly rollbackError?: RollbackErrorRecord;
}

interface MaterializeHelperInput {
  readonly platform: NodeJS.Platform;
  readonly exeDir: string;
  readonly dataDir: string;
  readonly updaterDir: string;
  readonly stagingRoot: string;
  readonly stagingContainerDir: string;
  readonly exePath: string;
  readonly parentPid: number;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly skipRelaunch?: boolean;
  readonly faultAfterPlacedCount?: number;
}

export interface MaterializedReplaceHelper {
  readonly platform: NodeJS.Platform;
  readonly scriptPath: string;
  readonly logPath: string;
  readonly backupDir: string;
}

export function stripQianduEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (key.toUpperCase().startsWith('QIANDU_')) {
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&');
}

function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

function shouldRemoveUpdaterArtifact(entry: string): boolean {
  return (
    entry === 'pending-cleanup.json' ||
    entry === 'staged.json' ||
    entry === 'downloads' ||
    entry === 'staging' ||
    entry === 'apply-update.ps1' ||
    entry === 'apply-update.mjs' ||
    entry.startsWith('backup-') ||
    entry.startsWith('failed-new-')
  );
}

function assertHelperInsideUpdaterDir(
  scriptPath: string,
  updaterDir: string,
): void {
  const resolvedScript = resolve(scriptPath);
  const resolvedUpdater = resolve(updaterDir);
  if (!resolvedScript.startsWith(resolvedUpdater + sep)) {
    throw new Error(
      `Updater helper must reside inside ${resolvedUpdater}: ${resolvedScript}`,
    );
  }
}

function buildWindowsPowerShellScript(config: {
  readonly exeDir: string;
  readonly dataDir: string;
  readonly updaterDir: string;
  readonly stagingRoot: string;
  readonly stagingContainerDir: string;
  readonly backupDir: string;
  readonly failedNewDir: string;
  readonly exePath: string;
  readonly logPath: string;
  readonly pendingCleanupPath: string;
  readonly lastErrorPath: string;
  readonly parentPid: number;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly skipRelaunch: boolean;
}): string {
  const ps = escapePowerShellSingleQuoted;
  return `$ErrorActionPreference = "Stop"
$exeDir = '${ps(config.exeDir)}'
$dataDir = '${ps(config.dataDir)}'
$updaterDir = '${ps(config.updaterDir)}'
$stagingRoot = '${ps(config.stagingRoot)}'
$stagingContainerDir = '${ps(config.stagingContainerDir)}'
$backupDir = '${ps(config.backupDir)}'
$failedNewDir = '${ps(config.failedNewDir)}'
$exePath = '${ps(config.exePath)}'
$logPath = '${ps(config.logPath)}'
$pendingCleanupPath = '${ps(config.pendingCleanupPath)}'
$lastErrorPath = '${ps(config.lastErrorPath)}'
$parentPid = ${String(config.parentPid)}
$fromVersion = '${ps(config.fromVersion)}'
$toVersion = '${ps(config.toVersion)}'
$skipRelaunch = $${config.skipRelaunch ? 'true' : 'false'}

New-Item -ItemType Directory -Force -Path $updaterDir | Out-Null

function Write-Log([string]$msg) {
  $line = "$([DateTime]::UtcNow.ToString('o')) $msg"
  Add-Content -Path $logPath -Value $line -Encoding UTF8
}

function Assert-NotDataPath([string]$candidate) {
  $resolvedCandidate = [System.IO.Path]::GetFullPath($candidate).TrimEnd('\\')
  $resolvedData = [System.IO.Path]::GetFullPath($dataDir).TrimEnd('\\')
  if ($resolvedCandidate -ieq $resolvedData -or $resolvedCandidate.StartsWith($resolvedData + '\\', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to touch protected data directory: $candidate"
  }
}

function Move-WithRetry([string]$src, [string]$dst) {
  $attempts = 0
  while ($true) {
    try {
      Move-Item -LiteralPath $src -Destination $dst -Force
      return
    } catch {
      $attempts++
      if ($attempts -ge 20) {
        throw
      }
      Start-Sleep -Milliseconds 300
    }
  }
}

function Wait-ParentExit([int]$targetPid) {
  if ($targetPid -le 0) { return }
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return }
    Start-Sleep -Milliseconds 200
  }
  throw "Timed out waiting for parent process PID $targetPid to exit."
}

$movedOld = New-Object System.Collections.Generic.List[string]
$placedNew = New-Object System.Collections.Generic.List[string]

try {
  Write-Log "INFO starting in-place update $fromVersion -> $toVersion (parentPid=$parentPid)"
  Wait-ParentExit $parentPid
  Start-Sleep -Milliseconds 300

  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

  $oldEntries = Get-ChildItem -LiteralPath $exeDir -Force | Where-Object { $_.Name -ine "data" }
  foreach ($entry in $oldEntries) {
    Assert-NotDataPath $entry.FullName
    $targetBackup = Join-Path $backupDir $entry.Name
    Move-WithRetry $entry.FullName $targetBackup
    $movedOld.Add($entry.Name)
  }

  $newEntries = Get-ChildItem -LiteralPath $stagingRoot -Force | Where-Object { $_.Name -ine "data" }
  if ($newEntries.Count -eq 0) {
    throw "Staged update directory is empty: $stagingRoot"
  }
  foreach ($entry in $newEntries) {
    $destPath = Join-Path $exeDir $entry.Name
    Assert-NotDataPath $destPath
    Move-WithRetry $entry.FullName $destPath
    $placedNew.Add($entry.Name)
  }

  $cleanup = @{
    fromVersion = $fromVersion
    toVersion = $toVersion
    backupDir = $backupDir
    stagingContainerDir = $stagingContainerDir
    completedAt = [DateTime]::UtcNow.ToString('o')
  } | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($pendingCleanupPath, $cleanup, [System.Text.UTF8Encoding]::new($false))
  Write-Log "INFO update files replaced successfully; relaunching $exePath"

  if (-not $skipRelaunch -and (Test-Path -LiteralPath $exePath)) {
    Start-Process -FilePath $exePath -WorkingDirectory $exeDir
  }
  exit 0
} catch {
  $errMsg = $_.Exception.Message
  Write-Log "ERROR update failed: $errMsg; starting rollback"
  try {
    New-Item -ItemType Directory -Force -Path $failedNewDir | Out-Null
    foreach ($name in $placedNew) {
      $placedPath = Join-Path $exeDir $name
      if (Test-Path -LiteralPath $placedPath) {
        Assert-NotDataPath $placedPath
        Move-WithRetry $placedPath (Join-Path $failedNewDir $name)
      }
    }
    foreach ($name in $movedOld) {
      $bakPath = Join-Path $backupDir $name
      $restorePath = Join-Path $exeDir $name
      if (Test-Path -LiteralPath $bakPath) {
        Assert-NotDataPath $restorePath
        Move-WithRetry $bakPath $restorePath
      }
    }
    Write-Log "INFO rollback completed"
  } catch {
    Write-Log "ERROR rollback encountered secondary error: $($_.Exception.Message)"
  }
  $errRecord = @{
    fromVersion = $fromVersion
    toVersion = $toVersion
    message = $errMsg
    logPath = $logPath
    timestamp = [DateTime]::UtcNow.ToString('o')
  } | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($lastErrorPath, $errRecord, [System.Text.UTF8Encoding]::new($false))

  if (-not $skipRelaunch -and (Test-Path -LiteralPath $exePath)) {
    Start-Process -FilePath $exePath -WorkingDirectory $exeDir
  }
  exit 1
}
`;
}

function buildPosixNodeScript(config: {
  readonly exeDir: string;
  readonly dataDir: string;
  readonly updaterDir: string;
  readonly stagingRoot: string;
  readonly stagingContainerDir: string;
  readonly backupDir: string;
  readonly failedNewDir: string;
  readonly exePath: string;
  readonly logPath: string;
  readonly pendingCleanupPath: string;
  readonly lastErrorPath: string;
  readonly parentPid: number;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly skipRelaunch: boolean;
  readonly faultAfterPlacedCount?: number;
}): string {
  const serialized = JSON.stringify(config, null, 2);
  return `import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';

const cfg = ${serialized};

mkdirSync(cfg.updaterDir, { recursive: true });

function writeLog(message) {
  try {
    appendFileSync(cfg.logPath, new Date().toISOString() + ' ' + message + '\\n', 'utf8');
  } catch {}
}

function isProtectedDataName(name) {
  return name === 'data';
}

function assertNotDataPath(candidate) {
  const resolvedCandidate = resolve(candidate);
  const resolvedData = resolve(cfg.dataDir);
  if (resolvedCandidate === resolvedData || resolvedCandidate.startsWith(resolvedData + sep)) {
    throw new Error('Refusing to touch protected data directory: ' + candidate);
  }
}

async function waitForParentExit(pid) {
  if (!pid || pid <= 0) return;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') return;
      if (err && err.code === 'EPERM') {
        throw new Error('Cannot inspect parent process PID ' + String(pid) + ': EPERM');
      }
      throw err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for parent process PID ' + String(pid));
}

function stripQianduEnv(source) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && !k.toUpperCase().startsWith('QIANDU_')) {
      out[k] = v;
    }
  }
  return out;
}

function relaunch() {
  if (cfg.skipRelaunch || !existsSync(cfg.exePath)) return;
  const child = spawn(cfg.exePath, [], {
    cwd: cfg.exeDir,
    env: stripQianduEnv(process.env),
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

const movedOld = [];
const placedNew = [];

try {
  writeLog('INFO starting in-place update ' + cfg.fromVersion + ' -> ' + cfg.toVersion);
  await waitForParentExit(cfg.parentPid);
  mkdirSync(cfg.backupDir, { recursive: true });

  const oldEntries = readdirSync(cfg.exeDir).filter((name) => !isProtectedDataName(name));
  for (const name of oldEntries) {
    const src = join(cfg.exeDir, name);
    assertNotDataPath(src);
    renameSync(src, join(cfg.backupDir, name));
    movedOld.push(name);
  }

  const newEntries = readdirSync(cfg.stagingRoot).filter((name) => !isProtectedDataName(name));
  if (newEntries.length === 0) {
    throw new Error('Staged update directory is empty: ' + cfg.stagingRoot);
  }
  for (let i = 0; i < newEntries.length; i += 1) {
    if (cfg.faultAfterPlacedCount !== undefined && placedNew.length >= cfg.faultAfterPlacedCount) {
      throw new Error('Injected fault after placing ' + String(placedNew.length) + ' entries');
    }
    const name = newEntries[i];
    const src = join(cfg.stagingRoot, name);
    const dst = join(cfg.exeDir, name);
    assertNotDataPath(dst);
    renameSync(src, dst);
    placedNew.push(name);
  }

  writeFileSync(
    cfg.pendingCleanupPath,
    JSON.stringify({
      fromVersion: cfg.fromVersion,
      toVersion: cfg.toVersion,
      backupDir: cfg.backupDir,
      stagingContainerDir: cfg.stagingContainerDir,
      completedAt: new Date().toISOString(),
    }, null, 2) + '\\n',
    'utf8',
  );
  writeLog('INFO update files replaced successfully');
  relaunch();
  process.exit(0);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeLog('ERROR update failed: ' + message + '; starting rollback');
  try {
    mkdirSync(cfg.failedNewDir, { recursive: true });
    for (const name of placedNew) {
      const dst = join(cfg.exeDir, name);
      if (existsSync(dst)) {
        assertNotDataPath(dst);
        renameSync(dst, join(cfg.failedNewDir, name));
      }
    }
    for (const name of movedOld) {
      const bak = join(cfg.backupDir, name);
      const dst = join(cfg.exeDir, name);
      if (existsSync(bak)) {
        assertNotDataPath(dst);
        renameSync(bak, dst);
      }
    }
    writeLog('INFO rollback completed');
  } catch (rollbackError) {
    const rm = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
    writeLog('ERROR rollback secondary error: ' + rm);
  }
  writeFileSync(
    cfg.lastErrorPath,
    JSON.stringify({
      fromVersion: cfg.fromVersion,
      toVersion: cfg.toVersion,
      message,
      logPath: cfg.logPath,
      timestamp: new Date().toISOString(),
    }, null, 2) + '\\n',
    'utf8',
  );
  relaunch();
  process.exit(1);
}
`;
}

export function materializeReplaceHelper(
  input: MaterializeHelperInput,
): MaterializedReplaceHelper {
  mkdirSync(input.updaterDir, { recursive: true });
  const stamp = `${String(Date.now())}-${String(process.pid)}`;
  const backupDir = join(input.updaterDir, `backup-${stamp}`);
  const failedNewDir = join(input.updaterDir, `failed-new-${stamp}`);
  const logPath = join(input.updaterDir, 'updater.log');
  const pendingCleanupPath = join(input.updaterDir, 'pending-cleanup.json');
  const lastErrorPath = join(input.updaterDir, 'last-error.json');

  if (input.platform === 'win32') {
    const scriptPath = join(input.updaterDir, 'apply-update.ps1');
    assertHelperInsideUpdaterDir(scriptPath, input.updaterDir);
    const script = buildWindowsPowerShellScript({
      exeDir: input.exeDir,
      dataDir: input.dataDir,
      updaterDir: input.updaterDir,
      stagingRoot: input.stagingRoot,
      stagingContainerDir: input.stagingContainerDir,
      backupDir,
      failedNewDir,
      exePath: input.exePath,
      logPath,
      pendingCleanupPath,
      lastErrorPath,
      parentPid: input.parentPid,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      skipRelaunch: input.skipRelaunch ?? false,
    });
    // Prefix UTF-8 BOM so Windows PowerShell 5.1 parses non-ASCII paths safely.
    writeFileSync(
      scriptPath,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(script, 'utf8'),
      ]),
    );
    return { platform: input.platform, scriptPath, logPath, backupDir };
  }

  const scriptPath = join(input.updaterDir, 'apply-update.mjs');
  assertHelperInsideUpdaterDir(scriptPath, input.updaterDir);
  const script = buildPosixNodeScript({
    exeDir: input.exeDir,
    dataDir: input.dataDir,
    updaterDir: input.updaterDir,
    stagingRoot: input.stagingRoot,
    stagingContainerDir: input.stagingContainerDir,
    backupDir,
    failedNewDir,
    exePath: input.exePath,
    logPath,
    pendingCleanupPath,
    lastErrorPath,
    parentPid: input.parentPid,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    skipRelaunch: input.skipRelaunch ?? false,
    ...(input.faultAfterPlacedCount !== undefined
      ? { faultAfterPlacedCount: input.faultAfterPlacedCount }
      : {}),
  });
  writeFileSync(scriptPath, script, 'utf8');
  return { platform: input.platform, scriptPath, logPath, backupDir };
}

export function spawnReplaceHelper(
  helper: MaterializedReplaceHelper,
  parentEnv: Readonly<Record<string, string | undefined>>,
): void {
  const env = stripQianduEnv(parentEnv);
  if (helper.platform === 'win32') {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        helper.scriptPath,
      ],
      {
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return;
  }

  const child = spawn(process.execPath, [helper.scriptPath], {
    env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

export function cleanupUpdaterArtifactsAfterStartup(
  updaterDir: string,
  currentVersion: string,
): StartupUpdaterCleanupResult {
  if (!existsSync(updaterDir)) {
    return { cleaned: false };
  }

  let rollbackError: RollbackErrorRecord | undefined;
  const lastErrorPath = join(updaterDir, 'last-error.json');
  if (existsSync(lastErrorPath)) {
    try {
      const parsed = JSON.parse(
        stripUtf8Bom(readFileSync(lastErrorPath, 'utf8')),
      ) as Partial<RollbackErrorRecord>;
      if (
        typeof parsed.message === 'string' &&
        typeof parsed.logPath === 'string'
      ) {
        rollbackError = {
          fromVersion:
            typeof parsed.fromVersion === 'string' ? parsed.fromVersion : '',
          toVersion:
            typeof parsed.toVersion === 'string' ? parsed.toVersion : '',
          message: parsed.message,
          logPath: parsed.logPath,
          timestamp:
            typeof parsed.timestamp === 'string' ? parsed.timestamp : '',
        };
      }
    } catch {
      // Ignore malformed error marker.
    }
    try {
      rmSync(lastErrorPath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  const pendingCleanupPath = join(updaterDir, 'pending-cleanup.json');
  let canCleanAfterSuccess = false;
  if (existsSync(pendingCleanupPath)) {
    try {
      const parsedPending = JSON.parse(
        stripUtf8Bom(readFileSync(pendingCleanupPath, 'utf8')),
      ) as { toVersion?: unknown };
      const targetVersion =
        typeof parsedPending.toVersion === 'string'
          ? normalizeVersion(parsedPending.toVersion)
          : '';
      canCleanAfterSuccess =
        targetVersion.length === 0 ||
        targetVersion === normalizeVersion(currentVersion);
    } catch {
      canCleanAfterSuccess = false;
    }
  }

  let cleaned = false;
  if (canCleanAfterSuccess || rollbackError !== undefined) {
    // Preserve updater.log & state.json; clear staged artifacts, backups, and helper scripts.
    // Bypass Electron ASAR virtual FS because staging/ and backup-* contain resources/app.asar.
    withNoAsar(() => {
      for (const entry of rawFs.readdirSync(updaterDir)) {
        if (shouldRemoveUpdaterArtifact(entry)) {
          try {
            rawFs.rmSync(join(updaterDir, entry), {
              recursive: true,
              force: true,
            });
            cleaned = true;
          } catch {
            // Best-effort cleanup; never break app startup.
          }
        }
      }
    });
  }

  return rollbackError !== undefined ? { cleaned, rollbackError } : { cleaned };
}
