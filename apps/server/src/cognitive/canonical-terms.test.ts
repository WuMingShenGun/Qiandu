import { describe, expect, it } from 'vitest';
import {
  extractCanonicalTerms,
  MAX_CANONICAL_TERM_LENGTH,
  MAX_CANONICAL_TERMS,
} from './canonical-terms.ts';

describe('extractCanonicalTerms', () => {
  it('returns an empty array for empty or whitespace-only inputs', () => {
    expect(extractCanonicalTerms({ objectStatements: [] })).toEqual([]);
    expect(
      extractCanonicalTerms({
        answerPoints: ['', '   ', '12345', '啊'],
        objectStatements: ['因此', '换句话说，', '。！？'],
        clusterClaims: ['也就是说'],
      }),
    ).toEqual([]);
  });

  it('extracts quoted terms, parenthetical aliases, Latin/formula identifiers, and compact phrases', () => {
    const terms = extractCanonicalTerms({
      objectStatements: [
        '「认知负荷」与工作记忆（WM）',
        '「认知负荷」与『工作记忆』（WM）共同决定学习效率，参见“提取练习”和《记忆的本质》以及"Dual Coding"。',
        'FSRS 算法用 R(t) 估算记忆保持率，并发控制依赖 PrioritySemaphore 与 P97 指标。',
      ],
    });
    expect(terms).toContain('认知负荷');
    expect(terms).toContain('工作记忆');
    expect(terms).toContain('WM');
    expect(terms).toContain('提取练习');
    expect(terms).toContain('记忆的本质');
    expect(terms).toContain('Dual Coding');
    expect(terms).toContain('FSRS');
    expect(terms).toContain('R(t)');
    expect(terms).toContain('PrioritySemaphore');
    expect(terms).toContain('P97');
    expect(
      terms.some((term) => term.includes('」') && !term.includes('「')),
    ).toBe(false);
    expect(
      terms.some((term) => term.includes('「') && !term.includes('」')),
    ).toBe(false);
    expect(
      terms.some((term) => term.includes('“') && !term.includes('”')),
    ).toBe(false);
  });

  it('preserves priority order: answerPoints before objectStatements before clusterClaims', () => {
    const terms = extractCanonicalTerms({
      answerPoints: ['答案核心术语'],
      objectStatements: ['对象陈述术语'],
      clusterClaims: ['论点簇主张术语'],
    });
    expect(terms).toEqual(['答案核心术语', '对象陈述术语', '论点簇主张术语']);
  });

  it('deduplicates case-insensitively while keeping the first occurrence casing and order', () => {
    const terms = extractCanonicalTerms({
      answerPoints: ['使用 FSRS 和「认知负荷」'],
      objectStatements: ['fsrs 与认知负荷模型', '认知负荷'],
      clusterClaims: ['FsRs 调节间隔'],
    });
    const lowerTerms = terms.map((term) => term.toLowerCase());
    expect(lowerTerms.filter((term) => term === 'fsrs')).toHaveLength(1);
    expect(terms.filter((term) => term === '认知负荷')).toHaveLength(1);
    expect(terms).toContain('FSRS');
    expect(terms).not.toContain('fsrs');
    expect(terms).not.toContain('FsRs');
  });

  it('keeps short whole statements <= 24 chars and strips leading/trailing punctuation and stopwords', () => {
    const terms = extractCanonicalTerms({
      objectStatements: [
        '  反复提取让记忆更牢固。  ',
        '因此，换句话说，也就是说',
        '也就是说，外在负荷会挤占容量。',
      ],
    });
    expect(terms).toContain('反复提取让记忆更牢固');
    expect(terms).toContain('外在负荷会挤占容量');
    expect(terms).not.toContain('因此');
    expect(terms).not.toContain('换句话说');
    expect(terms).not.toContain('也就是说');
  });

  it('enforces the hard limits of <= 24 chars per term and <= 40 terms total', () => {
    const longStatement =
      '这是一段非常非常非常非常非常非常非常非常非常非常非常长的无标点技术陈述内容需要被严格过滤掉';
    const manyStatements = Array.from(
      { length: 60 },
      (_, index) => `核心概念编号${String(index + 1).padStart(2, '0')}机制`,
    );
    const terms = extractCanonicalTerms({
      answerPoints: [longStatement, ...manyStatements],
      objectStatements: ['额外对象术语'],
      clusterClaims: ['额外论点术语'],
    });
    expect(terms.length).toBeLessThanOrEqual(MAX_CANONICAL_TERMS);
    expect(terms.length).toBe(MAX_CANONICAL_TERMS);
    expect(terms).not.toContain(longStatement);
    for (const term of terms) {
      const length = Array.from(term).length;
      expect(length).toBeGreaterThanOrEqual(2);
      expect(length).toBeLessThanOrEqual(MAX_CANONICAL_TERM_LENGTH);
    }
  });
});
