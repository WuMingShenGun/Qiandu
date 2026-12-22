import { describe, expect, it } from 'vitest';
import {
  DARK_PDF_DIM_STORAGE_KEY,
  THEME_PREFERENCE_LABELS,
  THEME_STORAGE_KEY,
  createThemeController,
  describeThemePreference,
  nextThemePreference,
  type ThemeMediaQueryChangeEvent,
  type ThemeMediaQueryListLike,
  type ThemeStorageLike,
  type ThemeTargetLike,
} from './theme.ts';

function createMemoryStorage(
  initial: Record<string, string> = {},
): ThemeStorageLike & { readonly values: Map<string, string> } {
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

function createThrowingStorage(): ThemeStorageLike {
  return {
    getItem() {
      throw new Error('storage blocked');
    },
    setItem() {
      throw new Error('storage quota exceeded');
    },
  };
}

function createFakeMediaQuery(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<(event: ThemeMediaQueryChangeEvent) => void>();
  let addEventListenerCalls = 0;
  let removeEventListenerCalls = 0;
  return {
    get matches() {
      return matches;
    },
    get listeners() {
      return [...listeners];
    },
    get addEventListenerCalls() {
      return addEventListenerCalls;
    },
    get removeEventListenerCalls() {
      return removeEventListenerCalls;
    },
    addEventListener(
      type: 'change',
      listener: (event: ThemeMediaQueryChangeEvent) => void,
    ) {
      if (type !== 'change') return;
      addEventListenerCalls += 1;
      listeners.add(listener);
    },
    removeEventListener(
      type: 'change',
      listener: (event: ThemeMediaQueryChangeEvent) => void,
    ) {
      if (type !== 'change') return;
      removeEventListenerCalls += 1;
      listeners.delete(listener);
    },
    setMatches(next: boolean, emit = true) {
      matches = next;
      if (!emit) return;
      for (const listener of [...listeners]) {
        listener({ matches: next });
      }
    },
  } satisfies ThemeMediaQueryListLike & {
    readonly listeners: readonly ((
      event: ThemeMediaQueryChangeEvent,
    ) => void)[];
    readonly addEventListenerCalls: number;
    readonly removeEventListenerCalls: number;
    setMatches(next: boolean, emit?: boolean): void;
  };
}

function createLegacyMediaQuery(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<(event: ThemeMediaQueryChangeEvent) => void>();
  let addListenerCalls = 0;
  let removeListenerCalls = 0;
  return {
    get matches() {
      return matches;
    },
    get listeners() {
      return [...listeners];
    },
    get addListenerCalls() {
      return addListenerCalls;
    },
    get removeListenerCalls() {
      return removeListenerCalls;
    },
    addListener(listener: (event: ThemeMediaQueryChangeEvent) => void) {
      addListenerCalls += 1;
      listeners.add(listener);
    },
    removeListener(listener: (event: ThemeMediaQueryChangeEvent) => void) {
      removeListenerCalls += 1;
      listeners.delete(listener);
    },
    setMatches(next: boolean) {
      matches = next;
      for (const listener of [...listeners]) {
        listener({ matches: next });
      }
    },
  } satisfies ThemeMediaQueryListLike & {
    readonly listeners: readonly ((
      event: ThemeMediaQueryChangeEvent,
    ) => void)[];
    readonly addListenerCalls: number;
    readonly removeListenerCalls: number;
    setMatches(next: boolean): void;
  };
}

describe('theme controller', () => {
  it('defaults to system preference, resolves from prefers-color-scheme, and writes dataset attributes', () => {
    const storage = createMemoryStorage();
    const darkMedia = createFakeMediaQuery(true);
    const target: ThemeTargetLike = { dataset: {} };
    const controller = createThemeController({
      storage,
      target,
      mediaQuery: darkMedia,
    });

    expect(controller.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'dark',
      darkPdfDim: false,
    });

    controller.apply();
    expect(target.dataset.theme).toBe('dark');
    expect(target.dataset.dim).toBe('false');
    expect(storage.values.get(THEME_STORAGE_KEY)).toBeUndefined();

    const lightController = createThemeController({
      storage: createMemoryStorage(),
      target: { dataset: {} },
      mediaQuery: createFakeMediaQuery(false),
    });
    expect(lightController.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'light',
      darkPdfDim: false,
    });
  });

  it('preserves legacy persisted light and dark preferences as explicit overrides', () => {
    const darkStorage = createMemoryStorage({
      [THEME_STORAGE_KEY]: 'dark',
      [DARK_PDF_DIM_STORAGE_KEY]: 'true',
    });
    const darkTarget: ThemeTargetLike = { dataset: {} };
    const darkController = createThemeController({
      storage: darkStorage,
      target: darkTarget,
      mediaQuery: createFakeMediaQuery(false),
    });
    expect(darkController.getState()).toEqual({
      preference: 'dark',
      resolvedTheme: 'dark',
      darkPdfDim: true,
    });
    darkController.apply();
    expect(darkTarget.dataset.theme).toBe('dark');
    expect(darkTarget.dataset.dim).toBe('true');

    const lightController = createThemeController({
      storage: createMemoryStorage({ [THEME_STORAGE_KEY]: 'light' }),
      target: { dataset: {} },
      mediaQuery: createFakeMediaQuery(true),
    });
    expect(lightController.getState()).toEqual({
      preference: 'light',
      resolvedTheme: 'light',
      darkPdfDim: false,
    });
  });

  it('falls back to system defaults when storage values are corrupt or storage throws', () => {
    const corrupt = createThemeController({
      storage: createMemoryStorage({
        [THEME_STORAGE_KEY]: 'sepia-invalid',
        [DARK_PDF_DIM_STORAGE_KEY]: 'maybe',
      }),
      target: { dataset: {} },
      mediaQuery: createFakeMediaQuery(true),
    });
    expect(corrupt.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'dark',
      darkPdfDim: false,
    });

    const throwingTarget: ThemeTargetLike = { dataset: {} };
    const throwing = createThemeController({
      storage: createThrowingStorage(),
      target: throwingTarget,
      mediaQuery: createFakeMediaQuery(false),
    });
    expect(throwing.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'light',
      darkPdfDim: false,
    });
    expect(() => throwing.apply()).not.toThrow();
    expect(throwingTarget.dataset.theme).toBe('light');
    expect(() => throwing.toggleTheme()).not.toThrow();
    expect(throwingTarget.dataset.theme).toBe('light');
  });

  it('cycles system -> light -> dark -> system and persists each explicit preference', () => {
    const storage = createMemoryStorage();
    const target: ThemeTargetLike = { dataset: {} };
    const media = createFakeMediaQuery(false);
    const controller = createThemeController({
      storage,
      target,
      mediaQuery: media,
    });
    const observed: Array<{
      preference: string;
      resolvedTheme: string;
      darkPdfDim: boolean;
    }> = [];
    const unsubscribe = controller.subscribe((state) => {
      observed.push({ ...state });
    });

    controller.toggleTheme();
    expect(controller.getState()).toEqual({
      preference: 'light',
      resolvedTheme: 'light',
      darkPdfDim: false,
    });
    expect(target.dataset.theme).toBe('light');
    expect(storage.values.get(THEME_STORAGE_KEY)).toBe('light');

    controller.toggleTheme();
    expect(controller.getState()).toEqual({
      preference: 'dark',
      resolvedTheme: 'dark',
      darkPdfDim: false,
    });
    expect(target.dataset.theme).toBe('dark');
    expect(storage.values.get(THEME_STORAGE_KEY)).toBe('dark');

    controller.toggleTheme();
    expect(controller.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'light',
      darkPdfDim: false,
    });
    expect(target.dataset.theme).toBe('light');
    expect(storage.values.get(THEME_STORAGE_KEY)).toBe('system');

    unsubscribe();
    controller.setPreference('dark');
    expect(observed).toEqual([
      { preference: 'light', resolvedTheme: 'light', darkPdfDim: false },
      { preference: 'dark', resolvedTheme: 'dark', darkPdfDim: false },
      { preference: 'system', resolvedTheme: 'light', darkPdfDim: false },
    ]);
  });

  it('subscribes to live system appearance changes only while preference is system', () => {
    const storage = createMemoryStorage();
    const target: ThemeTargetLike = { dataset: {} };
    const media = createFakeMediaQuery(false);
    const controller = createThemeController({
      storage,
      target,
      mediaQuery: media,
    });
    controller.apply();
    expect(media.addEventListenerCalls).toBe(1);
    expect(media.listeners).toHaveLength(1);

    const observed: string[] = [];
    const unsubscribe = controller.subscribe((state) => {
      observed.push(state.resolvedTheme);
    });

    media.setMatches(true);
    expect(controller.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'dark',
      darkPdfDim: false,
    });
    expect(target.dataset.theme).toBe('dark');
    expect(storage.values.get(THEME_STORAGE_KEY)).not.toBe('dark');

    controller.setDarkPdfDim(true);
    expect(target.dataset.dim).toBe('true');
    expect(storage.values.get(DARK_PDF_DIM_STORAGE_KEY)).toBe('true');

    media.setMatches(false);
    expect(controller.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'light',
      darkPdfDim: true,
    });
    expect(target.dataset.theme).toBe('light');
    expect(target.dataset.dim).toBe('false');
    expect(observed).toEqual(['dark', 'dark', 'light']);

    media.setMatches(true);
    expect(target.dataset.dim).toBe('true');

    controller.setPreference('light');
    expect(media.removeEventListenerCalls).toBe(1);
    expect(media.listeners).toHaveLength(0);
    expect(controller.getState()).toEqual({
      preference: 'light',
      resolvedTheme: 'light',
      darkPdfDim: true,
    });
    expect(target.dataset.dim).toBe('false');
    expect(storage.values.get(THEME_STORAGE_KEY)).toBe('light');
    expect(observed).toEqual(['dark', 'dark', 'light', 'dark', 'light']);

    media.setMatches(false);
    media.setMatches(true);
    expect(controller.getState().resolvedTheme).toBe('light');
    expect(observed).toEqual(['dark', 'dark', 'light', 'dark', 'light']);

    controller.setPreference('system');
    expect(media.addEventListenerCalls).toBe(2);
    expect(media.listeners).toHaveLength(1);
    expect(controller.getState()).toEqual({
      preference: 'system',
      resolvedTheme: 'dark',
      darkPdfDim: true,
    });
    expect(target.dataset.dim).toBe('true');
    unsubscribe();
  });

  it('supports legacy addListener/removeListener media query mocks', () => {
    const media = createLegacyMediaQuery(false);
    const target: ThemeTargetLike = { dataset: {} };
    const controller = createThemeController({
      storage: createMemoryStorage(),
      target,
      mediaQuery: media,
    });
    expect(media.addListenerCalls).toBe(1);
    media.setMatches(true);
    expect(controller.getState().resolvedTheme).toBe('dark');
    expect(target.dataset.theme).toBe('dark');

    controller.setPreference('dark');
    expect(media.removeListenerCalls).toBe(1);
    expect(media.listeners).toHaveLength(0);
    media.setMatches(false);
    expect(controller.getState().resolvedTheme).toBe('dark');

    controller.setPreference('system');
    expect(media.addListenerCalls).toBe(2);
    expect(controller.getState().resolvedTheme).toBe('light');
  });

  it('ties darkPdfDim dataset effectiveness to resolved dark theme', () => {
    const target: ThemeTargetLike = { dataset: {} };
    const media = createFakeMediaQuery(true);
    const storage = createMemoryStorage();
    const controller = createThemeController({
      storage,
      target,
      mediaQuery: media,
    });

    controller.toggleDarkPdfDim();
    expect(controller.getState().darkPdfDim).toBe(true);
    expect(target.dataset.dim).toBe('true');
    expect(storage.values.get(DARK_PDF_DIM_STORAGE_KEY)).toBe('true');

    controller.setPreference('light');
    expect(target.dataset.theme).toBe('light');
    expect(target.dataset.dim).toBe('false');
    expect(controller.getState().darkPdfDim).toBe(true);

    controller.setPreference('dark');
    expect(target.dataset.dim).toBe('true');

    controller.setDarkPdfDim(false);
    expect(target.dataset.dim).toBe('false');
    expect(storage.values.get(DARK_PDF_DIM_STORAGE_KEY)).toBe('false');
  });

  it('exposes preference ordering and descriptive labels for controls', () => {
    expect(THEME_PREFERENCE_LABELS).toEqual({
      system: '跟随系统',
      light: '浅色',
      dark: '深色',
    });
    expect(nextThemePreference('system')).toBe('light');
    expect(nextThemePreference('light')).toBe('dark');
    expect(nextThemePreference('dark')).toBe('system');
    expect(describeThemePreference('system', 'dark')).toBe(
      '跟随系统（当前深色）',
    );
    expect(describeThemePreference('system', 'light')).toBe(
      '跟随系统（当前浅色）',
    );
    expect(describeThemePreference('light', 'light')).toBe('浅色');
    expect(describeThemePreference('dark', 'dark')).toBe('深色');
  });
});
