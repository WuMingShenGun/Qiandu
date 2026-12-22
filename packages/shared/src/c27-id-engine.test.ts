import { it, expect } from 'vitest';
import {
  sha256,
  computeDeterministicChapterId,
  computeDeterministicObjectId,
  computeDeterministicClusterId,
  computeAnchorSpanOverlapRatio,
  isAnchorOverlapMatch,
} from './c27-id-engine.ts';

it('matches NIST SHA-256 vectors across padding and block boundaries', () => {
  expect(sha256('')).toBe(
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  expect(sha256('abc')).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  expect(
    sha256('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
  ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  expect(sha256('a'.repeat(1_000_000))).toBe(
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
  );
});

it('normalizes titles and statements while preserving book, page and sequence identity', () => {
  const chapter = computeDeterministicChapterId('hash', ' 第１  章 ', 1);
  expect(chapter).toMatch(/^ch_[a-f0-9]{16}$/);
  expect(computeDeterministicChapterId('hash', '第1 章', 1)).toBe(chapter);
  expect(computeDeterministicChapterId('hash', '第1 章', 2)).not.toBe(chapter);
  for (const compute of [
    computeDeterministicObjectId,
    computeDeterministicClusterId,
  ]) {
    const id = compute('hash', chapter, 1, ' a\nb ');
    expect(id).toMatch(
      compute === computeDeterministicObjectId
        ? /^ko_[a-f0-9]{16}$/
        : /^cl_[a-f0-9]{16}$/,
    );
    expect(compute('hash', chapter, 1, 'a b')).toBe(id);
    expect(compute('book', chapter, 1, 'a b')).not.toBe(id);
    expect(compute('hash', chapter, 2, 'a b')).not.toBe(id);
  }
});

it('unions duplicate spans per page and layer and requires strictly over half', () => {
  const span = {
    physicalPage: 1,
    layerType: 'native',
    startOffset: 0,
    endOffset: 10,
  } as const;
  const half = { ...span, startOffset: 5 };
  expect(computeAnchorSpanOverlapRatio([span, half], [half])).toBe(0.5);
  expect(isAnchorOverlapMatch([span], [half])).toBe(false);
  expect(isAnchorOverlapMatch([span], [{ ...half, startOffset: 4 }])).toBe(
    true,
  );
  expect(
    computeAnchorSpanOverlapRatio(
      [span],
      [
        { ...span, physicalPage: 2 },
        { ...span, layerType: 'ocr' },
      ],
    ),
  ).toBe(0);
  expect(computeAnchorSpanOverlapRatio([], [])).toBe(0);
});
