import { describe, expect, it } from 'vitest';
const sourceFiles = import.meta.glob('../**/*.{ts,tsx}', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>;
describe('reader terminology guard', () => {
  it('keeps forbidden reader terms out of source', () => {
    const entries = Object.entries(sourceFiles).filter(
      ([file]) => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'),
    );
    const source = entries.map(([, content]) => content).join('\n');
    for (const term of ['论证簇', '簇', '知识对象', 'FSRS', '检查点', '能力表'])
      expect(source).not.toContain(term);
    for (const [file, content] of entries) {
      if (file.endsWith('.tsx')) {
        expect(content, file).not.toMatch(/(?<!\.)book_not_authorized/);
      }
    }
  });
});
