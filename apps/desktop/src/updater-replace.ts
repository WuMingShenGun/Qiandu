import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep, win32 } from 'node:path';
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
  readonly updaterDir: string;
  readonly scriptPath: string;
  readonly logPath: string;
  readonly backupDir: string;
  readonly handshakePath: string;
  readonly handshakeToken: string;
}

export interface ReplaceHelperHandshakeRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  readonly parentPid?: number;
  readonly toVersion?: string;
}

const HELPER_HANDSHAKE_FILENAME = 'helper-handshake.json';
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_HANDSHAKE_POLL_MS = 50;

export function resolveWindowsPowerShellPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const entries = Object.entries(env);
  const rawRoot =
    entries.find(([k]) => k.toLowerCase() === 'systemroot')?.[1] ??
    entries.find(([k]) => k.toLowerCase() === 'windir')?.[1];
  const systemRoot =
    rawRoot && rawRoot.trim().length > 0
      ? rawRoot.trim().replace(/[\\/]+$/, '')
      : ['C:', 'Windows'].join('\\');
  return win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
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
    entry === HELPER_HANDSHAKE_FILENAME ||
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
  readonly handshakePath: string;
  readonly handshakeToken: string;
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
$handshakePath = '${ps(config.handshakePath)}'
$handshakeToken = '${ps(config.handshakeToken)}'
$parentPid = ${String(config.parentPid)}
$fromVersion = '${ps(config.fromVersion)}'
$toVersion = '${ps(config.toVersion)}'
$skipRelaunch = $${config.skipRelaunch ? 'true' : 'false'}

try {
  New-Item -ItemType Directory -Force -Path $updaterDir | Out-Null
} catch {
  # Best-effort directory creation; replacement will still report real errors if paths are unusable.
}

function Write-Log([string]$msg) {
  try {
    $line = "$([DateTime]::UtcNow.ToString('o')) $msg"
    Add-Content -Path $logPath -Value $line -Encoding UTF8 -ErrorAction Stop
  } catch {
    # Brief log file locks must never abort replacement, rollback, or relaunch.
  }
}

