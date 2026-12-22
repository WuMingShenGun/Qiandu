import { useSyncExternalStore } from 'react';

type ThemeMode = 'light' | 'dark';
export type ThemePreference = 'system' | 'light' | 'dark';

interface ThemeState {
  readonly preference: ThemePreference;
  readonly resolvedTheme: ThemeMode;
  readonly darkPdfDim: boolean;
}

export interface ThemeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeTargetLike {
  readonly dataset: {
    theme?: string;
    dim?: string;
  };
}

export interface ThemeMediaQueryChangeEvent {
  readonly matches: boolean;
}

export interface ThemeMediaQueryListLike {
  readonly matches: boolean;
  addEventListener?(
    type: 'change',
    listener: (event: ThemeMediaQueryChangeEvent) => void,
  ): void;
  removeEventListener?(
    type: 'change',
    listener: (event: ThemeMediaQueryChangeEvent) => void,
  ): void;
  addListener?(listener: (event: ThemeMediaQueryChangeEvent) => void): void;
  removeListener?(listener: (event: ThemeMediaQueryChangeEvent) => void): void;
}

interface ThemeControllerOptions {
  readonly storage?: ThemeStorageLike | null;
  readonly target?: ThemeTargetLike | null;
  readonly mediaQuery?: ThemeMediaQueryListLike | null;
}

export const THEME_STORAGE_KEY = 'qiandu:theme:v1';
export const DARK_PDF_DIM_STORAGE_KEY = 'qiandu:dark-pdf-dim:v1';

export const THEME_PREFERENCE_LABELS: Readonly<
  Record<ThemePreference, string>
> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

export const THEME_RESOLVED_LABELS: Readonly<Record<ThemeMode, string>> = {
  light: '浅色',
  dark: '深色',
};

export const THEME_PREFERENCE_ORDER: readonly ThemePreference[] = [
  'system',
  'light',
  'dark',
];

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function nextThemePreference(
  preference: ThemePreference,
): ThemePreference {
  if (preference === 'system') {
    return 'light';
  }
  if (preference === 'light') {
    return 'dark';
  }
  return 'system';
}

export function describeThemePreference(
  preference: ThemePreference,
  resolvedTheme: ThemeMode,
): string {
  return preference === 'system'
    ? `${THEME_PREFERENCE_LABELS.system}（当前${THEME_RESOLVED_LABELS[resolvedTheme]}）`
    : THEME_PREFERENCE_LABELS[preference];
}

function getBrowserStorage(): ThemeStorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : null;
  } catch {
    return null;
  }
}

function getBrowserTarget(): ThemeTargetLike | null {
  if (typeof document !== 'undefined' && document.documentElement) {
    return document.documentElement;
  }
  return null;
}

function getBrowserMediaQuery(): ThemeMediaQueryListLike | null {
  try {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return null;
    }
    return window.matchMedia('(prefers-color-scheme: dark)');
  } catch {
    return null;
  }
}

function readMediaMatches(mediaQuery: ThemeMediaQueryListLike | null): boolean {
  if (!mediaQuery) {
    return false;
  }
  try {
    return Boolean(mediaQuery.matches);
  } catch {
    return false;
  }
}

function resolveThemeMode(
  preference: ThemePreference,
  mediaQuery: ThemeMediaQueryListLike | null,
): ThemeMode {
  if (preference === 'light' || preference === 'dark') {
    return preference;
  }
  return readMediaMatches(mediaQuery) ? 'dark' : 'light';
}

function readInitialState(
  storage: ThemeStorageLike | null,
  mediaQuery: ThemeMediaQueryListLike | null,
): ThemeState {
  let preference: ThemePreference = 'system';
  let darkPdfDim = false;
  if (storage) {
    try {
      const rawTheme = storage.getItem(THEME_STORAGE_KEY);
      if (isThemePreference(rawTheme)) {
        preference = rawTheme;
      }
      darkPdfDim = storage.getItem(DARK_PDF_DIM_STORAGE_KEY) === 'true';
    } catch {
      preference = 'system';
      darkPdfDim = false;
    }
  }
  return {
    preference,
    resolvedTheme: resolveThemeMode(preference, mediaQuery),
    darkPdfDim,
  };
}

