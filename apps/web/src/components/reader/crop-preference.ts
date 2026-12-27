const CROP_PREF_KEY_PREFIX = 'qiandu:reader:crop-enabled:';

export function readBookCropEnabled(bookId: string): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return (
      window.localStorage.getItem(`${CROP_PREF_KEY_PREFIX}${bookId}`) === '1'
    );
  } catch {
    return false;
  }
}

export function writeBookCropEnabled(bookId: string, enabled: boolean): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(
      `${CROP_PREF_KEY_PREFIX}${bookId}`,
      enabled ? '1' : '0',
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
