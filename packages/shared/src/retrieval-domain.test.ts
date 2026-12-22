import { describe, expect, it } from 'vitest';
import {
  buildFtsMatchQuery,
  cosineSimilarity,
  decodeFloat32Vector,
  encodeFloat32Vector,
  fuseReciprocalRank,
  isSubstantialAnnotationChange,
  tokenizeForFts,
} from './retrieval-domain.ts';
import {
  REFLECTIVE_SUB_GENRE_GUARDRAILS,
  buildDeterministicReflectiveOpening,
  inferReflectiveSubGenreFromText,
  truncatePauseFirstSentence,
} from './reflective-domain.ts';

describe('P2 pure-domain helpers', () => {
  it('tokenizes CJK bigrams and quotes FTS input safely', () => {
    expect(tokenizeForFts('阅读体悟 Reading 24')).toBe(
      '阅读 读体 体悟 reading 24',
    );
    expect(buildFtsMatchQuery('阅读 OR "test" *')).toEqual({
      matchExpr: '("阅读" OR "or" OR "test")',
      fallbackLikeTerms: [],
    });
    expect(buildFtsMatchQuery('书')).toEqual({
      matchExpr: null,
      fallbackLikeTerms: ['书'],
    });
    expect(buildFtsMatchQuery('alpha beta', { column: 'body_tokens' })).toEqual(
      {
        matchExpr: 'body_tokens : ("alpha" OR "beta")',
        fallbackLikeTerms: [],
      },
    );
    expect(buildFtsMatchQuery('a a', { operator: 'AND' })).toEqual({
      matchExpr: '"a"',
      fallbackLikeTerms: [],
    });
  });
  it('serializes vectors and computes similarity and stable RRF', () => {
    const bytes = encodeFloat32Vector([1, 0]);
    expect([...decodeFloat32Vector(bytes)]).toEqual([1, 0]);
    expect(cosineSimilarity([1, 0], [1, 1])).toBeCloseTo(Math.SQRT1_2);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([1], [1, 1])).toBe(0);
    expect(() => encodeFloat32Vector([Number.NaN])).toThrow(RangeError);
    expect(() => encodeFloat32Vector([Number.POSITIVE_INFINITY])).toThrow(
      RangeError,
    );
    expect(() => decodeFloat32Vector(new Uint8Array(3))).toThrow(RangeError);
    const source = new Uint8Array([99, 0, 0, 0, 0, 0, 128, 63]);
    expect([...decodeFloat32Vector(source.subarray(4))]).toEqual([1]);
    expect(
      fuseReciprocalRank([
        [{ id: 'a' }, { id: 'b' }],
        [{ id: 'b' }, { id: 'a' }],
      ]).map((entry) => entry.item.id),
    ).toEqual(['a', 'b']);
  });
  it('filters small annotation edits and accepts meaningful changes', () => {
    expect(
      isSubstantialAnnotationChange(
        '这是一个足够长的批注内容。',
        '这是一个足够长的批注内容！',
      ).substantial,
    ).toBe(false);
    expect(isSubstantialAnnotationChange(null, ' 新批注 ').substantial).toBe(
      true,
    );
    expect(isSubstantialAnnotationChange(null, '   ')).toEqual({
      substantial: false,
      charDelta: 0,
      changeRatio: 0,
    });
    expect(
      isSubstantialAnnotationChange('原文内容', '完全不同的批注内容')
        .substantial,
    ).toBe(true);
  });
  it('infers genre and constructs trace-led openings without dwell details', () => {
    expect(
      inferReflectiveSubGenreFromText({
        title: '哲学经典',
        chapterTitles: [],
        openingPagesText: '',
      }),
    ).toBe('philosophy');
    expect(
      inferReflectiveSubGenreFromText({
        title: '苏东坡传',
        chapterTitles: [],
        openingPagesText: '文学与哲学交织。',
      }),
    ).toBe('biography');
    expect(
      inferReflectiveSubGenreFromText({
        title: '存在与时间',
        chapterTitles: [],
        openingPagesText: '',
      }),
    ).toBe('philosophy');
    expect(
      inferReflectiveSubGenreFromText({
        title: '苏东坡传记',
        chapterTitles: [],
        openingPagesText: '文学与哲学交织。',
      }),
    ).toBe('biography');
    expect(truncatePauseFirstSentence('第一句。第二句', 40)).toBe('第一句。');
    const opening = buildDeterministicReflectiveOpening({
      subGenre: 'literature',
      trace: {
        source: 'pause_point',
        chapterTitle: '第一章',
        printedPage: '3',
        quote: '这里是首句。',
      },
    });
    expect(opening.openingText).toContain('这里是首句。');
    expect(opening.openingText).toContain('第一章 · 第3页');
    expect(opening.openingText.match(/第一章 · 第3页/g)?.length).toBe(1);
    expect(opening.quotedText).toBe('这里是首句。');
    expect(opening.openingText).not.toMatch(/分钟|停了很久/);
    expect(
      buildDeterministicReflectiveOpening({
        subGenre: 'undecided',
        trace: { source: 'none' },
      }).isEmptyState,
    ).toBe(true);
    expect(
      REFLECTIVE_SUB_GENRE_GUARDRAILS.biography.draftCard.allowed,
    ).toContain('人物身份');
  });
});
