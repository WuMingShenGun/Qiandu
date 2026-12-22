import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_FONT_SIZE_LABELS,
  SIDEBAR_FONT_SIZE_ORDER,
  SIDEBAR_FONT_SIZE_STORAGE_KEY,
  createSidebarFontSizeController,
  type SidebarFontSizeStorageLike,
  type SidebarFontSizeTargetLike,
} from './sidebar-font-size.ts';

function createMemoryStorage(
  initial: Record<string, string> = {},
): SidebarFontSizeStorageLike & {
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };
}

function createThrowingStorage(): SidebarFontSizeStorageLike {
  return {
    getItem() {
      throw new Error('storage blocked');
    },
    setItem() {
      throw new Error('storage quota exceeded');
    },
  };
}

describe('sidebar font size controller', () => {
  it('defaults to the md tier and writes the dataset attribute on apply', () => {
    const storage = createMemoryStorage();
    const target: SidebarFontSizeTargetLike = { dataset: {} };
    const controller = createSidebarFontSizeController({ storage, target });

    expect(controller.getState()).toBe('md');
    expect(target.dataset.sidebarFontSize).toBeUndefined();

    controller.apply();
    expect(target.dataset.sidebarFontSize).toBe('md');
    expect(storage.values.get(SIDEBAR_FONT_SIZE_STORAGE_KEY)).toBeUndefined();
  });

  it('steps through the four tiers and clamps at both boundaries', () => {
    const storage = createMemoryStorage();
    const target: SidebarFontSizeTargetLike = { dataset: {} };
    const controller = createSidebarFontSizeController({ storage, target });

    expect(controller.decrease()).toBe('sm');
    expect(target.dataset.sidebarFontSize).toBe('sm');
    expect(storage.values.get(SIDEBAR_FONT_SIZE_STORAGE_KEY)).toBe('sm');
    expect(controller.decrease()).toBe('sm');
    expect(controller.getState()).toBe('sm');

    expect(controller.increase()).toBe('md');
    expect(controller.increase()).toBe('lg');
    expect(controller.increase()).toBe('xl');
    expect(storage.values.get(SIDEBAR_FONT_SIZE_STORAGE_KEY)).toBe('xl');
    expect(controller.increase()).toBe('xl');
    expect(controller.getState()).toBe('xl');
    expect(SIDEBAR_FONT_SIZE_ORDER).toEqual(['sm', 'md', 'lg', 'xl']);
    expect(SIDEBAR_FONT_SIZE_LABELS).toEqual({
      sm: '小',
      md: '标准',
      lg: '大',
      xl: '特大',
    });
  });

  it('restores a persisted tier and falls back to md for invalid values', () => {
    const restored = createSidebarFontSizeController({
      storage: createMemoryStorage({
        [SIDEBAR_FONT_SIZE_STORAGE_KEY]: 'xl',
      }),
      target: { dataset: {} },
    });
    expect(restored.getState()).toBe('xl');

    const invalid = createSidebarFontSizeController({
      storage: createMemoryStorage({
        [SIDEBAR_FONT_SIZE_STORAGE_KEY]: 'huge',
      }),
      target: { dataset: {} },
    });
    expect(invalid.getState()).toBe('md');
  });

  it('survives storage read and write failures without throwing', () => {
    const target: SidebarFontSizeTargetLike = { dataset: {} };
    const controller = createSidebarFontSizeController({
      storage: createThrowingStorage(),
      target,
    });
    expect(controller.getState()).toBe('md');
    expect(() => controller.apply()).not.toThrow();
    expect(target.dataset.sidebarFontSize).toBe('md');
    expect(() => controller.increase()).not.toThrow();
    expect(controller.getState()).toBe('lg');
    expect(target.dataset.sidebarFontSize).toBe('lg');
  });

  it('notifies subscribers on tier changes and syncs all subscribed consumers', () => {
    const storage = createMemoryStorage();
    const target: SidebarFontSizeTargetLike = { dataset: {} };
    const controller = createSidebarFontSizeController({ storage, target });
    const sidebarObserved: string[] = [];
    const drawerObserved: string[] = [];
    const unsubscribeSidebar = controller.subscribe((next) => {
      sidebarObserved.push(next);
    });
    const unsubscribeDrawer = controller.subscribe((next) => {
      drawerObserved.push(next);
    });

    controller.apply();
    expect(sidebarObserved).toEqual([]);
    expect(drawerObserved).toEqual([]);

    controller.increase();
    controller.decrease();
    controller.decrease();
    controller.decrease();
    expect(sidebarObserved).toEqual(['lg', 'md', 'sm']);
    expect(drawerObserved).toEqual(sidebarObserved);

    unsubscribeSidebar();
    controller.increase();
    expect(sidebarObserved).toEqual(['lg', 'md', 'sm']);
    expect(drawerObserved).toEqual(['lg', 'md', 'sm', 'md']);
    unsubscribeDrawer();
  });

  it('supports direct setSize calls and ignores invalid runtime values', () => {
    const storage = createMemoryStorage();
    const target: SidebarFontSizeTargetLike = { dataset: {} };
    const controller = createSidebarFontSizeController({ storage, target });

    expect(controller.setSize('lg')).toBe('lg');
    expect(target.dataset.sidebarFontSize).toBe('lg');
    expect(storage.values.get(SIDEBAR_FONT_SIZE_STORAGE_KEY)).toBe('lg');

    const observed: string[] = [];
    controller.subscribe((next) => observed.push(next));
    controller.setSize('xl');
    controller.setSize('xl');
    expect(observed).toEqual(['xl']);
    expect(controller.setSize('gigantic' as unknown as 'md')).toBe('xl');
  });
});
