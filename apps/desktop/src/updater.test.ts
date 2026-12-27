import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeZipArchive } from '../../../scripts/lib/zip-archive.ts';
import { buildChineseHelpMenuTemplate } from './desktop-menu.ts';
import {
  DesktopUpdater,
  type DesktopMessageBoxOptions,
  type HostUpdateState,
} from './updater.ts';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function startServer(handler: RequestListener): Promise<string> {
  const server: HttpServer = createHttpServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address() as AddressInfo;
  closers.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  );
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) {
      await close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // Ignore chmod cleanup errors.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface FakeUi {
  readonly dialogs: DesktopMessageBoxOptions[];
  readonly openedUrls: string[];
  readonly stateUpdates: HostUpdateState[];
  readonly stagedEvents: Array<string | undefined>;
  readonly installRequests: number[];
  readonly createUpdater: (
    sourceUrl: string,
    opts?: {
      portableRoot?: string;
      currentVersion?: string;
      onStateUpdate?: (state: HostUpdateState) => void;
    },
  ) => { updater: DesktopUpdater; portableRoot: string; updaterDir: string };
}

function createFakeUi(
  dialogResponder: (
    options: DesktopMessageBoxOptions,
    callIndex: number,
  ) => number,
): FakeUi {
  const dialogs: DesktopMessageBoxOptions[] = [];
  const openedUrls: string[] = [];
  const stateUpdates: HostUpdateState[] = [];
  const stagedEvents: Array<string | undefined> = [];
  const installRequests: number[] = [];

  return {
    dialogs,
    openedUrls,
    stateUpdates,
    stagedEvents,
    installRequests,
    createUpdater: (sourceUrl, opts) => {
      const portableRoot =
        opts?.portableRoot ?? makeTempDir('qiandu-updater-root-');
      const dataDir = join(portableRoot, 'data');
      const updaterDir = join(dataDir, 'updater');
      mkdirSync(updaterDir, { recursive: true });
      const updater = new DesktopUpdater({
        currentVersion: opts?.currentVersion ?? '0.1.0',
        portableRoot,
        dataDir,
        exePath: join(portableRoot, 'Qiandu.exe'),
        platform: 'linux',
        env: { QIANDU_UPDATE_URL: sourceUrl },
        fetchImpl: fetch,
        showMessageBox: async (options) => {
          dialogs.push(options);
          return dialogResponder(options, dialogs.length - 1);
        },
        openExternal: (url) => {
          openedUrls.push(url);
        },
        onStateChanged: (state) => {
          stateUpdates.push(state);
          opts?.onStateUpdate?.(state);
        },
        onStagedVersionChanged: (version) => {
          stagedEvents.push(version);
        },
        requestInstallRestart: () => {
          installRequests.push(Date.now());
        },
      });
      return { updater, portableRoot, updaterDir };
    },
  };
}

function buildUpdateZip(version: string): Buffer {
  return writeZipArchive([
    {
      path: `Qiandu-${version}-win-x64-portable/Qiandu.exe`,
      content: `EXE_${version}`,
    },
    {
      path: `Qiandu-${version}-win-x64-portable/resources/app.asar`,
      content: `ASAR_${version}`,
    },
  ]);
}

