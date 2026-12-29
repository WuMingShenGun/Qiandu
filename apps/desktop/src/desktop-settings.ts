import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DESKTOP_SETTINGS_FILENAME = 'desktop-settings.json';

interface DesktopSettings {
  readonly keepRunningInTray: boolean;
  readonly lanAccessEnabled: boolean;
}

const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  keepRunningInTray: false,
  lanAccessEnabled: false,
};

function resolveSettingsPath(dataDir: string): string {
  return join(dataDir, DESKTOP_SETTINGS_FILENAME);
}

export function readDesktopSettings(dataDir: string): DesktopSettings {
  try {
    const raw = readFileSync(resolveSettingsPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      return {
        keepRunningInTray: record.keepRunningInTray === true,
        lanAccessEnabled: record.lanAccessEnabled === true,
      };
    }
  } catch {
    // Missing or unreadable settings fall back to safe loopback defaults.
  }
  return { ...DEFAULT_DESKTOP_SETTINGS };
}

export function updateDesktopSettings(
  dataDir: string,
  patch: Partial<DesktopSettings>,
): DesktopSettings {
  const current = readDesktopSettings(dataDir);
  const next: DesktopSettings = {
    keepRunningInTray:
      patch.keepRunningInTray !== undefined
        ? patch.keepRunningInTray
        : current.keepRunningInTray,
    lanAccessEnabled:
      patch.lanAccessEnabled !== undefined
        ? patch.lanAccessEnabled
        : current.lanAccessEnabled,
  };
  const targetPath = resolveSettingsPath(dataDir);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tempPath, targetPath);
  return next;
}
