/**
 * Unified Anchor Canonicalization, Extraction, Relocation, and Cross-Page Split Engine.
 * Pure, zero-dependency, isomorphic — usable in Node and browser alike.
 */

import type { TextLayerType } from './library-contracts.ts';

// ─── Constants ────────────────────────────────────────────────────────────────

export const MIN_HIGHLIGHT_CHARS = 1;
export const CJK_MAX_QUOTE_CHARS = 120;
export const CJK_CONTEXT_CHARS = 40;
export const LATIN_MAX_QUOTE_WORDS = 60;
const LATIN_CONTEXT_WORDS = 20;

const WS_RE = /[\s\u00a0\u200b\ufeff]/;
const COMBINING_MARK_RE = /\p{M}/u;

// ─── Canonicalization ─────────────────────────────────────────────────────────

/**
 * NFKC normalization + whitespace folding + trim.
 */
export function canonicalizeAnchorText(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\s\u00a0\u200b\ufeff]+/g, ' ')
    .trim();
}

interface CanonicalTextMap {
  readonly canonical: string;
  readonly rawToCanonical: number[];
  readonly canonicalToRawStart: number[];
  readonly canonicalToRawEnd: number[];
}

/**
 * Bidirectional offset mapping between raw text and its canonical form.
 * rawToCanonical[rawIndex] = canonical index that raw character maps into (-1 if collapsed/trimmed).
 * canonicalToRawStart[canonIndex] = first raw index for that canonical position.
 * canonicalToRawEnd[canonIndex] = exclusive raw end for that canonical position.
 *
 * Iterates `raw` by base code point + trailing combining marks so NFKC expansions
 * (ligatures like ﬁ → fi, ellipsis … → ..., fractions ½ → 1⁄2) and contractions
 * (e + \u0301 → é) map accurately back to indices in `raw`.
 */
export function buildCanonicalTextMap(raw: string): CanonicalTextMap {
  const rawToCanonical: number[] = new Array(raw.length).fill(-1);
  const canonicalToRawStart: number[] = [];
  const canonicalToRawEnd: number[] = [];
  const canonChars: string[] = [];

  let pendingWsStart = -1;
  let pendingWsEnd = -1;

  const flushPendingWhitespace = () => {
    if (pendingWsStart === -1) return;
    const spaceCanonIdx = canonChars.length;
    canonChars.push(' ');
    canonicalToRawStart.push(pendingWsStart);
    canonicalToRawEnd.push(pendingWsEnd);
    for (let r = pendingWsStart; r < pendingWsEnd; r += 1) {
      if (rawToCanonical[r] === -1) {
        rawToCanonical[r] = spaceCanonIdx;
      }
    }
    pendingWsStart = -1;
    pendingWsEnd = -1;
  };

  let i = 0;
  while (i < raw.length) {
    const clusterStart = i;
    const cp = raw.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    // Attach trailing combining marks to this base code point so e.g. e\u0301 normalizes together.
    while (i < raw.length) {
      const nextCp = raw.codePointAt(i)!;
      const nextStr = String.fromCodePoint(nextCp);
      if (!COMBINING_MARK_RE.test(nextStr)) {
        break;
      }
      i += nextCp > 0xffff ? 2 : 1;
    }

    const clusterEnd = i;
    const clusterRaw = raw.slice(clusterStart, clusterEnd);
    const clusterNfkc = clusterRaw.normalize('NFKC');

    if (clusterNfkc.length === 0) {
      continue;
    }

    // Fast 1-to-1 path when NFKC didn't alter the cluster and it contains no whitespace.
    if (clusterRaw === clusterNfkc && !WS_RE.test(clusterNfkc)) {
      flushPendingWhitespace();
      for (let k = 0; k < clusterNfkc.length; k += 1) {
        const canonIdx = canonChars.length;
        canonChars.push(clusterNfkc[k]!);
        canonicalToRawStart.push(clusterStart + k);
        canonicalToRawEnd.push(clusterStart + k + 1);
        rawToCanonical[clusterStart + k] = canonIdx;
      }
      continue;
    }

    for (let k = 0; k < clusterNfkc.length; k += 1) {
      const ch = clusterNfkc[k]!;
      if (WS_RE.test(ch)) {
        // Leading whitespace is trimmed (stays -1 in rawToCanonical).
        if (canonChars.length === 0) {
          continue;
        }
        if (pendingWsStart === -1) {
          pendingWsStart = clusterStart;
        }
        pendingWsEnd = clusterEnd;
      } else {
        flushPendingWhitespace();
        const canonIdx = canonChars.length;
        canonChars.push(ch);
        canonicalToRawStart.push(clusterStart);
        canonicalToRawEnd.push(clusterEnd);
        for (let r = clusterStart; r < clusterEnd; r += 1) {
          if (rawToCanonical[r] === -1) {
            rawToCanonical[r] = canonIdx;
          }
        }
      }
    }
  }

  // Any remaining pendingWsStart at end-of-string is trailing whitespace and stays -1.
  const canonical = canonChars.join('');
  return { canonical, rawToCanonical, canonicalToRawStart, canonicalToRawEnd };
}