try {
  $handshake = @{
    pid = $PID
    parentPid = $parentPid
    toVersion = $toVersion
    token = $handshakeToken
    startedAt = [DateTime]::UtcNow.ToString('o')
  } | ConvertTo-Json -Depth 3
  [System.IO.File]::WriteAllText($handshakePath, $handshake, [System.Text.UTF8Encoding]::new($false))
} catch {
  Write-Log "WARN failed to write startup handshake marker: $($_.Exception.Message)"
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

function Get-InstallDirProcesses([string]$installDir) {
  $resolvedDir = [System.IO.Path]::GetFullPath($installDir).TrimEnd('\\')
  $prefix = $resolvedDir + '\\'
  $matched = New-Object System.Collections.Generic.List[int]
  $allProcs = Get-Process -ErrorAction SilentlyContinue
  foreach ($proc in $allProcs) {
    if ($proc.Id -eq $PID) { continue }
    try {
      $procPath = $proc.Path
      if ([string]::IsNullOrEmpty($procPath)) { continue }
      $resolvedProc = [System.IO.Path]::GetFullPath($procPath)
      if ($resolvedProc.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        $matched.Add($proc.Id)
      }
    } catch {
      # Protected or exiting process; ignore.
    }
  }
  return $matched
}

function Wait-ParentExit([int]$targetPid, [string]$installDir) {
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    $parentAlive = $false
    if ($targetPid -gt 0) {
      $parentProc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
      if ($null -ne $parentProc) { $parentAlive = $true }
    }
    $dirProcs = @(Get-InstallDirProcesses $installDir)
    if (-not $parentAlive -and $dirProcs.Count -eq 0) { return }
    Start-Sleep -Milliseconds 200
  }
  if ($targetPid -gt 0 -and $null -ne (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) {
    throw "Timed out waiting for parent process PID $targetPid to exit."
  }
  $remaining = @(Get-InstallDirProcesses $installDir)
  if ($remaining.Count -gt 0) {
    throw "Timed out waiting for install directory processes to exit: $($remaining -join ', ')"
  }
}

$movedOld = New-Object System.Collections.Generic.List[string]
$placedNew = New-Object System.Collections.Generic.List[string]

try {
  Write-Log "INFO starting in-place update $fromVersion -> $toVersion (parentPid=$parentPid)"
  Wait-ParentExit $parentPid $exeDir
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
  try {
    $errRecord = @{
      fromVersion = $fromVersion
      toVersion = $toVersion
      message = $errMsg
      logPath = $logPath
      timestamp = [DateTime]::UtcNow.ToString('o')
    } | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($lastErrorPath, $errRecord, [System.Text.UTF8Encoding]::new($false))
  } catch {
    Write-Log "ERROR failed to write last-error.json: $($_.Exception.Message)"
  }

  try {
    if (-not $skipRelaunch -and (Test-Path -LiteralPath $exePath)) {
      Start-Process -FilePath $exePath -WorkingDirectory $exeDir
    }
  } catch {
    Write-Log "ERROR failed to relaunch $exePath after rollback: $($_.Exception.Message)"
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
  readonly handshakePath: string;
  readonly handshakeToken: string;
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

try {
  mkdirSync(cfg.updaterDir, { recursive: true });
} catch {}

function writeLog(message) {
  try {
    appendFileSync(cfg.logPath, new Date().toISOString() + ' ' + message + '\\n', 'utf8');
  } catch {}
}

try {
  writeFileSync(
    cfg.handshakePath,
    JSON.stringify({
      pid: process.pid,
      parentPid: cfg.parentPid,
      toVersion: cfg.toVersion,
      token: cfg.handshakeToken,
      startedAt: new Date().toISOString(),
    }) + '\\n',
    'utf8',
  );
} catch (err) {
  writeLog('WARN failed to write startup handshake marker: ' + (err instanceof Error ? err.message : String(err)));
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
  const handshakeToken = `${stamp}-${randomBytes(6).toString('hex')}`;
  const backupDir = join(input.updaterDir, `backup-${stamp}`);
  const failedNewDir = join(input.updaterDir, `failed-new-${stamp}`);
  const logPath = join(input.updaterDir, 'updater.log');
  const pendingCleanupPath = join(input.updaterDir, 'pending-cleanup.json');
  const lastErrorPath = join(input.updaterDir, 'last-error.json');
  const handshakePath = join(input.updaterDir, HELPER_HANDSHAKE_FILENAME);

  try {
    rmSync(handshakePath, { force: true });
  } catch {
    // Best-effort cleanup of stale handshake marker before writing new script.
  }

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
      handshakePath,
      handshakeToken,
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
    return {
      platform: input.platform,
      updaterDir: input.updaterDir,
      scriptPath,
      logPath,
      backupDir,
      handshakePath,
      handshakeToken,
    };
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
    handshakePath,
    handshakeToken,
    parentPid: input.parentPid,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    skipRelaunch: input.skipRelaunch ?? false,
    ...(input.faultAfterPlacedCount !== undefined
      ? { faultAfterPlacedCount: input.faultAfterPlacedCount }
      : {}),
  });
  writeFileSync(scriptPath, script, 'utf8');
  return {
    platform: input.platform,
    updaterDir: input.updaterDir,
    scriptPath,
    logPath,
    backupDir,
    handshakePath,
    handshakeToken,
  };
}

export function spawnReplaceHelper(
  helper: MaterializedReplaceHelper,
  parentEnv: Readonly<Record<string, string | undefined>>,
  options: {
    readonly onError?: (error: Error) => void;
    readonly spawnProcess?: typeof spawn;
  } = {},
): ChildProcess {
  const env = stripQianduEnv(parentEnv);
  const spawnImpl = options.spawnProcess ?? spawn;
  const isWin = helper.platform === 'win32';
  const command = isWin
    ? resolveWindowsPowerShellPath(parentEnv)
    : process.execPath;
  const args = isWin
    ? [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        helper.scriptPath,
      ]
    : [helper.scriptPath];
  const child = spawnImpl(command, args, {
    cwd: helper.updaterDir,
    env,
    detached: !isWin,
    stdio: 'ignore',
    ...(isWin ? { windowsHide: true } : {}),
  });
  child.on('error', (error: Error) => {
    options.onError?.(error);
  });
  child.unref?.();
  return child;
}

function readValidHandshake(
  helper: MaterializedReplaceHelper,
): ReplaceHelperHandshakeRecord | null {
  if (!existsSync(helper.handshakePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      stripUtf8Bom(readFileSync(helper.handshakePath, 'utf8')),
    ) as Partial<ReplaceHelperHandshakeRecord>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    if (parsed.token !== helper.handshakeToken) {
      return null;
    }
    return {
      pid: parsed.pid,
      token: parsed.token,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      ...(typeof parsed.parentPid === 'number'
        ? { parentPid: parsed.parentPid }
        : {}),
      ...(typeof parsed.toVersion === 'string'
        ? { toVersion: parsed.toVersion }
        : {}),
    };
  } catch {
    return null;
  }
}

export function waitForReplaceHelperHandshake(
  helper: MaterializedReplaceHelper,
  options: {
    readonly child?: ChildProcess;
    readonly timeoutMs?: number;
    readonly pollIntervalMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ReplaceHelperHandshakeRecord> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_HANDSHAKE_POLL_MS;
  const { child, signal } = options;

  return new Promise<ReplaceHelperHandshakeRecord>((resolveOk, rejectErr) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const deadline = Date.now() + timeoutMs;

    const cleanup = (): void => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      child?.off('error', onChildError);
      child?.off('close', onChildClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const succeed = (record: ReplaceHelperHandshakeRecord): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveOk(record);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectErr(error);
    };

    const onAbort = (): void => {
      fail(new Error('等待更新替换器启动握手已取消'));
    };

    const onChildError = (error: Error): void => {
      fail(new Error(`无法启动更新替换器：${error.message}`));
    };

    const onChildClose = (
      code: number | null,
      closeSignal: NodeJS.Signals | null,
    ): void => {
      const record = readValidHandshake(helper);
      if (record !== null) {
        succeed(record);
        return;
      }
      const desc =
        closeSignal !== null
          ? `信号 ${closeSignal}`
          : `退出码 ${String(code ?? '无')}`;
      fail(new Error(`更新替换器在完成启动握手前已退出（${desc}）`));
    };

    const poll = (): void => {
      if (settled) {
        return;
      }
      const record = readValidHandshake(helper);
      if (record !== null) {
        succeed(record);
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        fail(new Error(`等待更新替换器启动握手超时（${String(timeoutMs)}ms）`));
        return;
      }
      pollTimer = setTimeout(poll, Math.min(pollIntervalMs, remaining));
      pollTimer.unref?.();
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    const immediate = readValidHandshake(helper);
    if (immediate !== null) {
      succeed(immediate);
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    child?.on('error', onChildError);
    child?.on('close', onChildClose);
    poll();
  });
}

export function cleanupUpdaterArtifactsAfterStartup(
  updaterDir: string,
  currentVersion: string,
): StartupUpdaterCleanupResult {
  if (!existsSync(updaterDir)) {
    return { cleaned: false };
  }

  // Always drop stale startup handshake markers left behind by aborted or crashed attempts.
  try {
    rmSync(join(updaterDir, HELPER_HANDSHAKE_FILENAME), { force: true });
  } catch {
    // Best-effort cleanup.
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
