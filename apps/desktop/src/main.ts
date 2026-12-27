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
import type { DesktopMessageBoxOptions } from './updater.ts';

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

function showMessageBoxAdapter(
  options: DesktopMessageBoxOptions,
): Promise<number> {
  const electronOptions = {
    type: options.type,
    title: options.title,
    message: options.message,
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    buttons: [...options.buttons],
    ...(options.defaultId !== undefined
      ? { defaultId: options.defaultId }
      : {}),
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
    openExternal: (url) => shell.openExternal(url),
    quit: () => app.quit(),
    exit: (code) => app.exit(code),
  };
}

void startDesktopApp(createElectronHost()).catch((error: unknown) => {
  console.error('[desktop] fatal startup error:', error);
  app.exit(1);
});