// ─── Language & boundary helpers ──────────────────────────────────────────────

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slice a prefix of at most `maxLen` UTF-16 code units without splitting a surrogate pair.
 */
function slicePrefixSafe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return '';
  let end = maxLen;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Slice a suffix of at most `maxLen` UTF-16 code units without splitting a surrogate pair.
 */
function sliceSuffixSafe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return '';
  let start = text.length - maxLen;
  if (
    start > 0 &&
    isHighSurrogate(text.charCodeAt(start - 1)) &&
    isLowSurrogate(text.charCodeAt(start))
  ) {
    start += 1;
  }
  return text.slice(start);
}

function isCjkDominant(text: string): boolean {
  if (text.length === 0) return false;
  let cjk = 0;
  let total = 0;
  for (const cp of text) {
    total += 1;
    const c = cp.codePointAt(0) ?? 0;
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x20000 && c <= 0x2a6df) ||
      (c >= 0x2a700 && c <= 0x2ceaf) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  return total > 0 && cjk / total > 0.3;
}

/**
 * Slice up to `maxWords` words from the end of `text`, preserving exact boundary
 * whitespace and punctuation verbatim (never injecting synthetic spaces).
 */
function extractLatinContextBefore(text: string, maxWords: number): string {
  if (text.length === 0 || maxWords <= 0) return '';
  let i = text.length;
  let words = 0;
  while (i > 0 && words < maxWords) {
    while (i > 0 && /\s/.test(text[i - 1]!)) i -= 1;
    if (i === 0) break;
    while (i > 0 && !/\s/.test(text[i - 1]!)) i -= 1;
    words += 1;
  }
  return text.slice(i);
}

/**
 * Slice up to `maxWords` words from the start of `text`, preserving exact boundary
 * whitespace and punctuation verbatim (never injecting synthetic spaces).
 */
function extractLatinContextAfter(text: string, maxWords: number): string {
  if (text.length === 0 || maxWords <= 0) return '';
  let i = 0;
  let words = 0;
  while (i < text.length && words < maxWords) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i >= text.length) break;
    while (i < text.length && !/\s/.test(text[i]!)) i += 1;
    words += 1;
  }
  return text.slice(0, i);
}

function countWords(text: string): number {
  let words = 0;
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i >= text.length) break;
    while (i < text.length && !/\s/.test(text[i]!)) i += 1;
    words += 1;
  }
  return words;
}

// ─── Quote anchor types ───────────────────────────────────────────────────────

