import { describe, expect, it } from 'vitest';
import {
  canonicalizeAnchorText,
  buildCanonicalTextMap,
  extractQuoteAnchorFromCanonical,
  relocateQuoteAnchor,
  splitCrossPageSelection,
  MIN_HIGHLIGHT_CHARS,
  CJK_MAX_QUOTE_CHARS,
  CJK_CONTEXT_CHARS,
  LATIN_MAX_QUOTE_WORDS,
} from './anchor-engine.ts';

describe('canonicalizeAnchorText', () => {
  it('applies NFKC normalization', () => {
    // ＡＢＣ are fullwidth → ABC
    expect(canonicalizeAnchorText('ＡＢＣ')).toBe('ABC');
  });

  it('folds multiple whitespace to single space', () => {
    expect(canonicalizeAnchorText('hello   world')).toBe('hello world');
  });

  it('folds NBSP and zero-width space', () => {
    expect(canonicalizeAnchorText('hello world​!')).toBe('hello world !');
  });

  it('trims leading and trailing whitespace', () => {
    expect(canonicalizeAnchorText('  hello  ')).toBe('hello');
  });

  it('handles empty string', () => {
    expect(canonicalizeAnchorText('')).toBe('');
  });
});

describe('buildCanonicalTextMap', () => {
  it('maps simple text without whitespace change', () => {
    const result = buildCanonicalTextMap('abc');
    expect(result.canonical).toBe('abc');
    expect(result.canonicalToRawStart[0]).toBe(0);
    expect(result.canonicalToRawStart[1]).toBe(1);
    expect(result.canonicalToRawStart[2]).toBe(2);
  });

  it('folds double space and maps back correctly', () => {
    const result = buildCanonicalTextMap('a  b');
    expect(result.canonical).toBe('a b');
    expect(result.canonicalToRawStart.length).toBe(3); // a, space, b
  });

  it('round-trips canonical text', () => {
    const raw = 'hello   world\u00a0test';
    const result = buildCanonicalTextMap(raw);
    expect(result.canonical).toBe(canonicalizeAnchorText(raw));
  });

  it('maps NFKC ligature ﬁ, ellipsis …, fraction ½, and combining accent e\\u0301 back to raw indices without shifting subsequent offsets', () => {
    // ﬁ (\uFB01) -> fi (1 raw -> 2 canonical)
    const lig = buildCanonicalTextMap('ﬁle');
    expect(lig.canonical).toBe('file');
    expect(lig.canonicalToRawStart).toEqual([0, 0, 1, 2]);
    expect(lig.canonicalToRawEnd).toEqual([1, 1, 2, 3]);
    expect(lig.rawToCanonical).toEqual([0, 2, 3]);
    expect(
      'ﬁle'.slice(lig.canonicalToRawStart[2]!, lig.canonicalToRawEnd[3]!),
    ).toBe('le');

    // … (\u2026) -> ... (1 raw -> 3 canonical)
    const ell = buildCanonicalTextMap('a…b');
    expect(ell.canonical).toBe('a...b');
    expect(ell.canonicalToRawStart).toEqual([0, 1, 1, 1, 2]);
    expect(ell.canonicalToRawEnd).toEqual([1, 2, 2, 2, 3]);
    expect(ell.rawToCanonical).toEqual([0, 1, 4]);
    expect(
      'a…b'.slice(ell.canonicalToRawStart[4]!, ell.canonicalToRawEnd[4]!),
    ).toBe('b');

    // ½ (\u00BD) -> 1⁄2 (1 raw -> 3 canonical)
    const frac = buildCanonicalTextMap('a½b');
    expect(frac.canonical).toBe('a1\u20442b');
    expect(frac.canonicalToRawStart).toEqual([0, 1, 1, 1, 2]);
    expect(frac.canonicalToRawEnd).toEqual([1, 2, 2, 2, 3]);
    expect(frac.rawToCanonical).toEqual([0, 1, 4]);

    // e\u0301 -> é (2 raw -> 1 canonical)
    const comb = buildCanonicalTextMap('cafe\u0301s');
    expect(comb.canonical).toBe('cafés');
    expect(comb.canonicalToRawStart).toEqual([0, 1, 2, 3, 5]);
    expect(comb.canonicalToRawEnd).toEqual([1, 2, 3, 5, 6]);
    expect(comb.rawToCanonical).toEqual([0, 1, 2, 3, 3, 4]);
    expect(
      'cafe\u0301s'.slice(
        comb.canonicalToRawStart[3]!,
        comb.canonicalToRawEnd[3]!,
      ),
    ).toBe('e\u0301');
    expect(
      'cafe\u0301s'.slice(
        comb.canonicalToRawStart[4]!,
        comb.canonicalToRawEnd[4]!,
      ),
    ).toBe('s');
  });

  it('maps trailing trimmed whitespace to -1 in rawToCanonical (never canonical.length)', () => {
    const raw = '  hello   world   ';
    const result = buildCanonicalTextMap(raw);
    expect(result.canonical).toBe('hello world');
    expect(result.rawToCanonical.length).toBe(raw.length);
    // Leading whitespace
    expect(result.rawToCanonical[0]).toBe(-1);
    expect(result.rawToCanonical[1]).toBe(-1);
    // Trailing whitespace must be -1, never out-of-bounds canonical.length
    expect(result.rawToCanonical[raw.length - 3]).toBe(-1);
    expect(result.rawToCanonical[raw.length - 2]).toBe(-1);
    expect(result.rawToCanonical[raw.length - 1]).toBe(-1);
    for (const idx of result.rawToCanonical) {
      expect(idx === -1 || (idx >= 0 && idx < result.canonical.length)).toBe(
        true,
      );
    }
  });
});

