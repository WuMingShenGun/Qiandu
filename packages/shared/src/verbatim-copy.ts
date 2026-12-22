import { canonicalizeAnchorText } from './anchor-engine.ts';

const MIN_SPAN = 35;

/**
 * Code-side guard against whole-passage copying. Triggers only when at least
 * one contiguous run of MIN_SPAN normalized characters matches book source
 * text and the merged matched length covers at least half of the normalized
 * answer. Overlapping and duplicated matches are merged, never double-counted.
 */
export function detectVerbatimCopy(
  answer: string,
  sources: Iterable<string>,
): {
  readonly detected: boolean;
  readonly answerLength: number;
  readonly matchedLength: number;
  readonly spans: readonly (readonly [number, number])[];
} {
  const text = canonicalizeAnchorText(answer);
  const answerLength = text.length;
  const spans: Array<[number, number]> = [];
  if (answerLength >= MIN_SPAN) {
    // Index the short answer, then scan each source once, so memory stays
    // proportional to the answer rather than to the whole chapter.
    const positions = new Map<string, number[]>();
    for (let start = 0; start + MIN_SPAN <= answerLength; start++) {
      const gram = text.slice(start, start + MIN_SPAN);
      const found = positions.get(gram);
      if (found) found.push(start);
      else positions.set(gram, [start]);
    }
    const matched = new Uint8Array(answerLength);
    for (const source of sources) {
      const canonical = canonicalizeAnchorText(source);
      for (let start = 0; start + MIN_SPAN <= canonical.length; start++)
        for (const at of positions.get(
          canonical.slice(start, start + MIN_SPAN),
        ) ?? [])
          matched.fill(1, at, at + MIN_SPAN);
    }
    let open = -1;
    for (let index = 0; index <= answerLength; index++) {
      if (matched[index]) {
        if (open < 0) open = index;
      } else if (open >= 0) {
        spans.push([open, index]);
        open = -1;
      }
    }
  }
  const matchedLength = spans.reduce(
    (total, [start, end]) => total + end - start,
    0,
  );
  return {
    detected: matchedLength > 0 && matchedLength * 2 >= answerLength,
    answerLength,
    matchedLength,
    spans,
  };
}
