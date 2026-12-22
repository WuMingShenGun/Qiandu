import { app, BrowserWindow, shell } from 'electron';
import { resolve } from 'node:path';
import {
  startDesktopApp,
  type DesktopHost,
  type DesktopWindow,
} from './coordinator.ts';

function createMainWindowAdapter(): DesktopWindow {
  const window = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: '潜读',
    backgroundColor: '#f5f3ee',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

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
    onClosed: (listener) => {
      window.once('closed', listener);
    },
  };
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
    openExternal: (url) => shell.openExternal(url),
    quit: () => app.quit(),
    exit: (code) => app.exit(code),
  };
}

void startDesktopApp(createElectronHost()).catch((error: unknown) => {
  console.error('[desktop] fatal startup error:', error);
  app.exit(1);
});