describe('extractQuoteAnchorFromCanonical', () => {
  const page = 'The quick brown fox jumps over the lazy dog';

  it('extracts a simple slice', () => {
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset: 4,
      endOffset: 9,
    });
    expect(result.quote).toBe('quick');
    expect(result.startOffset).toBe(4);
    expect(result.endOffset).toBe(9);
  });

  it('provides contextBefore and contextAfter', () => {
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset: 4,
      endOffset: 9,
    });
    expect(result.contextBefore).toBe('The ');
    expect(result.contextAfter.trimStart().startsWith('brown')).toBe(true);
  });

  it('throws on invalid offsets (start >= end)', () => {
    expect(() =>
      extractQuoteAnchorFromCanonical({
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: page,
        startOffset: 9,
        endOffset: 4,
      }),
    ).toThrow(RangeError);
  });

  it('throws when selection below MIN_HIGHLIGHT_CHARS', () => {
    // MIN_HIGHLIGHT_CHARS = 1 so endOffset - startOffset = 0 is invalid (caught by start >= end)
    expect(() =>
      extractQuoteAnchorFromCanonical({
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: page,
        startOffset: 0,
        endOffset: 0,
      }),
    ).toThrow(RangeError);
  });

  it('caps CJK quote at CJK_MAX_QUOTE_CHARS', () => {
    const longCjk = '你好'.repeat(100); // 200 chars
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: longCjk,
      startOffset: 0,
      endOffset: longCjk.length,
    });
    expect(result.quote.length).toBeLessThanOrEqual(CJK_MAX_QUOTE_CHARS);
  });

  it('caps Latin quote at LATIN_MAX_QUOTE_WORDS words', () => {
    const longLatin = Array.from({ length: 100 }, (_, i) => `word${i}`).join(
      ' ',
    );
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: longLatin,
      startOffset: 0,
      endOffset: longLatin.length,
    });
    const wordCount = result.quote
      .trim()
      .split(/\s+/)
      .filter((w) => w).length;
    expect(wordCount).toBeLessThanOrEqual(LATIN_MAX_QUOTE_WORDS);
  });

  it('provides CJK context of ±CJK_CONTEXT_CHARS', () => {
    const before = '甲'.repeat(50);
    const selection = '乙'.repeat(10);
    const after = '丙'.repeat(50);
    const text = before + selection + after;
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'ocr',
      pageCanonicalText: text,
      startOffset: 50,
      endOffset: 60,
    });
    expect(result.contextBefore.length).toBeLessThanOrEqual(CJK_CONTEXT_CHARS);
    expect(result.contextAfter.length).toBeLessThanOrEqual(CJK_CONTEXT_CHARS);
  });

  it('never splits UTF-16 surrogate pairs when capping CJK quote or context', () => {
    const extB = '𠀀'; // CJK Extension B surrogate pair (length 2)
    // Put 1 single-unit char before 70 surrogate pairs so index 120 falls inside a surrogate pair
    const longText = `甲${extB.repeat(70)}乙${extB.repeat(30)}`;
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: longText,
      startOffset: 0,
      endOffset: 1 + 70 * 2,
    });
    expect(result.quote.length).toBeLessThanOrEqual(CJK_MAX_QUOTE_CHARS);
    // Verify no lone surrogate at the end of quote or context
    expect(result.quote.isWellFormed()).toBe(true);
    expect(result.contextAfter.isWellFormed()).toBe(true);

    // Also verify suffix slicing (contextBefore) never splits a surrogate pair
    const withPrefix = `${extB.repeat(30)}甲选中内容`;
    const r2 = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: withPrefix,
      startOffset: 61,
      endOffset: withPrefix.length,
    });
    expect(r2.contextBefore.length).toBeLessThanOrEqual(CJK_CONTEXT_CHARS);
    expect(r2.contextBefore.isWellFormed()).toBe(true);
  });

  it('uses CJK ±40 char context when highlighting an English term inside Chinese prose', () => {
    const before =
      '这是一段很长的中文背景描述用来检验上下文截取行为不会因为英文词而无限制扩散'.repeat(
        4,
      );
    const after = '算法的说明文档与后续很多连续中文段落没有任何空格分隔'.repeat(
      4,
    );
    const page = `${before}关于 FSRS ${after}`;
    const startOffset = page.indexOf('FSRS');
    const endOffset = startOffset + 4;
    const result = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset,
      endOffset,
    });
    expect(result.quote).toBe('FSRS');
    expect(result.contextBefore.length).toBeLessThanOrEqual(CJK_CONTEXT_CHARS);
    expect(result.contextAfter.length).toBeLessThanOrEqual(CJK_CONTEXT_CHARS);
    expect(result.contextBefore.endsWith('关于 ')).toBe(true);
    expect(result.contextAfter.startsWith(' 算法')).toBe(true);
  });

  it('preserves exact Latin boundary punctuation without injecting synthetic spaces', () => {
    const page1 = 'The red fox. Then the blue fox.';
    const a1 = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page1,
      startOffset: 8,
      endOffset: 11,
    });
    expect(a1.quote).toBe('fox');
    expect(a1.contextBefore).toBe('The red ');
    expect(a1.contextAfter).toBe('. Then the blue fox.');
    expect(a1.contextBefore + a1.quote + a1.contextAfter).toBe(page1);

    const page2 = 'Intro (red fox) outro';
    const a2 = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page2,
      startOffset: 7,
      endOffset: 14,
    });
    expect(a2.quote).toBe('red fox');
    expect(a2.contextBefore).toBe('Intro (');
    expect(a2.contextAfter).toBe(') outro');
    expect(a2.contextBefore + a2.quote + a2.contextAfter).toBe(page2);
  });
});

