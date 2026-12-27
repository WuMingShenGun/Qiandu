import { describe, expect, it } from 'vitest';
import { termGlossary } from './term-glossary.ts';
describe('term glossary', () => {
  it('contains exactly the sixteen reader terms', () => {
    expect(termGlossary).toHaveLength(16);
    for (const entry of termGlossary) {
      expect(entry.label).toBeTruthy();
      expect(entry.summary).toBeTruthy();
      expect(entry.summary).not.toMatch(/FSRS|检查点|论证簇|知识对象/);
    }
  });
});
