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

export interface DesktopProgressWindow {
  updateProgress(progress: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly statusText: string;
  }): void;
  onCancel(listener: () => void): void;
  close(): void;
}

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

export interface DesktopProgressWindowOptions {
  readonly title: string;
  readonly version: string;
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
  readonly createProgressWindow?: (
    options: DesktopProgressWindowOptions,
  ) => DesktopProgressWindow;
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

export class DesktopUpdater {
  private readonly options: DesktopUpdaterOptions;
  private readonly updaterDir: string;
  private readonly statePath: string;
  private readonly stagedPath: string;
  private readonly configPath: string;
  private readonly logPath: string;
  private staged: StagedUpdateRecord | null = null;
  private pendingInstall = false;
  private activeAbortController: AbortController | null = null;
  private activeCheckPromise: Promise<void> | null = null;
  private activeCheckManual = false;
  private activeCheckPrompted = false;
  private busy = false;
  private closePromptShown = false;

  constructor(options: DesktopUpdaterOptions) {
    this.options = options;
    this.updaterDir = join(options.dataDir, 'updater');
    this.statePath = join(this.updaterDir, 'state.json');
    this.stagedPath = join(this.updaterDir, 'staged.json');
    this.configPath = join(this.updaterDir, 'config.json');
    this.logPath = join(this.updaterDir, 'updater.log');
    this.loadStagedFromDisk();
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
      await this.promptInstallStaged();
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
      if (this.staged !== null) {
        await this.promptInstallStaged();
        return;
      }
      if (inFlightPrompted() || this.busy) {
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
      const choice = await this.options.showMessageBox({
        type: 'warning',
        title: '无法写入程序目录',
        message: '当前程序目录没有写入权限，无法执行自动更新。',
        detail: `目录：${this.options.portableRoot}\n原因：${writable.reason ?? '权限不足'}\n\n请将整个潜读文件夹移动到普通可写目录（例如桌面或用户文件夹）后再试，或前往发布页手动下载。`,
        buttons: ['打开发布页', '知道了'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice === 0) {
        this.openExternalSafely(manifest.releasePageUrl);
      }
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

    let canceled = false;
    const progressWindow = this.options.createProgressWindow?.({
      title: `正在下载潜读 v${manifest.version}`,
      version: manifest.version,
    });
    progressWindow?.onCancel(() => {
      canceled = true;
      abortController.abort();
    });
    progressWindow?.updateProgress({
      receivedBytes: 0,
      totalBytes: manifest.size,
      statusText: '正在连接下载源…',
    });

    try {
      const response = await this.options.fetchImpl(manifest.downloadUrl, {
        headers: { 'user-agent': 'Qiandu-Desktop-Updater' },
        signal: abortController.signal,
      });
      if (!response.ok) {
        throw new Error(
          `下载失败：HTTP ${String(response.status)} ${response.statusText}`.trim(),
        );
      }
      if (!response.body) {
        throw new Error('下载响应为空。');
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
          progressWindow?.updateProgress({
            receivedBytes,
            totalBytes,
            statusText: '正在下载更新包…',
          });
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

      progressWindow?.updateProgress({
        receivedBytes,
        totalBytes,
        statusText: '正在校验 SHA-256 完整性…',
      });

      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== manifest.sha256.toLowerCase()) {
        rmSync(partPath, { force: true });
        throw new Error(
          `SHA-256 校验未通过（预期 ${manifest.sha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已自动删除损坏的更新包。`,
        );
      }
      if (manifest.size > 0 && receivedBytes !== manifest.size) {
        rmSync(partPath, { force: true });
        throw new Error(
          `更新包大小不匹配（预期 ${String(manifest.size)} 字节，实际 ${String(receivedBytes)} 字节），已自动删除。`,
        );
      }

      renameSync(partPath, zipPath);
      progressWindow?.updateProgress({
        receivedBytes,
        totalBytes,
        statusText: '校验通过，正在解压至暂存目录…',
      });

      withNoAsar(() => {
        rawFs.rmSync(stagingContainerDir, { recursive: true, force: true });
      });
      extractZipArchive(zipPath, stagingContainerDir);
      if (canceled || abortController.signal.aborted) {
        withNoAsar(() => {
          rawFs.rmSync(stagingContainerDir, { recursive: true, force: true });
        });
        throw new DOMException('Download canceled', 'AbortError');
      }
      const stagingRoot = resolveExtractedRoot(stagingContainerDir);

      progressWindow?.close();

      this.setStaged({
        version: manifest.version,
        tag: manifest.tag,
        assetName: manifest.assetName,
        sha256: actualSha256,
        zipPath,
        stagingContainerDir,
        stagingRoot,
        releasePageUrl: manifest.releasePageUrl,
        stagedAt: new Date().toISOString(),
      });
      this.closePromptShown = false;

      this.log('INFO', `downloaded, verified and staged v${manifest.version}`);
      await this.promptInstallStaged();
    } catch (error) {
      progressWindow?.close();
      rmSync(partPath, { force: true });
      if (canceled || isAbortError(error)) {
        this.log('INFO', `download canceled for v${manifest.version}`);
        return;
      }
      rmSync(zipPath, { force: true });
      const msg = errorText(error);
      this.log(
        'ERROR',
        `download/verify failed for v${manifest.version}: ${msg}`,
      );
      const choice = await this.options.showMessageBox({
        type: 'error',
        title: '下载更新失败',
        message: `更新包下载或校验失败（v${manifest.version}）。`,
        detail: `${msg}\n\n您可以前往发布页手动下载。`,
        buttons: ['打开发布页', '关闭'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice === 0) {
        this.openExternalSafely(manifest.releasePageUrl);
      }
    }
  }

  async promptInstallStaged(): Promise<void> {
    const staged = this.staged;
    if (!staged) {
      return;
    }
    const choice = await this.options.showMessageBox({
      type: 'question',
      title: `更新已就绪（v${staged.version}）`,
      message: `新版本 v${staged.version} 已下载并通过 SHA-256 校验。`,
      detail:
        '点击「立即重启更新」后将优雅退出当前程序，原地替换除 data/ 外的程序文件并自动重启。\n若选择「稍后」，可随时通过「帮助 → 重启并安装」完成升级。',
      buttons: ['立即重启更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice === 0) {
      this.pendingInstall = true;
      this.options.requestInstallRestart();
    }
  }

  async promptOnCloseIfStaged(): Promise<'allow-close' | 'cancel-close'> {
    const staged = this.staged;
    if (!staged || this.pendingInstall || this.closePromptShown) {
      return 'allow-close';
    }
    this.closePromptShown = true;
    const choice = await this.options.showMessageBox({
      type: 'question',
      title: '顺手安装已下载的更新？',
      message: `已下载并校验完成新版本 v${staged.version}，是否在退出时顺手完成更新？`,
      detail: '更新会自动保留 data/ 中的全部 AI 配置与阅读数据。',
      buttons: ['立即更新并重启', '直接退出', '取消'],
      defaultId: 0,
      cancelId: 2,
    });
    if (choice === 2) {
      return 'cancel-close';
    }
    if (choice === 0) {
      this.pendingInstall = true;
    }
    return 'allow-close';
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

  launchPreparedHelper(helper: MaterializedReplaceHelper): void {
    try {
      spawnReplaceHelper(helper, this.options.env);
      this.log(
        'INFO',
        `spawned external update helper at ${helper.scriptPath}`,
      );
    } catch (error) {
      this.log(
        'ERROR',
        `failed to spawn external update helper: ${errorText(error)}`,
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
