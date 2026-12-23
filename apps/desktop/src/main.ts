import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  net,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import { resolve } from 'node:path';
import {
  startDesktopApp,
  type DesktopHost,
  type DesktopWindow,
} from './coordinator.ts';
import type { DesktopMenuItem } from './desktop-menu.ts';
import {
  htmlToDataUrl,
  renderUpdateProgressPageHtml,
} from './diagnostic-pages.ts';
import type {
  DesktopMessageBoxOptions,
  DesktopProgressWindow,
} from './updater.ts';

let activeMainWindow: BrowserWindow | null = null;

function toElectronMenuTemplate(
  items: readonly DesktopMenuItem[],
): MenuItemConstructorOptions[] {
  return items.map((item) => {
    if (item.type === 'separator') {
      return { type: 'separator' };
    }
    const entry: MenuItemConstructorOptions = {
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.click !== undefined ? { click: () => item.click?.() } : {}),
      ...(item.submenu !== undefined
        ? { submenu: toElectronMenuTemplate(item.submenu) }
        : {}),
    };
    return entry;
  });
}

function createMainWindowAdapter(): DesktopWindow {
  const window = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: '潜读',
    backgroundColor: '#f5f3ee',
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  activeMainWindow = window;

  return {
    loadURL: (url) => window.loadURL(url),
    show: () => window.show(),
    focus: () => window.focus(),
    restore: () => window.restore(),
    isMinimized: () => window.isMinimized(),
    setWindowOpenHandler: (handler) => {
      window.webContents.setWindowOpenHandler(({ url }) => ({
        action: handler(url),
      }));
    },
    onWillNavigate: (handler) => {
      window.webContents.on('will-navigate', (event, url) => {
        if (!handler(url)) {
          event.preventDefault();
        }
      });
    },
    onClose: (listener) => {
      window.on('close', (event) => listener(event));
    },
    onClosed: (listener) => {
      window.once('closed', () => {
        if (activeMainWindow === window) {
          activeMainWindow = null;
        }
        listener();
      });
    },
  };
}

function createProgressWindowAdapter(title: string): DesktopProgressWindow {
  const win = new BrowserWindow({
    width: 440,
    height: 230,
    resizable: false,
    maximizable: false,
    minimizable: false,
    autoHideMenuBar: true,
    title,
    backgroundColor: '#f5f3ee',
    ...(activeMainWindow && !activeMainWindow.isDestroyed()
      ? { parent: activeMainWindow }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  const versionMatch = /v?([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/.exec(title);
  const version = versionMatch?.[1] ?? '';
  let cancelListener: (() => void) | null = null;
  let closingProgrammatically = false;
  let lastRenderAt = 0;
  let lastStatusText = '';

  const triggerCancel = (): void => {
    cancelListener?.();
  };

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (url.startsWith('qiandu-update://cancel')) {
      triggerCancel();
    }
  });
  win.once('closed', () => {
    if (!closingProgrammatically) {
      triggerCancel();
    }
  });

  return {
    updateProgress: ({ receivedBytes, totalBytes, statusText }) => {
      if (win.isDestroyed()) {
        return;
      }
      const now = Date.now();
      const finished = totalBytes > 0 && receivedBytes >= totalBytes;
      if (
        !finished &&
        statusText === lastStatusText &&
        now - lastRenderAt < 150
      ) {
        return;
      }
      lastRenderAt = now;
      lastStatusText = statusText;
      const html = renderUpdateProgressPageHtml({
        version,
        receivedBytes,
        totalBytes,
        statusText,
      });
      void win.loadURL(htmlToDataUrl(html)).catch(() => {
        // Progress window may close concurrently while downloading.
      });
    },
    onCancel: (listener) => {
      cancelListener = listener;
    },
    close: () => {
      closingProgrammatically = true;
      if (!win.isDestroyed()) {
        win.close();
      }
    },
  };
}

function showMessageBoxAdapter(
  options: DesktopMessageBoxOptions,
): Promise<number> {
  const electronOptions = {
    type: options.type,
    title: options.title,
    message: options.message,
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    buttons: [...options.buttons],
    ...(options.defaultId !== undefined ? { defaultId: options.defaultId } : {}),
    ...(options.cancelId !== undefined ? { cancelId: options.cancelId } : {}),
    noLink: true,
  };
  const promise =
    activeMainWindow && !activeMainWindow.isDestroyed()
      ? dialog.showMessageBox(activeMainWindow, electronOptions)
      : dialog.showMessageBox(electronOptions);
  return promise.then((result) => result.response);
}

function createElectronHost(): DesktopHost {
  const devRepoRoot = resolve(import.meta.dirname, '..', '..', '..');
  return {
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
    env: process.env,
    devRepoRoot,
    portableRootOverride: app.isPackaged
      ? undefined
      : process.env.QIANDU_DESKTOP_PORTABLE_ROOT,
    appVersion: app.getVersion(),
    updateFetchImpl: (input, init) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return net.fetch(target, init);
    },
    setPath: (name, path) => {
      app.setPath(name, path);
    },
    requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
    onSecondInstance: (listener) => {
      app.on('second-instance', () => listener());
    },
    whenReady: () => app.whenReady(),
    onWindowAllClosed: (listener) => {
      app.on('window-all-closed', () => listener());
    },
    onBeforeQuit: (listener) => {
      app.on('before-quit', (event) => listener(event));
    },
    createMainWindow: () => createMainWindowAdapter(),
    showMessageBox: showMessageBoxAdapter,
    openPath: (target) => shell.openPath(target),
    setApplicationMenu: (template) => {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate(toElectronMenuTemplate(template)),
      );
    },
    createProgressWindow: createProgressWindowAdapter,
    openExternal: (url) => shell.openExternal(url),
    quit: () => app.quit(),
    exit: (code) => app.exit(code),
  };
}

void startDesktopApp(createElectronHost()).catch((error: unknown) => {
  console.error('[desktop] fatal startup error:', error);
  app.exit(1);
});