describe('relocateQuoteAnchor — layer isolation', () => {
  const page = 'The quick brown fox jumps over the lazy dog';
  const baseAnchor = extractQuoteAnchorFromCanonical({
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native',
    pageCanonicalText: page,
    startOffset: 4,
    endOffset: 9,
  });

  it('returns needs_reanchor with reason=layer_mismatch when layers differ', () => {
    const result = relocateQuoteAnchor({
      anchor: baseAnchor,
      pageCanonicalText: page,
      pageLayerType: 'ocr',
    });
    expect(result.status).toBe('needs_reanchor');
    expect(result.reason).toBe('layer_mismatch');
    expect(result.offsetsChanged).toBe(false);
  });

  it('succeeds on matching native layer', () => {
    const result = relocateQuoteAnchor({
      anchor: baseAnchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('anchored');
    expect(result.stage).toBe('exact_offset');
  });
});

describe('relocateQuoteAnchor — Stage 1: exact_offset', () => {
  const page = 'Hello world foo bar baz';

  it('finds exact match at original offsets', () => {
    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset: 6,
      endOffset: 11,
    });
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('anchored');
    expect(result.stage).toBe('exact_offset');
    expect(result.offsetsChanged).toBe(false);
  });

  it('finds 1-edit fuzzy match at original position (substitution)', () => {
    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset: 6,
      endOffset: 11,
    });
    // Replace one character in the middle of the page at that position
    const modifiedPage = 'Hello xorld foo bar baz';
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: modifiedPage,
      pageLayerType: 'native',
    });
    // 'world' vs 'xorld' = 1 edit — should still find it nearby
    expect(result.status).toBe('anchored');
  });
});

