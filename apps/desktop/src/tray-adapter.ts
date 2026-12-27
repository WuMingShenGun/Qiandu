import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DESKTOP_SETTINGS_FILENAME = 'desktop-settings.json';

interface DesktopTrayPreferences {
  readonly keepRunningInTray: boolean;
}

export interface DesktopTrayMenuItem {
  readonly type?: 'normal' | 'separator' | 'checkbox';
  readonly label?: string;
  readonly checked?: boolean;
  readonly click?: () => void;
}

export interface DesktopTrayHandle {
  setContextMenu(items: readonly DesktopTrayMenuItem[]): void;
  setToolTip(tooltip: string): void;
  onClick(listener: () => void): void;
  destroy(): void;
}

export interface DesktopTrayController {
  isKeepInTrayEnabled(): boolean;
  destroy(): void;
}

function resolveSettingsPath(dataDir: string): string {
  return join(dataDir, DESKTOP_SETTINGS_FILENAME);
}

function readDesktopTrayPreferences(dataDir: string): DesktopTrayPreferences {
  try {
    const raw = readFileSync(resolveSettingsPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { keepRunningInTray?: unknown }).keepRunningInTray ===
        'boolean'
    ) {
      return {
        keepRunningInTray: (parsed as { keepRunningInTray: boolean })
          .keepRunningInTray,
      };
    }
  } catch {
    // Missing or unreadable preferences default to close-to-quit.
  }
  return { keepRunningInTray: false };
}

function writeDesktopTrayPreferences(
  dataDir: string,
  prefs: DesktopTrayPreferences,
): void {
  const targetPath = resolveSettingsPath(dataDir);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8');
  renameSync(tempPath, targetPath);
}

function buildDesktopTrayMenuTemplate(options: {
  readonly keepRunningInTray: boolean;
  readonly onOpenMainWindow: () => void;
  readonly onToggleKeepInTray: () => void;
  readonly onQuitCompletely: () => void;
}): DesktopTrayMenuItem[] {
  return [
    {
      type: 'normal',
      label: '打开潜读主窗口',
      click: options.onOpenMainWindow,
    },
    {
      type: 'checkbox',
      label: '关窗时驻留后台托盘',
      checked: options.keepRunningInTray,
      click: options.onToggleKeepInTray,
    },
    { type: 'separator' },
    {
      type: 'normal',
      label: '彻底退出潜读',
      click: options.onQuitCompletely,
    },
  ];
}

export function createTrayController(options: {
  readonly tray: DesktopTrayHandle;
  readonly dataDir: string;
  readonly onOpenMainWindow: () => void;
  readonly onQuitCompletely: () => void;
  readonly onPersistError?: (error: unknown) => void;
}): DesktopTrayController {
  let keepRunningInTray = readDesktopTrayPreferences(
    options.dataDir,
  ).keepRunningInTray;
  let destroyed = false;

  const refreshMenu = (): void => {
    if (destroyed) return;
    options.tray.setContextMenu(
      buildDesktopTrayMenuTemplate({
        keepRunningInTray,
        onOpenMainWindow: options.onOpenMainWindow,
        onToggleKeepInTray: () => {
          keepRunningInTray = !keepRunningInTray;
          try {
            writeDesktopTrayPreferences(options.dataDir, { keepRunningInTray });
          } catch (error) {
            options.onPersistError?.(error);
          }
          refreshMenu();
        },
        onQuitCompletely: options.onQuitCompletely,
      }),
    );
  };

  options.tray.setToolTip('潜读 · 本地知识阅读服务');
  options.tray.onClick(() => {
    if (!destroyed) {
      options.onOpenMainWindow();
    }
  });
  refreshMenu();

  return {
    isKeepInTrayEnabled: () => keepRunningInTray,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      options.tray.destroy();
    },
  };
}
