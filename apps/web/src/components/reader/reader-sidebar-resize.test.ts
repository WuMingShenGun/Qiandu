import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DESKTOP_WIDTH,
  DEFAULT_DRAWER_HEIGHT_DVH,
  MAX_DESKTOP_WIDTH,
  MAX_DRAWER_HEIGHT_DVH,
  MIN_DESKTOP_WIDTH,
  MIN_DRAWER_HEIGHT_DVH,
  computeKeyboardSidebarResize,
  readDesktopWidth,
  readDrawerHeight,
  resetSidebarSizeMemoryForTests,
  writeDesktopWidth,
  writeDrawerHeight,
} from './reader-sidebar-resize.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

describe('ReaderSidebar resize and persistence helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetSidebarSizeMemoryForTests();
  });

  it('persists desktop width globally with clamping and safe fallback on corrupt storage', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(readDesktopWidth()).toBe(DEFAULT_DESKTOP_WIDTH);
    expect(writeDesktopWidth(412)).toBe(412);
    expect(readDesktopWidth()).toBe(412);
    expect(writeDesktopWidth(999)).toBe(MAX_DESKTOP_WIDTH);
    expect(readDesktopWidth()).toBe(MAX_DESKTOP_WIDTH);
    expect(writeDesktopWidth(120)).toBe(MIN_DESKTOP_WIDTH);
    expect(readDesktopWidth()).toBe(MIN_DESKTOP_WIDTH);

    storage.data.set('qiandu:reader-sidebar-width:v1', '640');
    expect(readDesktopWidth()).toBe(MAX_DESKTOP_WIDTH);
    storage.data.set('qiandu:reader-sidebar-width:v1', '100');
    expect(readDesktopWidth()).toBe(MIN_DESKTOP_WIDTH);
    storage.data.set('qiandu:reader-sidebar-width:v1', 'not-a-number');
    expect(readDesktopWidth()).toBe(DEFAULT_DESKTOP_WIDTH);
    storage.data.set('qiandu:reader-sidebar-width:v1', 'NaN');
    expect(readDesktopWidth()).toBe(DEFAULT_DESKTOP_WIDTH);
  });

  it('persists mobile drawer height globally with clamping and fractional precision', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(readDrawerHeight()).toBe(DEFAULT_DRAWER_HEIGHT_DVH);
    expect(writeDrawerHeight(150)).toBe(MAX_DRAWER_HEIGHT_DVH);
    expect(readDrawerHeight()).toBe(MAX_DRAWER_HEIGHT_DVH);
    expect(writeDrawerHeight(8)).toBe(MIN_DRAWER_HEIGHT_DVH);
    expect(readDrawerHeight()).toBe(MIN_DRAWER_HEIGHT_DVH);
    expect(writeDrawerHeight(62.5)).toBe(62.5);
    expect(readDrawerHeight()).toBe(62.5);

    storage.data.set('qiandu:reader-sidebar-drawer-height:v1', '120');
    expect(readDrawerHeight()).toBe(MAX_DRAWER_HEIGHT_DVH);
    storage.data.set('qiandu:reader-sidebar-drawer-height:v1', 'garbage');
    expect(readDrawerHeight()).toBe(DEFAULT_DRAWER_HEIGHT_DVH);
  });

  it('degrades silently to in-memory state when localStorage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });

    expect(readDesktopWidth()).toBe(DEFAULT_DESKTOP_WIDTH);
    expect(writeDesktopWidth(420)).toBe(420);
    expect(readDesktopWidth()).toBe(420);

    expect(readDrawerHeight()).toBe(DEFAULT_DRAWER_HEIGHT_DVH);
    expect(writeDrawerHeight(70)).toBe(70);
    expect(readDrawerHeight()).toBe(70);
  });
  it('resizes desktop right-docked sidebar via ArrowLeft/ArrowRight and Home/End within bounds', () => {
    // ArrowLeft expands a right-docked sidebar wider; ArrowRight shrinks it.
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowLeft',
        isNarrow: false,
        currentSize: DEFAULT_DESKTOP_WIDTH,
      }),
    ).toBe(DEFAULT_DESKTOP_WIDTH + 20);

    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowRight',
        isNarrow: false,
        currentSize: DEFAULT_DESKTOP_WIDTH,
      }),
    ).toBe(DEFAULT_DESKTOP_WIDTH - 20);

    // Clamping at min/max
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowLeft',
        isNarrow: false,
        currentSize: MAX_DESKTOP_WIDTH,
      }),
    ).toBe(MAX_DESKTOP_WIDTH);
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowRight',
        isNarrow: false,
        currentSize: MIN_DESKTOP_WIDTH,
      }),
    ).toBe(MIN_DESKTOP_WIDTH);

    expect(
      computeKeyboardSidebarResize({
        key: 'Home',
        isNarrow: false,
        currentSize: DEFAULT_DESKTOP_WIDTH,
      }),
    ).toBe(MIN_DESKTOP_WIDTH);
    expect(
      computeKeyboardSidebarResize({
        key: 'End',
        isNarrow: false,
        currentSize: DEFAULT_DESKTOP_WIDTH,
      }),
    ).toBe(MAX_DESKTOP_WIDTH);

    // Vertical arrows are ignored on desktop vertical separator
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowUp',
        isNarrow: false,
        currentSize: DEFAULT_DESKTOP_WIDTH,
      }),
    ).toBeNull();
  });

  it('resizes narrow bottom drawer via ArrowUp/ArrowDown and Home/End within bounds', () => {
    // ArrowUp grows the bottom drawer taller; ArrowDown shrinks it.
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowUp',
        isNarrow: true,
        currentSize: DEFAULT_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(DEFAULT_DRAWER_HEIGHT_DVH + 5);

    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowDown',
        isNarrow: true,
        currentSize: DEFAULT_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(DEFAULT_DRAWER_HEIGHT_DVH - 5);

    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowUp',
        isNarrow: true,
        currentSize: MAX_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(MAX_DRAWER_HEIGHT_DVH);
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowDown',
        isNarrow: true,
        currentSize: MIN_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(MIN_DRAWER_HEIGHT_DVH);

    expect(
      computeKeyboardSidebarResize({
        key: 'Home',
        isNarrow: true,
        currentSize: DEFAULT_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(MIN_DRAWER_HEIGHT_DVH);
    expect(
      computeKeyboardSidebarResize({
        key: 'End',
        isNarrow: true,
        currentSize: DEFAULT_DRAWER_HEIGHT_DVH,
      }),
    ).toBe(MAX_DRAWER_HEIGHT_DVH);

    // Horizontal arrows are ignored on narrow horizontal separator
    expect(
      computeKeyboardSidebarResize({
        key: 'ArrowLeft',
        isNarrow: true,
        currentSize: DEFAULT_DRAWER_HEIGHT_DVH,
      }),
    ).toBeNull();
  });
});
