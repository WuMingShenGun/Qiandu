import { createHash } from 'node:crypto';
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { rawFs, withNoAsar } from './raw-fs.ts';
import { extractZipArchive, resolveExtractedRoot } from './updater-archive.ts';
import {
  DEFAULT_RELEASES_PAGE_URL,
  checkForUpdate,
  checkInstallDirWritable,
  compareSemver,
  resolveUpdateSourceUrl,
  type ResolvedUpdateManifest,
} from './updater-manifest.ts';
import {
  cleanupUpdaterArtifactsAfterStartup,
  materializeReplaceHelper,
  spawnReplaceHelper,
  waitForReplaceHelperHandshake,
  type MaterializedReplaceHelper,
} from './updater-replace.ts';

export interface DesktopMessageBoxOptions {
  readonly type: 'info' | 'warning' | 'error' | 'question';
  readonly title: string;
  readonly message: string;
  readonly detail?: string;
  readonly buttons: readonly string[];
  readonly defaultId?: number;
  readonly cancelId?: number;
}

type HostUpdatePhase = 'idle' | 'downloading' | 'staged' | 'error';

export interface HostUpdateState {
  readonly phase: HostUpdatePhase;
  readonly version: string | null;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number | null;
  readonly message: string | null;
  readonly releasePageUrl: string | null;
  readonly updatedAt: string;
}

export type HostUpdateAction = 'cancel' | 'apply_and_restart' | 'dismiss_error';

interface PersistedUpdaterState {
  skippedVersion?: string;
}

interface StagedUpdateRecord {
  readonly version: string;
  readonly tag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly zipPath: string;
  readonly stagingContainerDir: string;
  readonly stagingRoot: string;
  readonly releasePageUrl: string;
  readonly stagedAt: string;
}

interface DesktopUpdaterOptions {
  readonly currentVersion: string;
  readonly portableRoot: string;
  readonly dataDir: string;
  readonly exePath: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl: typeof fetch;
  readonly showMessageBox: (
    options: DesktopMessageBoxOptions,
  ) => Promise<number>;
  readonly openExternal: (url: string) => Promise<void> | void;
  readonly onStateChanged?: (state: HostUpdateState) => void;
  readonly onStagedVersionChanged?: (version: string | undefined) => void;
  readonly requestInstallRestart: () => void;
}

const RELEASE_NOTES_PREVIEW_LIMIT = 800;

function formatReleaseNotes(notes: string): string {
  const trimmed = notes.trim();
  if (trimmed.length === 0) {
    return '（未提供更新说明）';
  }
  if (trimmed.length <= RELEASE_NOTES_PREVIEW_LIMIT) {
    return trimmed;
  }
  return `${trimmed.slice(0, RELEASE_NOTES_PREVIEW_LIMIT)}…`;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ABORT_ERR'
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeIdleState(): HostUpdateState {
  return {
    phase: 'idle',
    version: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: null,
    message: null,
    releasePageUrl: null,
    updatedAt: new Date().toISOString(),
  };
}

function computePercent(
  downloadedBytes: number,
  totalBytes: number,
): number | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return null;
  }
  return Math.max(
    0,
    Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)),
  );
}

function sanitizeStatusMessage(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 200 ? trimmed : `${trimmed.slice(0, 199)}…`;
}

export class DesktopUpdater {
  private readonly options: DesktopUpdaterOptions;
  private readonly updaterDir: string;
  private readonly statePath: string;
  private readonly stagedPath: string;
  private readonly configPath: string;
  private readonly logPath: string;
  private staged: StagedUpdateRecord | null = null;
  private state: HostUpdateState = makeIdleState();
  private pendingInstall = false;
  private activeAbortController: AbortController | null = null;
  private activeCheckPromise: Promise<void> | null = null;
  private activeCheckManual = false;
  private activeCheckPrompted = false;
  private busy = false;

  constructor(options: DesktopUpdaterOptions) {
    this.options = options;
    this.updaterDir = join(options.dataDir, 'updater');
    this.statePath = join(this.updaterDir, 'state.json');
    this.stagedPath = join(this.updaterDir, 'staged.json');
    this.configPath = join(this.updaterDir, 'config.json');
    this.logPath = join(this.updaterDir, 'updater.log');
    this.loadStagedFromDisk();
    if (this.staged !== null) {
      this.state = {
        phase: 'staged',
        version: this.staged.version,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 100,
        message: null,
        releasePageUrl: null,
        updatedAt: this.staged.stagedAt || new Date().toISOString(),
      };
    }
  }

