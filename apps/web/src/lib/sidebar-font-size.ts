import { useSyncExternalStore } from 'react';

type SidebarFontSize = 'sm' | 'md' | 'lg' | 'xl';

export interface SidebarFontSizeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SidebarFontSizeTargetLike {
  readonly dataset: {
    sidebarFontSize?: string;
  };
}

interface SidebarFontSizeControllerOptions {
  readonly storage?: SidebarFontSizeStorageLike | null;
  readonly target?: SidebarFontSizeTargetLike | null;
}

export const SIDEBAR_FONT_SIZE_STORAGE_KEY = 'qiandu:sidebar-font-size:v1';

export const SIDEBAR_FONT_SIZE_ORDER: readonly SidebarFontSize[] = [
  'sm',
  'md',
  'lg',
  'xl',
];

export const SIDEBAR_FONT_SIZE_LABELS: Readonly<
  Record<SidebarFontSize, string>
> = {
  sm: '小',
  md: '标准',
  lg: '大',
  xl: '特大',
};

function isSidebarFontSize(value: unknown): value is SidebarFontSize {
  return value === 'sm' || value === 'md' || value === 'lg' || value === 'xl';
}

function getBrowserStorage(): SidebarFontSizeStorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : null;
  } catch {
    return null;
  }
}

function getBrowserTarget(): SidebarFontSizeTargetLike | null {
  if (typeof document !== 'undefined' && document.documentElement) {
    return document.documentElement;
  }
  return null;
}

function readInitialSize(storage: SidebarFontSizeStorageLike | null) {
  if (!storage) {
    return 'md';
  }
  try {
    const stored = storage.getItem(SIDEBAR_FONT_SIZE_STORAGE_KEY);
    return isSidebarFontSize(stored) ? stored : 'md';
  } catch {
    return 'md';
  }
}

export function createSidebarFontSizeController(
  options?: SidebarFontSizeControllerOptions,
) {
  const storage =
    options && 'storage' in options
      ? (options.storage ?? null)
      : getBrowserStorage();
  const target =
    options && 'target' in options
      ? (options.target ?? null)
      : getBrowserTarget();

  let state: SidebarFontSize = readInitialSize(storage);
  const listeners = new Set<(next: SidebarFontSize) => void>();

  function writeDataset(next: SidebarFontSize): void {
    if (!target) {
      return;
    }
    target.dataset.sidebarFontSize = next;
  }

  function persist(next: SidebarFontSize): void {
    if (!storage) {
      return;
    }
    try {
      storage.setItem(SIDEBAR_FONT_SIZE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota or private-browsing write failures.
    }
  }

  function commit(next: SidebarFontSize): SidebarFontSize {
    const unchanged = next === state;
    if (!unchanged) {
      state = next;
    }
    writeDataset(state);
    persist(state);
    if (!unchanged) {
      for (const listener of listeners) {
        listener(state);
      }
    }
    return state;
  }

  function setSize(size: SidebarFontSize): SidebarFontSize {
    if (!isSidebarFontSize(size)) {
      return state;
    }
    return commit(size);
  }

  function step(direction: -1 | 1): SidebarFontSize {
    const index = SIDEBAR_FONT_SIZE_ORDER.indexOf(state);
    const nextIndex = Math.min(
      SIDEBAR_FONT_SIZE_ORDER.length - 1,
      Math.max(0, index + direction),
    );
    return commit(SIDEBAR_FONT_SIZE_ORDER[nextIndex]!);
  }

  return {
    getState(): SidebarFontSize {
      return state;
    },

    apply(): SidebarFontSize {
      writeDataset(state);
      return state;
    },

    setSize,

    decrease(): SidebarFontSize {
      return step(-1);
    },

    increase(): SidebarFontSize {
      return step(1);
    },

    subscribe(listener: (next: SidebarFontSize) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const sidebarFontSizeController = createSidebarFontSizeController();

export function useSidebarFontSize() {
  const size = useSyncExternalStore(
    (onStoreChange) =>
      sidebarFontSizeController.subscribe(() => onStoreChange()),
    () => sidebarFontSizeController.getState(),
    () => sidebarFontSizeController.getState(),
  );

  return {
    size,
    label: SIDEBAR_FONT_SIZE_LABELS[size],
    canDecrease: size !== 'sm',
    canIncrease: size !== 'xl',
    setSize: sidebarFontSizeController.setSize,
    decrease: sidebarFontSizeController.decrease,
    increase: sidebarFontSizeController.increase,
  };
}