interface QuoteAnchorExtractInput {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly pageCanonicalText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ExtractedQuoteAnchor {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quote: string;
  readonly contextBefore: string;
  readonly contextAfter: string;
}

/**
 * Extract a QuoteAnchor from a canonical page text slice.
 * Throws if offsets are out of range or selection is too short.
 */
export function extractQuoteAnchorFromCanonical(
  input: QuoteAnchorExtractInput,
): ExtractedQuoteAnchor {
  const {
    physicalPage,
    printedPage,
    layerType,
    pageCanonicalText,
    startOffset,
    endOffset,
  } = input;

  if (
    startOffset < 0 ||
    endOffset > pageCanonicalText.length ||
    startOffset >= endOffset
  ) {
    throw new RangeError(
      `Invalid anchor offsets [${startOffset}, ${endOffset}) for text of length ${pageCanonicalText.length}`,
    );
  }
  const selectionLength = endOffset - startOffset;
  if (selectionLength < MIN_HIGHLIGHT_CHARS) {
    throw new RangeError(
      `Selection too short: ${selectionLength} < ${MIN_HIGHLIGHT_CHARS}`,
    );
  }

  const rawSelection = pageCanonicalText.slice(startOffset, endOffset);
  const selectionIsCjk = isCjkDominant(rawSelection);

  let quote: string;
  if (selectionIsCjk) {
    quote = slicePrefixSafe(rawSelection, CJK_MAX_QUOTE_CHARS);
  } else {
    quote =
      countWords(rawSelection) <= LATIN_MAX_QUOTE_WORDS
        ? rawSelection
        : extractLatinContextAfter(rawSelection, LATIN_MAX_QUOTE_WORDS);
  }

  const beforeText = pageCanonicalText.slice(0, startOffset);
  const afterText = pageCanonicalText.slice(endOffset);

  // Determine CJK vs Latin context slicing from each context slice itself so
  // e.g. an English term ("FSRS") highlighted inside Chinese prose still gets ±40 CJK chars.
  const beforeProbe = sliceSuffixSafe(beforeText, CJK_CONTEXT_CHARS * 2);
  const afterProbe = slicePrefixSafe(afterText, CJK_CONTEXT_CHARS * 2);

  const contextBefore = isCjkDominant(beforeProbe)
    ? sliceSuffixSafe(beforeText, CJK_CONTEXT_CHARS)
    : extractLatinContextBefore(beforeText, LATIN_CONTEXT_WORDS);

  const contextAfter = isCjkDominant(afterProbe)
    ? slicePrefixSafe(afterText, CJK_CONTEXT_CHARS)
    : extractLatinContextAfter(afterText, LATIN_CONTEXT_WORDS);

  return {
    physicalPage,
    printedPage,
    layerType,
    startOffset,
    endOffset,
    quote,
    contextBefore,
    contextAfter,
  };
}

// ─── Zero-allocation O(M) 1-edit distance & pigeonhole search ─────────────────

/**
 * Compute edit distance clamped to {0, 1, 2} between `haystack[start..end)` and `needle`
 * in O(M) time with zero allocations.
 */
function editDistanceWithinOne(
  haystack: string,
  start: number,
  end: number,
  needle: string,
): 0 | 1 | 2 {
  const lenA = end - start;
  const lenB = needle.length;
  const diff = lenA - lenB;
  if (diff < -1 || diff > 1) return 2;

  if (diff === 0) {
    let edits = 0;
    for (let k = 0; k < lenA; k += 1) {
      if (haystack.charCodeAt(start + k) !== needle.charCodeAt(k)) {
        edits += 1;
        if (edits > 1) return 2;
      }
    }
    return edits as 0 | 1;
  }

  if (diff === 1) {
    // One insertion in haystack[start..end) relative to needle
    let ia = start;
    let ib = 0;
    let skipped = false;
    while (ia < end && ib < lenB) {
      if (haystack.charCodeAt(ia) === needle.charCodeAt(ib)) {
        ia += 1;
        ib += 1;
      } else {
        if (skipped) return 2;
        skipped = true;
        ia += 1;
      }
    }
    return 1;
  }

  // diff === -1: one deletion in haystack[start..end) relative to needle
  let ia = start;
  let ib = 0;
  let skipped = false;
  while (ia < end && ib < lenB) {
    if (haystack.charCodeAt(ia) === needle.charCodeAt(ib)) {
      ia += 1;
      ib += 1;
    } else {
      if (skipped) return 2;
      skipped = true;
      ib += 1;
    }
  }
  return 1;
}

function isWithinOneEdit(a: string, b: string): boolean {
  return editDistanceWithinOne(a, 0, a.length, b) <= 1;
}

interface FuzzyMatch {
  readonly start: number;
  readonly end: number;
  readonly distance: 0 | 1;
}

/**
 * Find all exact occurrences of `needle` in `haystack`.
 * Guards empty needle so it can never infinite-loop.
 */
function findAllExact(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0 || needle.length > haystack.length) {
    return positions;
  }
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

function isBetterFuzzyMatch(
  candidate: FuzzyMatch,
  current: FuzzyMatch,
  needleLength: number,
  preferredStart: number,
): boolean {
  // 1. Prefer exact distance-0 match over distance-1
  if (candidate.distance !== current.distance) {
    return candidate.distance < current.distance;
  }
  // 2. Prefer same-length substitution over deletion/insertion
  const candSameLen = candidate.end - candidate.start === needleLength ? 0 : 1;
  const currSameLen = current.end - current.start === needleLength ? 0 : 1;
  if (candSameLen !== currSameLen) {
    return candSameLen < currSameLen;
  }
  // 3. Prefer shortest offset drift from preferredStart
  const candDrift = Math.abs(candidate.start - preferredStart);
  const currDrift = Math.abs(current.start - preferredStart);
  if (candDrift !== currDrift) {
    return candDrift < currDrift;
  }
  // 4. Tie-break by earlier start, then shorter end
  if (candidate.start !== current.start) {
    return candidate.start < current.start;
  }
  return candidate.end < current.end;
}

/**
 * O(N) 2-half pigeonhole 1-edit fuzzy search with overlapping cluster coalescing.
 * For any 1-edit match of `needle` (length M >= 3), either its first half or second half
 * MUST occur verbatim in `haystack`.
 */
function findAllFuzzyOneEdit(
  haystack: string,
  needle: string,
  preferredStart = 0,
): FuzzyMatch[] {
  const m = needle.length;
  if (m < 3 || haystack.length < m - 1) {
    return [];
  }

  const mid = Math.floor(m / 2);
  const leftHalf = needle.slice(0, mid);
  const rightHalf = needle.slice(mid);

  const seen = new Set<number>();
  const rawMatches: FuzzyMatch[] = [];
  const stride = haystack.length + 1;

  const tryCandidate = (start: number, end: number) => {
    if (start < 0 || end > haystack.length || end <= start) return;
    const key = start * stride + end;
    if (seen.has(key)) return;
    seen.add(key);

    const dist = editDistanceWithinOne(haystack, start, end, needle);
    if (dist === 0 || dist === 1) {
      rawMatches.push({ start, end, distance: dist });
    }
  };

  // Seed 1: leftHalf matches verbatim at `pos` -> candidate starts at `pos`
  let pos = haystack.indexOf(leftHalf);
  while (pos !== -1) {
    tryCandidate(pos, pos + m);
    tryCandidate(pos, pos + m - 1);
    tryCandidate(pos, pos + m + 1);
    pos = haystack.indexOf(leftHalf, pos + 1);
  }

  // Seed 2: rightHalf matches verbatim at `pos` -> edit occurred in leftHalf (or exact)
  pos = haystack.indexOf(rightHalf);
  while (pos !== -1) {
    const end = pos + rightHalf.length;
    tryCandidate(pos - mid, end);
    tryCandidate(pos - (mid - 1), end);
    tryCandidate(pos - (mid + 1), end);
    pos = haystack.indexOf(rightHalf, pos + 1);
  }

  if (rawMatches.length <= 1) {
    return rawMatches;
  }

  // Sort by start ASC, end ASC and coalesce overlapping matches into one cluster per occurrence.
  rawMatches.sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end,
  );

