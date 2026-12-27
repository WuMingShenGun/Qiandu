import { describe, expect, it } from 'vitest';
import { reviewKeywordSchema } from './checkpoint-schemas.ts';

describe('reviewKeywordSchema', () => {
  it('accepts 1 to 6 distinct semantic keywords without requiring literal substring matches', () => {
    const validate = reviewKeywordSchema(
      ['认知负荷理论要求控制工作记忆消耗'],
      ['外在负荷会干扰信息加工过程'],
    );
    expect(
      validate({
        keywords: [
          '  记忆瓶颈  ',
          '信息加工',
          '注意力分配',
          '记忆瓶颈',
          '认知资源',
          'Schema',
          'schema',
        ],
      }),
    ).toEqual({
      ok: false,
      errors: [expect.objectContaining({ path: '$.keywords' })],
    });

    expect(
      validate({
        keywords: [
          '  记忆瓶颈  ',
          '信息加工',
          '注意力分配',
          '记忆瓶颈',
          '认知资源',
          'Schema',
        ],
      }),
    ).toEqual({
      ok: true,
      value: ['记忆瓶颈', '信息加工', '注意力分配', '认知资源', 'Schema'],
    });
  });

  it('rejects empty arrays, >6 items, blank strings, and out-of-range lengths', () => {
    const validate = reviewKeywordSchema(['记忆巩固'], ['反复提取强化记忆']);
    expect(validate({ keywords: [] }).ok).toBe(false);
    expect(validate({ keywords: ['   '] }).ok).toBe(false);
    expect(validate({ keywords: ['a'] }).ok).toBe(false);
    expect(validate({ keywords: ['字'.repeat(33)] }).ok).toBe(false);
    expect(
      validate({
        keywords: ['一词', '二词', '三词', '四词', '五词', '六词', '七词'],
      }).ok,
    ).toBe(false);
  });

  it('filters out leaking keywords (exact match, >=80% contiguous substring, or containing whole answer)', () => {
    const validate = reviewKeywordSchema(
      ['记忆巩固取决于反复提取', 'AI'],
      ['原文依据来自认知心理学实验'],
    );
    expect(
      validate({
        keywords: [
          '记忆巩固取决于反复提取',
          '记忆巩固取决于反复',
          'AI',
          'AI技术',
          '长期记忆',
          '提取练习',
        ],
      }),
    ).toEqual({
      ok: true,
      value: ['长期记忆', '提取练习'],
    });
  });

  it('falls back to up to 3 non-leaking canonicalTerms when all model keywords leak the answer', () => {
    const validate = reviewKeywordSchema(
      ['工作记忆容量有限，需要减少外在认知负荷'],
      ['认知负荷理论关注内在负荷、外在负荷与相关负荷。'],
    );
    const result = validate({
      keywords: ['工作记忆容量有限，需要减少外在认知负荷'],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.length).toBeGreaterThanOrEqual(1);
      expect(result.value.length).toBeLessThanOrEqual(3);
      expect(result.value).not.toContain(
        '工作记忆容量有限，需要减少外在认知负荷',
      );
      expect(result.value).toContain('工作记忆容量有限');
    }
  });
});