describe('relocateQuoteAnchor — Stage 2: context', () => {
  it('uses context to disambiguate when quote appears multiple times', () => {
    // 'fox' appears twice but context differs
    const page = 'The red fox ran. Then the blue fox hid.';
    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset: 8,
      endOffset: 11,
    });
    // Shift the offsets slightly to simulate OCR drift
    const shiftedAnchor = {
      ...anchor,
      startOffset: anchor.startOffset + 2,
      endOffset: anchor.endOffset + 2,
    };
    const result = relocateQuoteAnchor({
      anchor: shiftedAnchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    // Should find the right 'fox' via context (stage 2 or quote)
    expect(result.status).toBe('anchored');
  });

  it('falls through to needs_reanchor when context matches ≥2 positions', () => {
    // 'XY CD AB' appears twice → Stage 2 ambiguous.
    // 'CD' also appears twice → Stage 3 ambiguous → needs_reanchor.
    // Wrong offsets (0,2 → 'XY') ensure Stage 1 misses.
    const page = 'XY CD AB XY CD AB';
    const anchor = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 0,
      endOffset: 2, // 'XY' — intentionally wrong
      quote: 'CD',
      contextBefore: 'XY ',
      contextAfter: ' AB',
    };
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('needs_reanchor');
    expect(result.stage).toBe('failed');
  });
});

describe('relocateQuoteAnchor — Stage 3: quote unique', () => {
  it('relocates to unique quote occurrence when context is empty', () => {
    const page = 'The sky is blue. Nothing else matters.';
    // Craft anchor with no context so Stage 2 is skipped, landing in Stage 3.
    const driftedAnchor = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 0,
      endOffset: 3, // wrong offsets
      quote: 'sky',
      contextBefore: '',
      contextAfter: '',
    };
    const result = relocateQuoteAnchor({
      anchor: driftedAnchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('anchored');
    expect(result.stage).toBe('quote');
    expect(result.startOffset).toBe(4);
  });

  it('returns needs_reanchor when quote appears 0 times', () => {
    const page = 'Something completely different here';
    const anchor = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 0,
      endOffset: 5,
      quote: 'xyzzy',
      contextBefore: '',
      contextAfter: '',
    };
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('needs_reanchor');
    expect(result.stage).toBe('failed');
  });
});

describe('relocateQuoteAnchor — 1-char edit tolerance disabled for short quotes', () => {
  it('does not use fuzzy matching for quotes shorter than 3 chars (ab vs ac)', () => {
    const page = 'zz ac zz';
    const anchor = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 3,
      endOffset: 5,
      quote: 'ab', // 1 edit from 'ac', but length < 3 so fuzzy must be disabled
      contextBefore: 'zz ',
      contextAfter: ' zz',
    };
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('needs_reanchor');
    expect(result.stage).toBe('failed');
  });

  it('still finds exact match for quotes shorter than 3 chars', () => {
    const page = 'ab xy';
    const anchor = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 3,
      endOffset: 5,
      quote: 'xy',
      contextBefore: 'ab ',
      contextAfter: '',
    };
    const result = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(result.status).toBe('anchored');
    expect(result.startOffset).toBe(3);
  });
});

