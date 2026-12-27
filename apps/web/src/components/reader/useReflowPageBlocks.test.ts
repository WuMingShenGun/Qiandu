import { describe, expect, it } from 'vitest';
import { resolveOfflineFootnoteText } from './useReflowPageBlocks.ts';

describe('offline reflow footnotes', () => {
  it('resolves text from the cached portable-pack dictionary', () => {
    const cachedFootnotes = { 'chapter-a:fn-1': '这条脚注来自离线随身包。' };
    expect(resolveOfflineFootnoteText(cachedFootnotes, 'chapter-a:fn-1')).toBe(
      '这条脚注来自离线随身包。',
    );
    expect(resolveOfflineFootnoteText(cachedFootnotes, 'missing')).toBeNull();
  });
});
