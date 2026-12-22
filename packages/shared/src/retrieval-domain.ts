export function tokenizeForFts(text: string): string {
  const normalized = text.normalize('NFKC').toLowerCase();
  const pieces = normalized.match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? [];
  return pieces
    .flatMap((piece) => {
      if (/^[a-z0-9]+$/.test(piece)) return [piece];
      const characters = Array.from(piece);
      if (characters.length === 1) return [piece];
      return Array.from(
        { length: characters.length - 1 },
        (_, index) => `${characters[index]}${characters[index + 1]}`,
      );
    })
    .join(' ');
}

export function noteMatchRanges(query: string, normalizedText: string) {
  const terms = new Set(tokenizeForFts(query).split(' ').filter(Boolean));
  const ranges: { start: number; end: number }[] = [];
  for (const piece of normalizedText.matchAll(
    /[a-zA-Z0-9]+|\p{Script=Han}(?=(\p{Script=Han})?)/gu,
  )) {
    const token = piece[0].toLowerCase();
    const pair = token + (piece[1] ?? '');
    const match = terms.has(pair) ? pair : terms.has(token) ? token : null;
    if (!match) continue;
    const end = piece.index + match.length;
    const previous = ranges.at(-1);
    if (previous && previous.end >= piece.index) previous.end = end;
    else ranges.push({ start: piece.index, end });
  }
  return ranges;
}

export function noteSearchSnippets(
  query: string,
  ...sources: string[]
): string[] {
  return sources.flatMap((source) => {
    const text = source.normalize('NFKC');
    const hit = noteMatchRanges(query, text)[0];
    return hit ? [text.slice(Math.max(0, hit.start - 30), hit.end + 30)] : [];
  });
}

export function buildFtsMatchQuery(rawQuery: string): {
  readonly matchExpr: string | null;
  readonly fallbackLikeTerms: readonly string[];
};
export function buildFtsMatchQuery(
  rawQuery: string,
  options: { readonly column?: string; readonly operator?: 'OR' | 'AND' },
): {
  readonly matchExpr: string | null;
  readonly fallbackLikeTerms: readonly string[];
};
export function buildFtsMatchQuery(
  rawQuery: string,
  options: { readonly column?: string; readonly operator?: 'OR' | 'AND' } = {},
): {
  readonly matchExpr: string | null;
  readonly fallbackLikeTerms: readonly string[];
} {
  const tokens = [
    ...new Set(tokenizeForFts(rawQuery).split(/\s+/).filter(Boolean)),
  ];
  const fallbackLikeTerms = [
    ...new Set(tokens.filter((token) => /^\p{Script=Han}$/u.test(token))),
  ];
  const matchTokens = tokens.filter(
    (token) => !fallbackLikeTerms.includes(token),
  );
  const operator = options.operator ?? 'OR';
  if (options.column && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.column))
    throw new RangeError('Invalid FTS column name');
  if (operator !== 'OR' && operator !== 'AND')
    throw new RangeError('Invalid FTS operator');
  const escapedTokens = matchTokens.map(
    (token) => `"${token.replaceAll('"', '""')}"`,
  );
  const expression =
    escapedTokens.length > 1
      ? `(${escapedTokens.join(` ${operator} `)})`
      : (escapedTokens[0] ?? null);
  return {
    matchExpr:
      expression === null
        ? null
        : options.column
          ? `${options.column} : ${expression}`
          : expression,
    fallbackLikeTerms,
  };
}

export function encodeFloat32Vector(values: readonly number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  values.forEach((value, index) => {
    if (!Number.isFinite(value))
      throw new RangeError('Vector values must be finite');
    view.setFloat32(index * 4, value, true);
  });
  return new Uint8Array(buffer);
}

export function decodeFloat32Vector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0)
    throw new RangeError('Vector byte length must be divisible by four');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: bytes.byteLength / 4 }, (_, index) =>
    view.getFloat32(index * 4, true),
  );
}

export function cosineSimilarity(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    normA += a[index]! ** 2;
    normB += b[index]! ** 2;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

export function fuseReciprocalRank<T extends { readonly id: string }>(
  rankedLists: readonly (readonly T[])[],
  k = 60,
): Array<{ readonly item: T; readonly score: number }> {
  const entries = new Map<
    string,
    { item: T; score: number; firstSeen: number }
  >();
  let sequence = 0;
  rankedLists.forEach((list) =>
    list.forEach((item, rank) => {
      const current = entries.get(item.id);
      if (current) current.score += 1 / (k + rank + 1);
      else
        entries.set(item.id, {
          item,
          score: 1 / (k + rank + 1),
          firstSeen: sequence++,
        });
    }),
  );
  return [...entries.values()]
    .sort(
      (left, right) =>
        right.score - left.score || left.firstSeen - right.firstSeen,
    )
    .map(({ item, score }) => ({ item, score }));
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1)
      current[column] = Math.min(
        current[column - 1]! + 1,
        previous[column]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[right.length]!;
}

export function isSubstantialAnnotationChange(
  previousBody: string | null,
  nextBody: string,
): {
  readonly substantial: boolean;
  readonly charDelta: number;
  readonly changeRatio: number;
} {
  if (previousBody === null)
    return {
      substantial: nextBody.trim().length > 0,
      charDelta: nextBody.trim().length,
      changeRatio: nextBody.trim().length > 0 ? 1 : 0,
    };
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ');
  const previous = normalize(previousBody);
  const next = normalize(nextBody);
  const charDelta = Math.abs(next.length - previous.length);
  const changeRatio =
    editDistance(previous, next) / Math.max(previous.length, next.length, 1);
  return {
    substantial: !(changeRatio < 0.15 && charDelta < 8),
    charDelta,
    changeRatio,
  };
}
