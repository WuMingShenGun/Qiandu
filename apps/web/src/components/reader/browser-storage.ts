interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function getStorage(): StorageLike | null {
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