  private emitState(next: HostUpdateState): void {
    this.state = next;
    this.options.onStateChanged?.({ ...next });
  }

  getState(): HostUpdateState {
    return { ...this.state };
  }

  dismissError(): void {
    if (this.state.phase === 'error') {
      this.emitState(makeIdleState());
    }
  }

  requestInstallFromUi(): boolean {
    if (this.staged === null) {
      this.log(
        'WARN',
        'ignored apply_and_restart action because no update is staged',
      );
      return false;
    }
    this.pendingInstall = true;
    this.options.requestInstallRestart();
    return true;
  }

  private log(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    try {
      mkdirSync(this.updaterDir, { recursive: true });
      appendFileSync(
        this.logPath,
        `${new Date().toISOString()} ${level} ${message}\n`,
        'utf8',
      );
    } catch {
      // Updater logging must never interrupt the desktop app.
    }
  }

  private readState(): PersistedUpdaterState {
    if (!existsSync(this.statePath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.statePath, 'utf8'),
      ) as PersistedUpdaterState;
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeState(state: PersistedUpdaterState): void {
    mkdirSync(this.updaterDir, { recursive: true });
    writeFileSync(
      this.statePath,
      `${JSON.stringify(state, null, 2)}\n`,
      'utf8',
    );
  }

  private loadStagedFromDisk(): void {
    if (!existsSync(this.stagedPath)) {
      this.staged = null;
      return;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.stagedPath, 'utf8'),
      ) as Partial<StagedUpdateRecord>;
      if (
        typeof parsed.version === 'string' &&
        typeof parsed.stagingRoot === 'string' &&
        typeof parsed.stagingContainerDir === 'string' &&
        existsSync(parsed.stagingRoot) &&
        compareSemver(parsed.version, this.options.currentVersion) > 0
      ) {
        this.staged = {
          version: parsed.version,
          tag:
            typeof parsed.tag === 'string' ? parsed.tag : `v${parsed.version}`,
          assetName:
            typeof parsed.assetName === 'string' ? parsed.assetName : '',
          sha256: typeof parsed.sha256 === 'string' ? parsed.sha256 : '',
          zipPath: typeof parsed.zipPath === 'string' ? parsed.zipPath : '',
          stagingContainerDir: parsed.stagingContainerDir,
          stagingRoot: parsed.stagingRoot,
          releasePageUrl:
            typeof parsed.releasePageUrl === 'string'
              ? parsed.releasePageUrl
              : DEFAULT_RELEASES_PAGE_URL,
          stagedAt: typeof parsed.stagedAt === 'string' ? parsed.stagedAt : '',
        };
      } else {
        this.staged = null;
      }
    } catch {
      this.staged = null;
    }
  }

  private setStaged(record: StagedUpdateRecord | null): void {
    this.staged = record;
    if (record === null) {
      try {
        rmSync(this.stagedPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    } else {
      mkdirSync(this.updaterDir, { recursive: true });
      writeFileSync(
        this.stagedPath,
        `${JSON.stringify(record, null, 2)}\n`,
        'utf8',
      );
    }
    this.options.onStagedVersionChanged?.(record?.version);
  }

  getStagedVersion(): string | undefined {
    return this.staged?.version;
  }

  isInstallRequested(): boolean {
    return this.pendingInstall && this.staged !== null;
  }

  abortActive(): void {
    this.activeAbortController?.abort();
  }

  async runStartupCleanupAndNotice(): Promise<void> {
    const result = cleanupUpdaterArtifactsAfterStartup(
      this.updaterDir,
      this.options.currentVersion,
    );
    if (result.cleaned || result.rollbackError !== undefined) {
      this.staged = null;
      this.options.onStagedVersionChanged?.(undefined);
      this.emitState(makeIdleState());
      if (result.cleaned) {
        this.log(
          'INFO',
          'cleaned up historical updater staging and backup files',
        );
      }
    }
    if (result.rollbackError) {
      this.log(
        'ERROR',
        `previous update failed and rolled back: ${result.rollbackError.message}`,
      );
      await this.options.showMessageBox({
        type: 'warning',
        title: '自动更新已回滚',
        message: `上一次更新至 v${result.rollbackError.toVersion || '新版本'} 未能完成，已自动恢复到当前版本。`,
        detail: `原因：${result.rollbackError.message}\n更新日志：${result.rollbackError.logPath}`,
        buttons: ['知道了'],
        defaultId: 0,
      });
    }
  }

  async checkOnStartup(): Promise<void> {
    if (this.staged !== null || this.busy) {
      return;
    }
    await this.startCheck({ manual: false });
  }

  async checkManually(): Promise<void> {
    if (this.staged !== null) {
      this.requestInstallFromUi();
      return;
    }
    if (this.busy) {
      if (this.activeCheckManual) {
        return;
      }
      const inFlight = this.activeCheckPromise;
      const inFlightPrompted = () => this.activeCheckPrompted;
      if (inFlight) {
        await inFlight;
      }
      if (this.staged !== null || inFlightPrompted() || this.busy) {
        return;
      }
    }
    await this.startCheck({ manual: true });
  }

  private startCheck(input: { readonly manual: boolean }): Promise<void> {
    this.activeCheckManual = input.manual;
    this.activeCheckPrompted = false;
    const promise = this.runCheck(input).finally(() => {
      if (this.activeCheckPromise === promise) {
        this.activeCheckPromise = null;
        this.activeCheckManual = false;
      }
    });
    this.activeCheckPromise = promise;
    return promise;
  }

  private async runCheck(input: { readonly manual: boolean }): Promise<void> {
    this.busy = true;
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    try {
      const sourceUrl = resolveUpdateSourceUrl(
        this.options.env,
        this.configPath,
      );
      const result = await checkForUpdate({
        currentVersion: this.options.currentVersion,
        sourceUrl,
        fetchImpl: this.options.fetchImpl,
        signal: abortController.signal,
      });

      if (result.status === 'up-to-date') {
        if (input.manual) {
          await this.options.showMessageBox({
            type: 'info',
            title: '检查更新',
            message: `当前已是最新版本（v${this.options.currentVersion.replace(/^v/i, '')}）`,
            buttons: ['确定'],
            defaultId: 0,
          });
        }
        return;
      }

      const manifest = result.manifest;
      if (!input.manual) {
        const state = this.readState();
        if (state.skippedVersion === manifest.version) {
          this.log(
            'INFO',
            `skipping update v${manifest.version} during silent startup check`,
          );
          return;
        }
      }

      this.activeCheckPrompted = true;
      const choice = await this.options.showMessageBox({
        type: 'info',
        title: `发现新版本 v${manifest.version}`,
        message: `潜读有新版本可用：v${this.options.currentVersion.replace(/^v/i, '')} → v${manifest.version}`,
        detail: `更新说明：\n${formatReleaseNotes(manifest.releaseNotes)}\n\n更新将原地保留 data/ 中的全部 AI 设置、凭据、数据库与书库。`,
        buttons: ['下载更新', '稍后提醒', '跳过此版本'],
        defaultId: 0,
        cancelId: 1,
      });

      if (choice === 2) {
        const state = this.readState();
        this.writeState({ ...state, skippedVersion: manifest.version });
        this.log('INFO', `user skipped version v${manifest.version}`);
        return;
      }
      if (choice !== 0) {
        return;
      }

      await this.downloadAndStage(manifest, abortController);
    } catch (error) {
      if (isAbortError(error)) {
        return;
      }
      const msg = errorText(error);
      this.log('WARN', `update check failed: ${msg}`);
      if (input.manual) {
        const choice = await this.options.showMessageBox({
          type: 'warning',
          title: '检查更新失败',
          message: '未能检查到最新版本信息。',
          detail: `原因：${msg}\n\n您可以打开浏览器前往发布页手动下载。`,
          buttons: ['打开发布页', '关闭'],
          defaultId: 0,
          cancelId: 1,
        });
        if (choice === 0) {
          this.openExternalSafely(DEFAULT_RELEASES_PAGE_URL);
        }
      }
    } finally {
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
      this.busy = false;
    }
  }

  private async downloadAndStage(
    manifest: ResolvedUpdateManifest,
    abortController: AbortController,
  ): Promise<void> {
    const writable = checkInstallDirWritable(
      this.options.portableRoot,
      this.updaterDir,
    );
    if (!writable.writable) {
      this.log(
        'WARN',
        `install directory is not writable: ${writable.reason ?? 'permission denied'}`,
      );
      this.emitState({
        phase: 'error',
        version: manifest.version,
        downloadedBytes: 0,
        totalBytes: manifest.size,
        percent: null,
        message: sanitizeStatusMessage(
          `程序目录没有写入权限（${writable.reason ?? '权限不足'}）`,
        ),
        releasePageUrl: manifest.releasePageUrl,
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    const downloadsDir = join(this.updaterDir, 'downloads');
    const stagingContainerDir = join(
      this.updaterDir,
      'staging',
      manifest.version,
    );
    const partPath = join(downloadsDir, `${manifest.assetName}.part`);
    const zipPath = join(downloadsDir, manifest.assetName);
    mkdirSync(downloadsDir, { recursive: true });
    rmSync(partPath, { force: true });
    rmSync(zipPath, { force: true });

    let lastProgressEmitAt = 0;
    const emitDownloading = (
      downloadedBytes: number,
      totalBytes: number,
      message: string,
      force = false,
    ): void => {
      const now = Date.now();
      if (!force && now - lastProgressEmitAt < 150) {
        return;
      }
      lastProgressEmitAt = now;
      this.emitState({
        phase: 'downloading',
        version: manifest.version,
        downloadedBytes,
        totalBytes,
        percent: computePercent(downloadedBytes, totalBytes),
        message,
        releasePageUrl: null,
        updatedAt: new Date().toISOString(),
      });
    };
    emitDownloading(0, manifest.size, '正在连接下载源…', true);

    try {
      const response = await this.options.fetchImpl(manifest.downloadUrl, {
        headers: { 'user-agent': 'Qiandu-Desktop-Updater' },
        signal: abortController.signal,
      });
      if (!response.ok) {
        throw new Error(
          `HTTP ${String(response.status)} ${response.statusText}`.trim(),
        );
      }
      if (!response.body) {
        throw new Error('下载响应为空');
      }
      const headerLength = Number(
        response.headers.get('content-length') ?? '0',
      );
      const totalBytes =
        manifest.size > 0
          ? manifest.size
          : Number.isFinite(headerLength) && headerLength > 0
            ? headerLength
            : 0;

      const hash = createHash('sha256');
      const writer = createWriteStream(partPath);
      const reader = response.body.getReader();
      let receivedBytes = 0;
      let emittedFirstChunk = false;

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (abortController.signal.aborted) {
            throw new DOMException('Download canceled', 'AbortError');
          }
          const chunk = Buffer.from(value);
          hash.update(chunk);
          receivedBytes += chunk.length;
          await new Promise<void>((resolveWrite, rejectWrite) => {
            writer.write(chunk, (err) => {
              if (err) {
                rejectWrite(err);
              } else {
                resolveWrite();
              }
            });
          });
          const finished = totalBytes > 0 && receivedBytes >= totalBytes;
          emitDownloading(
            receivedBytes,
            totalBytes,
            '正在下载更新包…',
            !emittedFirstChunk || finished,
          );
          emittedFirstChunk = true;
        }
        await new Promise<void>((resolveEnd, rejectEnd) => {
          writer.end((err?: Error | null) => {
            if (err) {
              rejectEnd(err);
            } else {
              resolveEnd();
            }
          });
        });
      } catch (streamError) {
        writer.destroy();
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancel cleanup errors.
        }
        throw streamError;
      }

      emitDownloading(
        receivedBytes,
        totalBytes,
        '正在校验 SHA-256 完整性…',
        true,
      );

      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== manifest.sha256.toLowerCase()) {
        rmSync(partPath, { force: true });
        throw new Error(`SHA-256 校验未通过，已删除损坏的更新包`);
      }
      if (manifest.size > 0 && receivedBytes !== manifest.size) {
        rmSync(partPath, { force: true });
        throw new Error(
          `更新包大小不匹配（预期 ${String(manifest.size)} 字节，实际 ${String(receivedBytes)} 字节）`,
        );
      }

      renameSync(partPath, zipPath);
      emitDownloading(receivedBytes, totalBytes, '正在解压更新包…', true);

      if (abortController.signal.aborted) {
        throw new DOMException('Download canceled', 'AbortError');
      }

      withNoAsar(() => {
        rawFs.rmSync(stagingContainerDir, { recursive: true, force: true });
      });
      extractZipArchive(zipPath, stagingContainerDir);
      if (abortController.signal.aborted) {
        withNoAsar(() => {
          rawFs.rmSync(stagingContainerDir, { recursive: true, force: true });
        });
        throw new DOMException('Download canceled', 'AbortError');
      }
      const stagingRoot = resolveExtractedRoot(stagingContainerDir);

      const stagedAt = new Date().toISOString();
      this.setStaged({
        version: manifest.version,
        tag: manifest.tag,
        assetName: manifest.assetName,
        sha256: actualSha256,
        zipPath,
        stagingContainerDir,
        stagingRoot,
        releasePageUrl: manifest.releasePageUrl,
        stagedAt,
      });

      this.log('INFO', `downloaded, verified and staged v${manifest.version}`);
      this.emitState({
        phase: 'staged',
        version: manifest.version,
        downloadedBytes: receivedBytes,
        totalBytes,
        percent: 100,
        message: null,
        releasePageUrl: null,
        updatedAt: stagedAt,
      });
    } catch (error) {
      rmSync(partPath, { force: true });
      if (abortController.signal.aborted || isAbortError(error)) {
        this.log('INFO', `download canceled for v${manifest.version}`);
        this.emitState(makeIdleState());
        return;
      }
      rmSync(zipPath, { force: true });
      const msg = errorText(error);
      this.log(
        'ERROR',
        `download/verify failed for v${manifest.version}: ${msg}`,
      );
      this.emitState({
        phase: 'error',
        version: manifest.version,
        downloadedBytes: 0,
        totalBytes: manifest.size,
        percent: null,
        message: sanitizeStatusMessage(msg),
        releasePageUrl: manifest.releasePageUrl,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  preparePendingInstallHelper(): MaterializedReplaceHelper | null {
    const staged = this.staged;
    if (!this.pendingInstall || !staged) {
      return null;
    }
    return materializeReplaceHelper({
      platform: this.options.platform,
      exeDir: this.options.portableRoot,
      dataDir: this.options.dataDir,
      updaterDir: this.updaterDir,
      stagingRoot: staged.stagingRoot,
      stagingContainerDir: staged.stagingContainerDir,
      exePath: this.options.exePath,
      parentPid: process.pid,
      fromVersion: this.options.currentVersion.replace(/^v/i, ''),
      toVersion: staged.version,
    });
  }

  async launchPreparedHelper(
    helper: MaterializedReplaceHelper,
    options: {
      readonly handshakeTimeoutMs?: number;
      readonly handshakePollIntervalMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    let earlySpawnError: Error | null = null;
    const child = spawnReplaceHelper(helper, this.options.env, {
      onError: (error) => {
        earlySpawnError = error;
        this.log(
          'ERROR',
          `external update helper process error: ${errorText(error)}`,
        );
      },
    });
    try {
      const handshake = await waitForReplaceHelperHandshake(helper, {
        child,
        ...(options.handshakeTimeoutMs !== undefined
          ? { timeoutMs: options.handshakeTimeoutMs }
          : {}),
        ...(options.handshakePollIntervalMs !== undefined
          ? { pollIntervalMs: options.handshakePollIntervalMs }
          : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (earlySpawnError !== null) {
        throw earlySpawnError;
      }
      this.log(
        'INFO',
        `external update helper confirmed startup handshake (pid=${String(handshake.pid)}) at ${helper.scriptPath}`,
      );
    } catch (error) {
      if (
        child.exitCode === null &&
        child.signalCode === null &&
        typeof child.kill === 'function'
      ) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Best-effort cleanup so a stuck helper cannot replace files later.
        }
      }
      throw error;
    }
  }

  async handleInstallLaunchFailure(
    reason: string,
    helper?: MaterializedReplaceHelper | null,
  ): Promise<void> {
    const staged = this.staged;
    const releasePageUrl = staged?.releasePageUrl ?? DEFAULT_RELEASES_PAGE_URL;
    this.pendingInstall = false;
    if (helper?.handshakePath) {
      try {
        rmSync(helper.handshakePath, { force: true });
      } catch {
        // Best-effort cleanup of stale handshake marker.
      }
    }
    this.log(
      'ERROR',
      `aborting quit because update helper failed to start: ${reason}`,
    );
    this.emitState({
      phase: 'error',
      version: staged?.version ?? null,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: null,
      message: sanitizeStatusMessage(reason),
      releasePageUrl,
      updatedAt: new Date().toISOString(),
    });
    try {
      const choice = await this.options.showMessageBox({
        type: 'error',
        title: '无法启动自动更新',
        message: '更新替换程序未能启动，已取消退出，当前版本仍可继续使用。',
        detail: `原因：${reason}\n日志目录：${this.updaterDir}\n手动下载：${releasePageUrl}`,
        buttons: ['知道了', '打开发布页'],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice === 1) {
        this.openExternalSafely(releasePageUrl);
      }
    } catch (dialogError) {
      this.log(
        'WARN',
        `failed to show install launch failure dialog: ${errorText(dialogError)}`,
      );
    }
  }

  private openExternalSafely(url: string): void {
    try {
      const result = this.options.openExternal(url);
      if (result !== undefined && typeof result.then === 'function') {
        void result.catch((error: unknown) => {
          this.log(
            'WARN',
            `failed to open external URL ${url}: ${errorText(error)}`,
          );
        });
      }
    } catch (error) {
      this.log(
        'WARN',
        `failed to open external URL ${url}: ${errorText(error)}`,
      );
    }
  }
}