export function createThemeController(options?: ThemeControllerOptions) {
  const storage =
    options && 'storage' in options
      ? (options.storage ?? null)
      : getBrowserStorage();
  const target =
    options && 'target' in options
      ? (options.target ?? null)
      : getBrowserTarget();
  const mediaQuery =
    options && 'mediaQuery' in options
      ? (options.mediaQuery ?? null)
      : getBrowserMediaQuery();

  let state: ThemeState = readInitialState(storage, mediaQuery);
  const listeners = new Set<(next: ThemeState) => void>();
  let mediaAttached = false;
  let detachMediaListener: (() => void) | null = null;

  function writeDataset(next: ThemeState): void {
    if (!target) {
      return;
    }
    target.dataset.theme = next.resolvedTheme;
    target.dataset.dim =
      next.darkPdfDim && next.resolvedTheme === 'dark' ? 'true' : 'false';
  }

  function persist(next: ThemeState): void {
    if (!storage) {
      return;
    }
    try {
      storage.setItem(THEME_STORAGE_KEY, next.preference);
      storage.setItem(DARK_PDF_DIM_STORAGE_KEY, String(next.darkPdfDim));
    } catch {
      // Ignore storage quota or private-browsing write failures.
    }
  }

  function handleMediaChange(event?: ThemeMediaQueryChangeEvent): void {
    if (state.preference !== 'system') {
      return;
    }
    const matches =
      typeof event?.matches === 'boolean'
        ? event.matches
        : readMediaMatches(mediaQuery);
    const resolvedTheme: ThemeMode = matches ? 'dark' : 'light';
    if (resolvedTheme === state.resolvedTheme) {
      return;
    }
    state = { ...state, resolvedTheme };
    writeDataset(state);
    for (const listener of listeners) {
      listener(state);
    }
  }

  function syncMediaListener(): void {
    const shouldListen = state.preference === 'system';
    if (shouldListen && !mediaAttached && mediaQuery) {
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', handleMediaChange);
        detachMediaListener = () => {
          mediaQuery.removeEventListener?.('change', handleMediaChange);
        };
        mediaAttached = true;
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(handleMediaChange);
        detachMediaListener = () => {
          mediaQuery.removeListener?.(handleMediaChange);
        };
        mediaAttached = true;
      }
    } else if (!shouldListen && mediaAttached) {
      detachMediaListener?.();
      detachMediaListener = null;
      mediaAttached = false;
    }
  }

  function commit(next: ThemeState): ThemeState {
    const unchanged =
      next.preference === state.preference &&
      next.resolvedTheme === state.resolvedTheme &&
      next.darkPdfDim === state.darkPdfDim;
    if (!unchanged) {
      state = next;
    }
    writeDataset(state);
    persist(state);
    syncMediaListener();
    if (!unchanged) {
      for (const listener of listeners) {
        listener(state);
      }
    }
    return state;
  }

  function setPreference(preference: ThemePreference): ThemeState {
    return commit({
      preference,
      resolvedTheme: resolveThemeMode(preference, mediaQuery),
      darkPdfDim: state.darkPdfDim,
    });
  }

  function toggleTheme(): ThemeState {
    return setPreference(nextThemePreference(state.preference));
  }

  function setDarkPdfDim(darkPdfDim: boolean): ThemeState {
    return commit({ ...state, darkPdfDim });
  }

  function toggleDarkPdfDim(): ThemeState {
    return setDarkPdfDim(!state.darkPdfDim);
  }

  syncMediaListener();

  return {
    getState(): ThemeState {
      return state;
    },

    apply(): ThemeState {
      syncMediaListener();
      writeDataset(state);
      return state;
    },

    setPreference,

    toggleTheme,

    setDarkPdfDim,

    toggleDarkPdfDim,

    subscribe(listener: (next: ThemeState) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const themeController = createThemeController();

export function useTheme() {
  const snapshot = useSyncExternalStore(
    (onStoreChange) => themeController.subscribe(() => onStoreChange()),
    () => themeController.getState(),
    () => themeController.getState(),
  );

  return {
    ...snapshot,
    setPreference: themeController.setPreference,
    toggleTheme: themeController.toggleTheme,
    setDarkPdfDim: themeController.setDarkPdfDim,
    toggleDarkPdfDim: themeController.toggleDarkPdfDim,
  };
}