describe('DesktopUpdater status-line flows (D74/Q9B)', () => {
  it('persists skipped version, suppresses silent check, and still surfaces discovery dialog on manual check', async () => {
    const zip = buildUpdateZip('0.2.0');
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: sha256Hex(zip),
            size: zip.length,
            releaseNotes: '新增自动更新',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ui = createFakeUi((_opt, idx) => (idx === 0 ? 2 : 1));
    const { updater, updaterDir } = ui.createUpdater(
      `${baseUrl}/latest-win-x64.json`,
    );

    await updater.checkOnStartup();
    expect(ui.dialogs).toHaveLength(1);
    expect(ui.dialogs[0]?.buttons).toEqual([
      '下载更新',
      '稍后提醒',
      '跳过此版本',
    ]);
    expect(
      JSON.parse(readFileSync(join(updaterDir, 'state.json'), 'utf8')),
    ).toEqual({ skippedVersion: '0.2.0' });

    await updater.checkOnStartup();
    expect(ui.dialogs).toHaveLength(1);

    await updater.checkManually();
    expect(ui.dialogs).toHaveLength(2);
  });

  it('stays silent on startup check failure and shows native failure dialog on manual check', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
    });

    const ui = createFakeUi(() => 0);
    const { updater } = ui.createUpdater(`${baseUrl}/latest-win-x64.json`);

    await updater.checkOnStartup();
    expect(ui.dialogs).toHaveLength(0);

    await updater.checkManually();
    expect(ui.dialogs).toHaveLength(1);
    expect(ui.dialogs[0]?.buttons).toContain('打开发布页');
    expect(ui.openedUrls.length).toBe(1);
  });

  it('reports unwritable install directory via error state without native dialog', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return;
    }
    const zip = buildUpdateZip('0.2.0');
    let downloadHits = 0;
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: sha256Hex(zip),
            size: zip.length,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
            releasePageUrl: 'https://github.com/example/qiandu/releases/v0.2.0',
          }),
        );
        return;
      }
      downloadHits += 1;
      res.writeHead(200);
      res.end(zip);
    });

    const portableRoot = makeTempDir('qiandu-ro-');
    mkdirSync(join(portableRoot, 'data', 'updater'), { recursive: true });
    const ui = createFakeUi(() => 0);
    const { updater } = ui.createUpdater(`${baseUrl}/latest-win-x64.json`, {
      portableRoot,
    });
    chmodSync(portableRoot, 0o555);

    await updater.checkManually();
    expect(downloadHits).toBe(0);
    // Only the initial "发现新版本" dialog.
    expect(ui.dialogs).toHaveLength(1);
    const latest = updater.getState();
    expect(latest.phase).toBe('error');
    expect(latest.message).toContain('写入');
    expect(latest.releasePageUrl).toBe(
      'https://github.com/example/qiandu/releases/v0.2.0',
    );
  });

  it('rejects SHA-256 mismatch into error state with releasePageUrl without native dialog, and dismissError resets to idle', async () => {
    const zip = buildUpdateZip('0.2.0');
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: '0'.repeat(64),
            size: zip.length,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
            releasePageUrl: 'https://github.com/example/qiandu/releases/v0.2.0',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zip.length),
      });
      res.end(zip);
    });

    const ui = createFakeUi(() => 0);
    const { updater, updaterDir } = ui.createUpdater(
      `${baseUrl}/latest-win-x64.json`,
    );

    await updater.checkManually();
    // Only the initial "发现新版本" dialog, no error popup.
    expect(ui.dialogs).toHaveLength(1);
    expect(ui.stateUpdates.some((s) => s.phase === 'downloading')).toBe(true);
    const errorState = updater.getState();
    expect(errorState.phase).toBe('error');
    expect(errorState.message).toContain('SHA-256');
    expect(errorState.releasePageUrl).toBe(
      'https://github.com/example/qiandu/releases/v0.2.0',
    );
    expect(existsSync(join(updaterDir, 'staged.json'))).toBe(false);
    const downloadsDir = join(updaterDir, 'downloads');
    const remaining = existsSync(downloadsDir) ? readdirSync(downloadsDir) : [];
    expect(remaining).toEqual([]);

    updater.dismissError();
    expect(updater.getState().phase).toBe('idle');
    expect(ui.stateUpdates[ui.stateUpdates.length - 1]?.phase).toBe('idle');
  });

  it('cancels an in-flight download via abortActive(), resets state to idle, and does not stage', async () => {
    const zip = buildUpdateZip('0.2.0');
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: sha256Hex(zip),
            size: zip.length,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zip.length),
      });
      res.write(zip.subarray(0, 10));
      req.on('close', () => {
        res.end();
      });
    });

    const ui = createFakeUi(() => 0);
    const { updater, updaterDir } = ui.createUpdater(
      `${baseUrl}/latest-win-x64.json`,
    );

    const checkPromise = updater.checkManually();
    await new Promise<void>((resolveWait) => {
      const interval = setInterval(() => {
        if (
          ui.stateUpdates.some(
            (s) => s.phase === 'downloading' && s.downloadedBytes > 0,
          )
        ) {
          clearInterval(interval);
          resolveWait();
        }
      }, 10);
    });
    updater.abortActive();
    await checkPromise;

    expect(updater.getState().phase).toBe('idle');
    expect(ui.dialogs).toHaveLength(1);
    expect(existsSync(join(updaterDir, 'staged.json'))).toBe(false);
    const downloadsDir = join(updaterDir, 'downloads');
    const remaining = existsSync(downloadsDir) ? readdirSync(downloadsDir) : [];
    expect(remaining).toEqual([]);
  });

  it('stages silently into staged state, ignores requestInstallFromUi when unstaged, and restarts cleanly when staged', async () => {
    const zip = buildUpdateZip('0.2.0');
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: sha256Hex(zip),
            size: zip.length,
            releaseNotes: '性能优化',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zip.length),
      });
      res.end(zip);
    });

    const ui = createFakeUi(() => 0);
    const { updater, updaterDir } = ui.createUpdater(
      `${baseUrl}/latest-win-x64.json`,
    );

    // No-op when nothing is staged.
    expect(updater.requestInstallFromUi()).toBe(false);
    expect(ui.installRequests).toHaveLength(0);

    await updater.checkManually();
    // Only the initial "发现新版本" dialog; NO post-download restart dialog!
    expect(ui.dialogs).toHaveLength(1);
    expect(updater.getStagedVersion()).toBe('0.2.0');
    expect(ui.stagedEvents).toContain('0.2.0');
    expect(updater.getState()).toMatchObject({
      phase: 'staged',
      version: '0.2.0',
      percent: 100,
    });
    expect(existsSync(join(updaterDir, 'staged.json'))).toBe(true);

    const stagedMenu = buildChineseHelpMenuTemplate({
      currentVersion: '0.1.0',
      stagedVersion: updater.getStagedVersion(),
      onCheckOrInstallUpdate: () => {},
      onOpenDataDir: () => {},
      onShowAbout: () => {},
    });
    expect(stagedMenu[0]?.submenu?.[0]?.label).toBe('重启并安装 v0.2.0');

    // Explicit install intent via menu item (checkManually when staged) or UI action restarts directly without dialog.
    await updater.checkManually();
    expect(ui.dialogs).toHaveLength(1);
    expect(ui.installRequests).toHaveLength(1);
    const prepared = updater.preparePendingInstallHelper();
    expect(prepared).not.toBeNull();
    expect(prepared?.scriptPath.startsWith(updaterDir)).toBe(true);
  });

  it('does not silently drop checkManually() when a silent startup check is still in flight', async () => {
    let releaseFirstRequest!: () => void;
    let firstRequestStarted!: () => void;
    let hits = 0;
    const baseUrl = await startServer((_req, res) => {
      hits += 1;
      const send = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.1.0',
            tag: 'v0.1.0',
            assetName: 'Qiandu-0.1.0-win-x64-portable.zip',
            sha256: 'a'.repeat(64),
            size: 100,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
      };
      if (hits === 1) {
        firstRequestStarted();
        new Promise<void>((r) => {
          releaseFirstRequest = r;
        }).then(send);
        return;
      }
      send();
    });

    const started = new Promise<void>((r) => {
      firstRequestStarted = r;
    });
    const ui = createFakeUi(() => 0);
    const { updater } = ui.createUpdater(`${baseUrl}/latest-win-x64.json`);

    const startupPromise = updater.checkOnStartup();
    await started;
    const manualPromise = updater.checkManually();
    releaseFirstRequest();
    await Promise.all([startupPromise, manualPromise]);

    expect(ui.dialogs).toHaveLength(1);
    expect(ui.dialogs[0]?.message).toContain('已是最新版本');
  });

  it('does not stage if canceled right before/during zip extraction', async () => {
    const zip = buildUpdateZip('0.2.0');
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: sha256Hex(zip),
            size: zip.length,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zip.length),
      });
      res.end(zip);
    });

    const ui = createFakeUi(() => 0);
    let updaterRef: DesktopUpdater | null = null;
    const { updater, updaterDir } = ui.createUpdater(
      `${baseUrl}/latest-win-x64.json`,
      {
        onStateUpdate: (state) => {
          if (
            state.phase === 'downloading' &&
            state.message?.includes('解压')
          ) {
            updaterRef?.abortActive();
          }
        },
      },
    );
    updaterRef = updater;

    await updater.checkManually();
    expect(updater.getState().phase).toBe('idle');
    expect(updater.getStagedVersion()).toBeUndefined();
    expect(existsSync(join(updaterDir, 'staged.json'))).toBe(false);
    expect(existsSync(join(updaterDir, 'staging', '0.2.0'))).toBe(false);
    expect(ui.dialogs).toHaveLength(1);
  });
});
