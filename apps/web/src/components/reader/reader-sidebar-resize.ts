export const DEFAULT_DESKTOP_WIDTH = 344;
export const MIN_DESKTOP_WIDTH = 280;
export const MAX_DESKTOP_WIDTH = 480;
const DESKTOP_KEYBOARD_RESIZE_STEP = 20;

export const DEFAULT_DRAWER_HEIGHT_DVH = 45;
export const MIN_DRAWER_HEIGHT_DVH = 30;
export const MAX_DRAWER_HEIGHT_DVH = 96;
const DRAWER_KEYBOARD_RESIZE_STEP = 5;

const DESKTOP_WIDTH_STORAGE_KEY = 'qiandu:reader-sidebar-width:v1';
const DRAWER_HEIGHT_STORAGE_KEY = 'qiandu:reader-sidebar-drawer-height:v1';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

let memoryDesktopWidth = DEFAULT_DESKTOP_WIDTH;
let memoryDrawerHeight = DEFAULT_DRAWER_HEIGHT_DVH;
let desktopWidthMemoryOnly = false;
let drawerHeightMemoryOnly = false;

function getStorage(): StorageLike | null {
  try {
    const candidate = (
      globalThis as { readonly localStorage?: StorageLike | undefined }
    ).localStorage;
    return candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function readBoundedNumber(options: {
  readonly key: string;
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
  readonly memory: number;
  readonly memoryOnly: boolean;
  readonly round?: boolean;
}): number {
  const { key, min, max, fallback, memory, memoryOnly, round } = options;
  const storage = getStorage();
  if (!storage) {
    return memory;
  }
  try {
    const raw = storage.getItem(key);
    if (raw === null) {
      return memoryOnly ? memory : fallback;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return fallback;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return clamp(round ? Math.round(parsed) : parsed, min, max);
  } catch {
    return memory;
  }
}

export function readDesktopWidth(): number {
  const next = readBoundedNumber({
    key: DESKTOP_WIDTH_STORAGE_KEY,
    min: MIN_DESKTOP_WIDTH,
    max: MAX_DESKTOP_WIDTH,
    fallback: DEFAULT_DESKTOP_WIDTH,
    memory: memoryDesktopWidth,
    memoryOnly: desktopWidthMemoryOnly,
    round: true,
  });
  memoryDesktopWidth = next;
  return next;
}

export function writeDesktopWidth(width: number): number {
  const next = Number.isFinite(width)
    ? clamp(Math.round(width), MIN_DESKTOP_WIDTH, MAX_DESKTOP_WIDTH)
    : DEFAULT_DESKTOP_WIDTH;
  memoryDesktopWidth = next;
  const storage = getStorage();
  if (!storage) {
    desktopWidthMemoryOnly = true;
    return next;
  }
  try {
    storage.setItem(DESKTOP_WIDTH_STORAGE_KEY, String(next));
    desktopWidthMemoryOnly = false;
  } catch {
    desktopWidthMemoryOnly = true;
  }
  return next;
}

export function readDrawerHeight(): number {
  const next = readBoundedNumber({
    key: DRAWER_HEIGHT_STORAGE_KEY,
    min: MIN_DRAWER_HEIGHT_DVH,
    max: MAX_DRAWER_HEIGHT_DVH,
    fallback: DEFAULT_DRAWER_HEIGHT_DVH,
    memory: memoryDrawerHeight,
    memoryOnly: drawerHeightMemoryOnly,
  });
  memoryDrawerHeight = next;
  return next;
}

export function writeDrawerHeight(height: number): number {
  const next = Number.isFinite(height)
    ? clamp(height, MIN_DRAWER_HEIGHT_DVH, MAX_DRAWER_HEIGHT_DVH)
    : DEFAULT_DRAWER_HEIGHT_DVH;
  memoryDrawerHeight = next;
  const storage = getStorage();
  if (!storage) {
    drawerHeightMemoryOnly = true;
    return next;
  }
  try {
    storage.setItem(DRAWER_HEIGHT_STORAGE_KEY, String(next));
    drawerHeightMemoryOnly = false;
  } catch {
    drawerHeightMemoryOnly = true;
  }
  return next;
}

export function resetSidebarSizeMemoryForTests(): void {
  memoryDesktopWidth = DEFAULT_DESKTOP_WIDTH;
  memoryDrawerHeight = DEFAULT_DRAWER_HEIGHT_DVH;
  desktopWidthMemoryOnly = false;
  drawerHeightMemoryOnly = false;
}

export function computeKeyboardSidebarResize(options: {
  readonly key: string;
  readonly isNarrow: boolean;
  readonly currentSize: number;
}): number | null {
  const { key, isNarrow, currentSize } = options;

  if (isNarrow) {
    if (key === 'ArrowUp') {
      return Math.min(
        MAX_DRAWER_HEIGHT_DVH,
        currentSize + DRAWER_KEYBOARD_RESIZE_STEP,
      );
    }
    if (key === 'ArrowDown') {
      return Math.max(
        MIN_DRAWER_HEIGHT_DVH,
        currentSize - DRAWER_KEYBOARD_RESIZE_STEP,
      );
    }
    if (key === 'Home') {
      return MIN_DRAWER_HEIGHT_DVH;
    }
    if (key === 'End') {
      return MAX_DRAWER_HEIGHT_DVH;
    }
    return null;
  }

  // Right-docked desktop overlay: ArrowLeft widens leftward, ArrowRight narrows rightward.
  if (key === 'ArrowLeft') {
    return Math.min(
      MAX_DESKTOP_WIDTH,
      currentSize + DESKTOP_KEYBOARD_RESIZE_STEP,
    );
  }
  if (key === 'ArrowRight') {
    return Math.max(
      MIN_DESKTOP_WIDTH,
      currentSize - DESKTOP_KEYBOARD_RESIZE_STEP,
    );
  }
  if (key === 'Home') {
    return MIN_DESKTOP_WIDTH;
  }
  if (key === 'End') {
    return MAX_DESKTOP_WIDTH;
  }
  return null;
}
