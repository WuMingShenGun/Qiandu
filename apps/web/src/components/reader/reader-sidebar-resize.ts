export const DEFAULT_DESKTOP_WIDTH = 344;
export const MIN_DESKTOP_WIDTH = 280;
export const MAX_DESKTOP_WIDTH = 480;
const DESKTOP_KEYBOARD_RESIZE_STEP = 20;

export const DEFAULT_DRAWER_HEIGHT_DVH = 45;
export const MIN_DRAWER_HEIGHT_DVH = 30;
export const MAX_DRAWER_HEIGHT_DVH = 96;
const DRAWER_KEYBOARD_RESIZE_STEP = 5;

const drawerHeights = new Map<string, number>();

export function drawerHeightForBook(bookId: string) {
  return drawerHeights.get(bookId) ?? DEFAULT_DRAWER_HEIGHT_DVH;
}

export function rememberDrawerHeight(bookId: string, height: number) {
  const next = Math.min(
    MAX_DRAWER_HEIGHT_DVH,
    Math.max(MIN_DRAWER_HEIGHT_DVH, height),
  );
  drawerHeights.set(bookId, next);
  return next;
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
