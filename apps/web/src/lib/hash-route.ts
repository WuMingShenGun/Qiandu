export function normalizeHashRoute(rawHash: string): string {
  const withoutHash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const pathOnly = withoutHash.split('?')[0] ?? '';
  const withLeadingSlash = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  if (withLeadingSlash.length > 1 && withLeadingSlash.endsWith('/')) {
    return withLeadingSlash.slice(0, -1);
  }
  return withLeadingSlash || '/';
}

export function buildBookHashUrl(bookId: string): string {
  return `#/books/${encodeURIComponent(bookId)}`;
}

export function buildBookGraphHashUrl(bookId: string): string {
  return `#/books/${encodeURIComponent(bookId)}/graph`;
}

export function buildReviewHashUrl(): string {
  return '#/review';
}

import { validNoteId, validRange, type BookReadRange } from '@qiandu/shared';
export { buildBookReadHashUrl, type BookReadRange } from '@qiandu/shared';

function readQuery(rawHash: string): URLSearchParams | null {
  const separator = rawHash.indexOf('?');
  if (separator < 0) return new URLSearchParams();
  const query = new URLSearchParams(rawHash.slice(separator + 1));
  const allowed = new Set([
    'page',
    'noteId',
    'startOffset',
    'endOffset',
    'layerType',
  ]);
  for (const [key, value] of query) {
    if (
      !allowed.has(key) ||
      query.getAll(key).length !== 1 ||
      /[\uFFFD\p{Cc}]/u.test(value)
    )
      return null;
  }
  return query;
}

export function parseBookReadNoteId(
  rawHash: string,
  bookId: string,
): string | null {
  if (parseBookReadPage(rawHash, bookId) === null) return null;
  const values = readQuery(rawHash)?.getAll('noteId') ?? [];
  return values.length === 1 && validNoteId(values[0]!) ? values[0]! : null;
}

export function parseBookReadRange(
  rawHash: string,
  bookId: string,
): BookReadRange | null {
  if (parseBookReadPage(rawHash, bookId) === null) return null;
  const query = readQuery(rawHash);
  if (!query) return null;
  if (query.has('noteId') && !parseBookReadNoteId(rawHash, bookId)) return null;
  const single = (key: string) => query.get(key) ?? '';
  if (!['startOffset', 'endOffset', 'layerType'].every((key) => query.has(key)))
    return null;
  const layerType = single('layerType');
  const start = single('startOffset');
  const end = single('endOffset');
  if (
    (layerType !== 'native' && layerType !== 'ocr') ||
    !/^\d+$/.test(start) ||
    !/^\d+$/.test(end)
  )
    return null;
  const range: BookReadRange = {
    startOffset: Number(start),
    endOffset: Number(end),
    layerType,
  };
  return validRange(range) ? range : null;
}

export function parseBookNotesRouteId(route: string): string | null {
  if (!route.startsWith('/books/') || !route.endsWith('/notes')) return null;
  return parseBookRouteId(route.slice(0, -'/notes'.length));
}

export function parseBookGraphRouteId(route: string): string | null {
  if (!route.startsWith('/books/') || !route.endsWith('/graph')) return null;
  return parseBookRouteId(route.slice(0, -'/graph'.length));
}

export function parseBookQuizRouteId(route: string): string | null {
  if (!route.startsWith('/books/') || !route.endsWith('/quiz')) return null;
  return parseBookRouteId(route.slice(0, -'/quiz'.length));
}

export function parseBookReadPage(
  rawHash: string,
  bookId: string,
): number | null {
  if (parseBookReadRouteId(normalizeHashRoute(rawHash)) !== bookId) return null;
  const query = readQuery(rawHash);
  if (!query) return null;
  const values = query.getAll('page');
  if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0]!)) return null;
  const page = Number(values[0]);
  return Number.isSafeInteger(page) ? page : null;
}

export function resolveReaderEntryPosition(
  requestedPage: number | null,
  totalPages: number,
  saved: { physicalPage: number; scrollRatio: number },
) {
  return requestedPage !== null &&
    Number.isSafeInteger(requestedPage) &&
    requestedPage > 0 &&
    requestedPage <= totalPages
    ? { physicalPage: requestedPage, scrollRatio: 0 }
    : saved;
}

export function parseBookRouteId(route: string): string | null {
  if (!route.startsWith('/books/')) {
    return null;
  }
  const rawId = route.slice('/books/'.length);
  if (rawId.length === 0 || rawId.includes('/')) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(rawId);
    return /^[\w. -]{1,128}$/.test(decoded) &&
      !!decoded.trim() &&
      decoded !== '.' &&
      decoded !== '..'
      ? decoded
      : null;
  } catch {
    return null;
  }
}

export function parseBookReadRouteId(route: string): string | null {
  if (!route.startsWith('/books/') || !route.endsWith('/read')) {
    return null;
  }
  return parseBookRouteId(route.slice(0, -'/read'.length));
}
