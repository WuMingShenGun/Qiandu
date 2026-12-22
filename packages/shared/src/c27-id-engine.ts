import { canonicalizeAnchorText } from './anchor-engine.ts';
import type { QuoteAnchor } from './note-contracts.ts';

type AnchorSpan = Pick<
  QuoteAnchor,
  'physicalPage' | 'layerType' | 'startOffset' | 'endOffset'
>;

declare const TextEncoder: new () => { encode(input: string): Uint8Array };

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256(input: string): string {
  const source = new TextEncoder().encode(input);
  const bitLength = source.length * 8;
  const paddedLength = Math.ceil((source.length + 9) / 64) * 64;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(source);
  bytes[source.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a;
  let h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;
  const words = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let index = 0; index < 16; index++)
      words[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index++) {
      const s0 =
        rotateRight(words[index - 15]!, 7) ^
        rotateRight(words[index - 15]!, 18) ^
        (words[index - 15]! >>> 3);
      const s1 =
        rotateRight(words[index - 2]!, 17) ^
        rotateRight(words[index - 2]!, 19) ^
        (words[index - 2]! >>> 10);
      words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) >>> 0;
    }
    const working = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let index = 0; index < 64; index++) {
      const first = working[0]!,
        second = working[1]!,
        third = working[2]!,
        fifth = working[4]!;
      const s1 =
        rotateRight(fifth, 6) ^ rotateRight(fifth, 11) ^ rotateRight(fifth, 25);
      const choice = (fifth & working[5]!) ^ (~fifth & working[6]!);
      const temp1 =
        (working[7]! + s1 + choice + K[index]! + words[index]!) >>> 0;
      const s0 =
        rotateRight(first, 2) ^ rotateRight(first, 13) ^ rotateRight(first, 22);
      const majority = (first & second) ^ (first & third) ^ (second & third);
      const temp2 = (s0 + majority) >>> 0;
      working.copyWithin(1, 0, 7);
      working[4] = (working[4]! + temp1) >>> 0;
      working[0] = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + working[0]!) >>> 0;
    h1 = (h1 + working[1]!) >>> 0;
    h2 = (h2 + working[2]!) >>> 0;
    h3 = (h3 + working[3]!) >>> 0;
    h4 = (h4 + working[4]!) >>> 0;
    h5 = (h5 + working[5]!) >>> 0;
    h6 = (h6 + working[6]!) >>> 0;
    h7 = (h7 + working[7]!) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => value.toString(16).padStart(8, '0'))
    .join('');
}

function stableId(prefix: string, ...parts: (string | number)[]): string {
  return `${prefix}_${sha256(JSON.stringify(parts)).slice(0, 16)}`;
}

export function computeDeterministicChapterId(
  bookHash: string,
  chapterTitle: string,
  startPhysicalPage: number,
): string {
  return stableId(
    'ch',
    bookHash,
    canonicalizeAnchorText(chapterTitle),
    startPhysicalPage,
  );
}
export function computeDeterministicObjectId(
  bookHash: string,
  chapterId: string,
  chapterSeqInChapter: number,
  normalizedStatement: string,
): string {
  return stableId(
    'ko',
    bookHash,
    chapterId,
    chapterSeqInChapter,
    canonicalizeAnchorText(normalizedStatement),
  );
}
export function computeDeterministicClusterId(
  bookHash: string,
  chapterId: string,
  clusterSeq: number,
  normalizedClaim: string,
): string {
  return stableId(
    'cl',
    bookHash,
    chapterId,
    clusterSeq,
    canonicalizeAnchorText(normalizedClaim),
  );
}

function coveredLength(spans: readonly AnchorSpan[]) {
  const ends = new Map<string, number>();
  let length = 0;
  for (const span of spans.toSorted(
    (left, right) => left.startOffset - right.startOffset,
  )) {
    const key = `${span.physicalPage}:${span.layerType}`;
    const start = Math.max(span.startOffset, ends.get(key) ?? 0);
    if (span.endOffset > start) {
      length += span.endOffset - start;
      ends.set(key, span.endOffset);
    }
  }
  return length;
}

export function computeAnchorSpanOverlapRatio(
  left: readonly AnchorSpan[],
  right: readonly AnchorSpan[],
): number {
  const union = coveredLength([...left, ...right]);
  return union === 0
    ? 0
    : (coveredLength(left) + coveredLength(right) - union) / union;
}

export function isAnchorOverlapMatch(
  left: readonly AnchorSpan[],
  right: readonly AnchorSpan[],
  threshold = 0.5,
): boolean {
  return computeAnchorSpanOverlapRatio(left, right) > threshold;
}