  const coalesced: FuzzyMatch[] = [];
  let clusterBest = rawMatches[0]!;
  let clusterMaxEnd = clusterBest.end;

  for (let i = 1; i < rawMatches.length; i += 1) {
    const match = rawMatches[i]!;
    if (match.start < clusterMaxEnd) {
      if (match.end > clusterMaxEnd) {
        clusterMaxEnd = match.end;
      }
      if (isBetterFuzzyMatch(match, clusterBest, m, preferredStart)) {
        clusterBest = match;
      }
    } else {
      coalesced.push(clusterBest);
      clusterBest = match;
      clusterMaxEnd = match.end;
    }
  }
  coalesced.push(clusterBest);

  return coalesced;
}

// ─── Relocation engine ────────────────────────────────────────────────────────

type RelocationStatus = 'anchored' | 'needs_reanchor';
type RelocationStage = 'exact_offset' | 'context' | 'quote' | 'failed';

interface RelocateInput {
  readonly anchor: ExtractedQuoteAnchor;
  readonly pageCanonicalText: string;
  readonly pageLayerType: TextLayerType;
}

export interface RelocateResult {
  readonly status: RelocationStatus;
  readonly stage: RelocationStage;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly offsetsChanged: boolean;
  readonly reason?: string;
}

function resolveQuoteSpanInContextMatch(
  pageCanonicalText: string,
  match: FuzzyMatch,
  contextBefore: string,
  quote: string,
  contextAfter: string,
): { readonly startOffset: number; readonly endOffset: number } {
  const windowText = pageCanonicalText.slice(match.start, match.end);
  const beforeExact =
    contextBefore.length === 0 || windowText.startsWith(contextBefore);
  const afterExact =
    contextAfter.length === 0 || windowText.endsWith(contextAfter);

  if (
    beforeExact &&
    afterExact &&
    match.start + contextBefore.length < match.end - contextAfter.length
  ) {
    return {
      startOffset: match.start + contextBefore.length,
      endOffset: match.end - contextAfter.length,
    };
  }

  if (windowText.endsWith(quote + contextAfter)) {
    const endOffset = match.end - contextAfter.length;
    const startOffset = endOffset - quote.length;
    if (startOffset >= 0 && endOffset > startOffset) {
      return { startOffset, endOffset };
    }
  }

  if (windowText.startsWith(contextBefore + quote)) {
    const startOffset = match.start + contextBefore.length;
    const endOffset = startOffset + quote.length;
    if (endOffset <= pageCanonicalText.length && endOffset > startOffset) {
      return { startOffset, endOffset };
    }
  }

  const startOffset = Math.max(
    0,
    Math.min(pageCanonicalText.length - 1, match.start + contextBefore.length),
  );
  const endOffset = Math.max(
    startOffset + 1,
    Math.min(pageCanonicalText.length, match.end - contextAfter.length),
  );
  return { startOffset, endOffset };
}