describe('relocateQuoteAnchor — regression hardening', () => {
  it('preserves full endOffset for capped >120 CJK char highlights on Stage 1 and survives offset drift via Stage 2', () => {
    const prefix = '前置段落内容介绍历史背景。';
    const selection =
      '这是非常长的中文摘录用于测试超过一百二十字的划线范围完整性。'.repeat(7); // > 200 chars
    const suffix = '后置段落总结核心观点与结论。';
    const page = `${prefix}${selection}${suffix}`;
    const startOffset = prefix.length;
    const endOffset = startOffset + selection.length;

    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset,
      endOffset,
    });
    expect(anchor.quote.length).toBeLessThanOrEqual(CJK_MAX_QUOTE_CHARS);
    expect(anchor.endOffset - anchor.startOffset).toBe(selection.length);

    // Stage 1 must preserve full selection span without shrinking endOffset
    const stage1 = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(stage1.status).toBe('anchored');
    expect(stage1.stage).toBe('exact_offset');
    expect(stage1.startOffset).toBe(startOffset);
    expect(stage1.endOffset).toBe(endOffset);
    expect(stage1.offsetsChanged).toBe(false);

    // Stage 2: prepend text to cause offset drift
    const drift = '新增页眉文字二十字。';
    const driftedPage = `${drift}${page}`;
    const stage2 = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: driftedPage,
      pageLayerType: 'native',
    });
    expect(stage2.status).toBe('anchored');
    expect(stage2.stage).toBe('context');
    expect(stage2.startOffset).toBe(startOffset + drift.length);
    expect(stage2.endOffset).toBe(endOffset + drift.length);
    expect(stage2.offsetsChanged).toBe(true);
  });

  it('preserves full endOffset for capped >60 Latin word highlights on Stage 1 and survives offset drift via Stage 2', () => {
    const prefix = 'Opening preface sentence before selection. ';
    const selection = Array.from({ length: 85 }, (_, i) => `token${i}`).join(
      ' ',
    );
    const suffix = ' Closing epilogue sentence after selection.';
    const page = `${prefix}${selection}${suffix}`;
    const startOffset = prefix.length;
    const endOffset = startOffset + selection.length;

    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset,
      endOffset,
    });
    expect(anchor.quote.split(/\s+/).length).toBeLessThanOrEqual(
      LATIN_MAX_QUOTE_WORDS,
    );

    const stage1 = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: page,
      pageLayerType: 'native',
    });
    expect(stage1.status).toBe('anchored');
    expect(stage1.stage).toBe('exact_offset');
    expect(stage1.startOffset).toBe(startOffset);
    expect(stage1.endOffset).toBe(endOffset);
    expect(stage1.offsetsChanged).toBe(false);

    const drift = 'Inserted header banner here. ';
    const stage2 = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: `${drift}${page}`,
      pageLayerType: 'native',
    });
    expect(stage2.status).toBe('anchored');
    expect(stage2.stage).toBe('context');
    expect(stage2.startOffset).toBe(startOffset + drift.length);
    expect(stage2.endOffset).toBe(endOffset + drift.length);
    expect(stage2.offsetsChanged).toBe(true);
  });

  it('handles 1-char substitution, deletion, and insertion at index 0 of quote without false ambiguity', () => {
    const base = {
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 0, // intentionally wrong to force Stage 3 fuzzy search
      endOffset: 5,
      quote: 'world',
      contextBefore: '',
      contextAfter: '',
    };

    // Substitution at index 0
    const sub = relocateQuoteAnchor({
      anchor: base,
      pageCanonicalText: 'Alpha xorld omega',
      pageLayerType: 'native',
    });
    expect(sub.status).toBe('anchored');
    expect(sub.stage).toBe('quote');
    expect(sub.startOffset).toBe(6);
    expect(sub.endOffset).toBe(11);

    // Deletion at index 0 (and at original offset via Stage 1)
    const delStage3 = relocateQuoteAnchor({
      anchor: base,
      pageCanonicalText: 'Alpha orld omega',
      pageLayerType: 'native',
    });
    expect(delStage3.status).toBe('anchored');

    const delStage1 = relocateQuoteAnchor({
      anchor: { ...base, startOffset: 6, endOffset: 11 },
      pageCanonicalText: 'Alpha orld omega',
      pageLayerType: 'native',
    });
    expect(delStage1.status).toBe('anchored');
    expect(delStage1.stage).toBe('exact_offset');
    expect(delStage1.startOffset).toBe(6);
    expect(delStage1.endOffset).toBe(10);

    // Insertion at index 0
    const ins = relocateQuoteAnchor({
      anchor: { ...base, startOffset: 6, endOffset: 11 },
      pageCanonicalText: 'Alpha xworld omega',
      pageLayerType: 'native',
    });
    expect(ins.status).toBe('anchored');

    // Deletion shrinking the entire page below needle length still matches
    const wholePageDel = relocateQuoteAnchor({
      anchor: {
        ...base,
        startOffset: 20,
        endOffset: 25,
        quote: 'world',
        contextBefore: 'Alpha ',
        contextAfter: ' omega',
      },
      pageCanonicalText: 'Alpha orld omega',
      pageLayerType: 'native',
    });
    expect(wholePageDel.status).toBe('anchored');
    expect(wholePageDel.stage).toBe('context');
    expect(wholePageDel.startOffset).toBe(6);
    expect(wholePageDel.endOffset).toBe(10);
  });

  it('fails closed to needs_reanchor on empty quote, empty page text, or out-of-bounds offsets', () => {
    const emptyQuote = relocateQuoteAnchor({
      anchor: {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 0,
        endOffset: 0,
        quote: '',
        contextBefore: '',
        contextAfter: '',
      },
      pageCanonicalText: 'Some valid page text',
      pageLayerType: 'native',
    });
    expect(emptyQuote.status).toBe('needs_reanchor');
    expect(emptyQuote.stage).toBe('failed');

    const emptyPage = relocateQuoteAnchor({
      anchor: {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 0,
        endOffset: 5,
        quote: 'hello',
        contextBefore: '',
        contextAfter: '',
      },
      pageCanonicalText: '',
      pageLayerType: 'native',
    });
    expect(emptyPage.status).toBe('needs_reanchor');
    expect(emptyPage.stage).toBe('failed');

    const negativeOffsets = relocateQuoteAnchor({
      anchor: {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: -5,
        endOffset: -1,
        quote: 'missing',
        contextBefore: '',
        contextAfter: '',
      },
      pageCanonicalText: 'Alpha beta gamma',
      pageLayerType: 'native',
    });
    expect(negativeOffsets.status).toBe('needs_reanchor');
    expect(negativeOffsets.stage).toBe('failed');
  });

  it('relocates a 60-word quote + context on a 5,000-char page in < 20ms', () => {
    const filler = Array.from({ length: 450 }, (_, i) => `fillerword${i}`).join(
      ' ',
    );
    const targetQuote = Array.from(
      { length: 60 },
      (_, i) => `targetword${i}`,
    ).join(' ');
    const tail = Array.from({ length: 200 }, (_, i) => `tailword${i}`).join(
      ' ',
    );
    const page = `${filler} ${targetQuote} ${tail}`;
    expect(page.length).toBeGreaterThan(5000);

    const startOffset = page.indexOf(targetQuote);
    const endOffset = startOffset + targetQuote.length;
    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      pageCanonicalText: page,
      startOffset,
      endOffset,
    });

    // Mutate 1 character inside the quote AND shift offsets so fuzzy Stage 2 runs across the entire 5,000+ char page
    const mutatedPage = `SHIFTED_PREFIX ${page.replace('targetword30', 'targetw0rd30')}`;
    const t0 = Date.now();
    const res = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: mutatedPage,
      pageLayerType: 'native',
    });
    const elapsedMs = Date.now() - t0;

    expect(res.status).toBe('anchored');
    expect(res.stage).toBe('context');
    expect(elapsedMs).toBeLessThan(20);
  });
});

