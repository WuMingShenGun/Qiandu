import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DESKTOP_WIDTH,
  DEFAULT_DRAWER_HEIGHT_DVH,
  MAX_DESKTOP_WIDTH,
  MAX_DRAWER_HEIGHT_DVH,
  MIN_DESKTOP_WIDTH,
  MIN_DRAWER_HEIGHT_DVH,
  computeKeyboardSidebarResize,
  drawerHeightForBook,
  rememberDrawerHeight,
} from './reader-sidebar-resize.ts';

describe('ReaderSidebar keyboard resize helpers', () => {
  it('remembers the dragged height within this book, with an independent 45dvh default', () => {
    expect(drawerHeightForBook('first')).toBe(45);
    expect(rememberDrawerHeight('first', 150)).toBe(96);
    expect(drawerHeightForBook('first')).toBe(96);
    expect(drawerHeightForBook('second')).toBe(45);
    expect(rememberDrawerHeight('second', 8)).toBe(30);
    rememberDrawerHeight('first', 62.5);
    expect(drawerHeightForBook('first')).toBe(62.5);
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