/**
 * 4-stage relocation engine. Strict layer isolation.
 */
export function relocateQuoteAnchor(input: RelocateInput): RelocateResult {
  const { anchor, pageCanonicalText, pageLayerType } = input;
  const { startOffset, endOffset, quote, contextBefore, contextAfter } = anchor;

  // Strict layer isolation
  if (anchor.layerType !== pageLayerType) {
    return {
      status: 'needs_reanchor',
      stage: 'failed',
      reason: 'layer_mismatch',
      startOffset,
      endOffset,
      offsetsChanged: false,
    };
  }

  // Guard empty quote or empty page text immediately
  if (quote.length < MIN_HIGHLIGHT_CHARS || pageCanonicalText.length === 0) {
    return {
      status: 'needs_reanchor',
      stage: 'failed',
      startOffset,
      endOffset,
      offsetsChanged: false,
    };
  }

  const shortQuote = quote.length < 3;
  const spanLen = Math.max(quote.length, endOffset - startOffset);
  const isCapped = spanLen > quote.length;

  // ── Stage 1: exact_offset ──────────────────────────────────────────────────
  if (startOffset >= 0 && startOffset < pageCanonicalText.length) {
    const expectedEnd = startOffset + spanLen;

    if (
      startOffset + quote.length <= pageCanonicalText.length &&
      pageCanonicalText.slice(startOffset, startOffset + quote.length) === quote
    ) {
      if (!isCapped) {
        const actualEnd = startOffset + quote.length;
        return {
          status: 'anchored',
          stage: 'exact_offset',
          startOffset,
          endOffset: actualEnd,
          offsetsChanged: actualEnd !== endOffset,
        };
      }

      if (expectedEnd <= pageCanonicalText.length) {
        const afterMatches =
          contextAfter.length === 0 ||
          pageCanonicalText.slice(
            expectedEnd,
            expectedEnd + contextAfter.length,
          ) === contextAfter;
        if (afterMatches) {
          return {
            status: 'anchored',
            stage: 'exact_offset',
            startOffset,
            endOffset: expectedEnd,
            offsetsChanged: expectedEnd !== endOffset,
          };
        }
      }
    }

    if (!shortQuote) {
      // Check dStart = 0 first, then -1, +1; test sub (M), del (M-1), ins (M+1).
      const candidateLengths = [
        quote.length,
        quote.length - 1,
        quote.length + 1,
      ];
      for (const dStart of [0, -1, 1]) {
        const s = startOffset + dStart;
        if (s < 0 || s >= pageCanonicalText.length) continue;

        for (const len of candidateLengths) {
          if (len < 1 || s + len > pageCanonicalText.length) continue;
          const dist = editDistanceWithinOne(
            pageCanonicalText,
            s,
            s + len,
            quote,
          );
          if (dist <= 1) {
            const newEnd = isCapped
              ? Math.min(
                  pageCanonicalText.length,
                  s + spanLen + (len - quote.length),
                )
              : s + len;
            if (isCapped && contextAfter.length > 0) {
              const afterSlice = pageCanonicalText.slice(
                newEnd,
                newEnd + contextAfter.length,
              );
              if (
                afterSlice !== contextAfter &&
                (contextAfter.length < 3 ||
                  !isWithinOneEdit(afterSlice, contextAfter))
              ) {
                continue;
              }
            }
            return {
              status: 'anchored',
              stage: 'exact_offset',
              startOffset: s,
              endOffset: newEnd,
              offsetsChanged: s !== startOffset || newEnd !== endOffset,
            };
          }
        }
      }
    }
  }

  // ── Stage 2: context ───────────────────────────────────────────────────────
  if (contextBefore.length > 0 || contextAfter.length > 0) {
    if (isCapped) {
      // Capped long quotes: locate unique `contextBefore + quote` (optionally verifying
      // `contextAfter` at +spanLen), or `quote` + matching `contextAfter` at +spanLen.
      if (contextBefore.length > 0) {
        const prefixNeedle = contextBefore + quote;
        const prefixExact = findAllExact(pageCanonicalText, prefixNeedle);

        if (prefixExact.length > 0) {
          const starts = prefixExact.map((p) => p + contextBefore.length);
          const verified =
            contextAfter.length > 0
              ? starts.filter(
                  (s) =>
                    s + spanLen <= pageCanonicalText.length &&
                    pageCanonicalText.slice(
                      s + spanLen,
                      s + spanLen + contextAfter.length,
                    ) === contextAfter,
                )
              : starts;

          const chosen = verified.length === 1 ? verified : starts;
          if (chosen.length === 1) {
            const newStart = chosen[0]!;
            const newEnd = Math.min(
              pageCanonicalText.length,
              newStart + spanLen,
            );
            return {
              status: 'anchored',
              stage: 'context',
              startOffset: newStart,
              endOffset: newEnd,
              offsetsChanged: newStart !== startOffset || newEnd !== endOffset,
            };
          }
        } else if (
          !shortQuote &&
          prefixNeedle.length - 1 <= pageCanonicalText.length
        ) {
          const fuzzyPrefix = findAllFuzzyOneEdit(
            pageCanonicalText,
            prefixNeedle,
            Math.max(0, startOffset - contextBefore.length),
          );
          if (fuzzyPrefix.length === 1) {
            const resolved = resolveQuoteSpanInContextMatch(
              pageCanonicalText,
              fuzzyPrefix[0]!,
              contextBefore,
              quote,
              '',
            );
            const newStart = resolved.startOffset;
            const newEnd = Math.min(
              pageCanonicalText.length,
              newStart + spanLen,
            );
            return {
              status: 'anchored',
              stage: 'context',
              startOffset: newStart,
              endOffset: newEnd,
              offsetsChanged: newStart !== startOffset || newEnd !== endOffset,
            };
          }
        }
      }

      if (contextAfter.length > 0) {
        const quotePositions = findAllExact(pageCanonicalText, quote);
        const withAfter = quotePositions.filter(
          (pos) =>
            pos + spanLen <= pageCanonicalText.length &&
            pageCanonicalText.slice(
              pos + spanLen,
              pos + spanLen + contextAfter.length,
            ) === contextAfter,
        );
        if (withAfter.length === 1) {
          const newStart = withAfter[0]!;
          const newEnd = newStart + spanLen;
          return {
            status: 'anchored',
            stage: 'context',
            startOffset: newStart,
            endOffset: newEnd,
            offsetsChanged: newStart !== startOffset || newEnd !== endOffset,
          };
        }
      }
    } else {
      const needle = contextBefore + quote + contextAfter;
      if (needle.length > 0) {
        const exactPositions =
          needle.length <= pageCanonicalText.length
            ? findAllExact(pageCanonicalText, needle)
            : [];
        if (exactPositions.length === 1) {
          const pos = exactPositions[0]!;
          const newStart = pos + contextBefore.length;
          const newEnd = newStart + quote.length;
          return {
            status: 'anchored',
            stage: 'context',
            startOffset: newStart,
            endOffset: newEnd,
            offsetsChanged: newStart !== startOffset || newEnd !== endOffset,
          };
        }
        if (
          exactPositions.length === 0 &&
          !shortQuote &&
          needle.length - 1 <= pageCanonicalText.length
        ) {
          const fuzzyMatches = findAllFuzzyOneEdit(
            pageCanonicalText,
            needle,
            Math.max(0, startOffset - contextBefore.length),
          );
          if (fuzzyMatches.length === 1) {
            const resolved = resolveQuoteSpanInContextMatch(
              pageCanonicalText,
              fuzzyMatches[0]!,
              contextBefore,
              quote,
              contextAfter,
            );
            return {
              status: 'anchored',
              stage: 'context',
              startOffset: resolved.startOffset,
              endOffset: resolved.endOffset,
              offsetsChanged:
                resolved.startOffset !== startOffset ||
                resolved.endOffset !== endOffset,
            };
          }
        }
        // ≥2 matches → ambiguous, fall through
      }
    }
  }

  // ── Stage 3: quote ─────────────────────────────────────────────────────────
  {
    const exactPositions = findAllExact(pageCanonicalText, quote);
    if (exactPositions.length === 1) {
      const pos = exactPositions[0]!;
      const newEnd = isCapped
        ? Math.min(pageCanonicalText.length, pos + spanLen)
        : pos + quote.length;
      return {
        status: 'anchored',
        stage: 'quote',
        startOffset: pos,
        endOffset: newEnd,
        offsetsChanged: pos !== startOffset || newEnd !== endOffset,
      };
    }
    if (
      exactPositions.length === 0 &&
      !shortQuote &&
      quote.length - 1 <= pageCanonicalText.length
    ) {
      const fuzzyMatches = findAllFuzzyOneEdit(
        pageCanonicalText,
        quote,
        Math.max(0, startOffset),
      );
      if (fuzzyMatches.length === 1) {
        const match = fuzzyMatches[0]!;
        const newStart = match.start;
        const newEnd = isCapped
          ? Math.min(pageCanonicalText.length, newStart + spanLen)
          : match.end;
        return {
          status: 'anchored',
          stage: 'quote',
          startOffset: newStart,
          endOffset: newEnd,
          offsetsChanged: newStart !== startOffset || newEnd !== endOffset,
        };
      }
    }
    // 0 or ≥2 → fail
  }

  // ── Stage 4: failed ────────────────────────────────────────────────────────
  return {
    status: 'needs_reanchor',
    stage: 'failed',
    startOffset,
    endOffset,
    offsetsChanged: false,
  };
}

// ─── Cross-page selection splitter ────────────────────────────────────────────

export interface CrossPageSelectionSlice {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly pageCanonicalText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface SplitCrossPageResult {
  readonly wasSplit: boolean;
  readonly anchors: readonly ExtractedQuoteAnchor[];
}

/**
 * Split a cross-page selection into one QuoteAnchor per page.
 * Empty slices are filtered out. Never creates multi-page anchors.
 */
export function splitCrossPageSelection(
  slices: readonly CrossPageSelectionSlice[],
): SplitCrossPageResult {
  const anchors: ExtractedQuoteAnchor[] = [];
  for (const slice of slices) {
    const { startOffset, endOffset, pageCanonicalText } = slice;
    if (startOffset >= endOffset) continue;
    if (endOffset - startOffset < MIN_HIGHLIGHT_CHARS) continue;
    anchors.push(
      extractQuoteAnchorFromCanonical({
        physicalPage: slice.physicalPage,
        printedPage: slice.printedPage,
        layerType: slice.layerType,
        pageCanonicalText,
        startOffset,
        endOffset,
      }),
    );
  }
  return { wasSplit: anchors.length > 1, anchors };
}
