const PAIR_HASH_PREFIX = '#pair=';

export function extractPairTokenFromHash(hash: string): string | null {
  if (!hash.startsWith(PAIR_HASH_PREFIX)) {
    return null;
  }
  const raw = hash.slice(PAIR_HASH_PREFIX.length).trim();
  if (raw.length === 0) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return raw;
  }
}

interface LocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

interface HistoryLike {
  replaceState(data: unknown, unused: string, url: string): void;
}

export async function consumePairHashFromLocation(options: {
  readonly location: LocationLike;
  readonly history: HistoryLike;
  readonly consumeToken: (rawToken: string) => Promise<boolean>;
}): Promise<
  | { readonly attempted: false }
  | { readonly attempted: true; readonly ok: true; readonly error: null }
  | { readonly attempted: true; readonly ok: false; readonly error: string }
> {
  const token = extractPairTokenFromHash(options.location.hash);
  if (token === null) {
    return { attempted: false };
  }

  // Immediately scrub plaintext pairing token from browser URL bar and history.
  const scrubbedUrl = `${options.location.pathname}${options.location.search}`;
  options.history.replaceState(null, '', scrubbedUrl);

  try {
    const ok = await options.consumeToken(token);
    return ok
      ? { attempted: true, ok: true, error: null }
      : { attempted: true, ok: false, error: '配对码无效、已过期或已被使用。' };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '配对码核销失败，请重新扫码连接。';
    return { attempted: true, ok: false, error: message };
  }
}