describe('splitCrossPageSelection', () => {
  it('returns wasSplit=false for single page', () => {
    const result = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: 'Hello world',
        startOffset: 0,
        endOffset: 5,
      },
    ]);
    expect(result.wasSplit).toBe(false);
    expect(result.anchors.length).toBe(1);
  });

  it('splits into 2 anchors for 2-page selection', () => {
    const result = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: 'First page text',
        startOffset: 0,
        endOffset: 5,
      },
      {
        physicalPage: 2,
        printedPage: '2',
        layerType: 'native',
        pageCanonicalText: 'Second page text',
        startOffset: 0,
        endOffset: 6,
      },
    ]);
    expect(result.wasSplit).toBe(true);
    expect(result.anchors.length).toBe(2);
    expect(result.anchors[0]!.physicalPage).toBe(1);
    expect(result.anchors[1]!.physicalPage).toBe(2);
  });

  it('filters empty slices', () => {
    const result = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: 'Hello',
        startOffset: 2,
        endOffset: 2, // empty
      },
      {
        physicalPage: 2,
        printedPage: '2',
        layerType: 'native',
        pageCanonicalText: 'World',
        startOffset: 0,
        endOffset: 5,
      },
    ]);
    expect(result.anchors.length).toBe(1);
    expect(result.wasSplit).toBe(false);
  });

  it('never creates multi-page anchors', () => {
    const result = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'ocr',
        pageCanonicalText: 'OCR page one',
        startOffset: 0,
        endOffset: 3,
      },
      {
        physicalPage: 2,
        printedPage: '2',
        layerType: 'ocr',
        pageCanonicalText: 'OCR page two',
        startOffset: 4,
        endOffset: 8,
      },
    ]);
    for (const anchor of result.anchors) {
      expect(typeof anchor.physicalPage).toBe('number');
      // Each anchor is single-page
      expect('kind' in anchor).toBe(false); // ExtractedQuoteAnchor, not NoteAnchor
    }
  });

  it('keeps native and ocr slices as separate anchors with correct layerType', () => {
    const result = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: 'native text here',
        startOffset: 0,
        endOffset: 6,
      },
      {
        physicalPage: 2,
        printedPage: '2',
        layerType: 'ocr',
        pageCanonicalText: 'ocr text here',
        startOffset: 0,
        endOffset: 3,
      },
    ]);
    expect(result.anchors[0]!.layerType).toBe('native');
    expect(result.anchors[1]!.layerType).toBe('ocr');
  });

  it('exports MIN_HIGHLIGHT_CHARS = 1', () => {
    expect(MIN_HIGHLIGHT_CHARS).toBe(1);
  });
});
