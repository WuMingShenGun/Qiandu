import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  net,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { resolve } from 'node:path';
import {
  startDesktopApp,
  type DesktopHost,
  type DesktopWindow,
} from './coordinator.ts';
import type { DesktopMenuItem } from './desktop-menu.ts';
import type { DesktopTrayHandle, DesktopTrayMenuItem } from './tray-adapter.ts';
import type { DesktopMessageBoxOptions } from './updater.ts';

// Minimal 16x16 solid accent PNG icon (zero external asset path dependency).
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNk6On9z0AEYBxVSF+FAAAr1wH+m7nX6wAAAABJRU5ErkJggg==';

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

function toElectronTrayMenuTemplate(
  items: readonly DesktopTrayMenuItem[],
): MenuItemConstructorOptions[] {
  return items.map((item) => {
    if (item.type === 'separator') {
      return { type: 'separator' };
    }
    if (item.type === 'checkbox') {
      return {
        type: 'checkbox',
        label: item.label ?? '',
        checked: item.checked ?? false,
        click: () => item.click?.(),
      };
    }
    return {
      type: 'normal',
      label: item.label ?? '',
      click: () => item.click?.(),
    };
  });
}

function createTrayAdapter(): DesktopTrayHandle {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  const tray = new Tray(icon);
  return {
    setContextMenu: (items) => {
      tray.setContextMenu(
        Menu.buildFromTemplate(toElectronTrayMenuTemplate(items)),
      );
    },
    setToolTip: (tooltip) => tray.setToolTip(tooltip),
    onClick: (listener) => {
      tray.on('click', () => listener());
    },
    destroy: () => {
      tray.destroy();
    },
  };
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
    hide: () => window.hide(),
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
    createTray: () => createTrayAdapter(),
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
