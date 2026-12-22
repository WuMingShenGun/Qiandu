import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GraphEntryLink } from './GraphEntryLink.tsx';

const capability = { features: { prep: { available: true } } };
const book = {
  id: 'book-a',
  allowOutboundContent: true,
  readingMode: 'cognitive' as const,
};

function render(overrides: Partial<Parameters<typeof GraphEntryLink>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(GraphEntryLink, {
      book,
      capabilities: capability,
      offline: false,
      ...overrides,
    }),
  );
}

describe('book detail graph entry', () => {
  it('renders a usable graph link when cognitive graph capability and authorization are available', () => {
    expect(render()).toContain('href="#/books/book-a/graph"');
  });

  it('renders the existing AI guidance when prep capability is unavailable', () => {
    expect(
      render({ capabilities: { features: { prep: { available: false } } } }),
    ).toContain('连接 AI 后可用');
  });

  it('explains disabled outbound authorization and suppresses the graph link', () => {
    const html = render({ book: { ...book, allowOutboundContent: false } });
    expect(html).toContain('本书已禁止原文外发');
    expect(html).not.toContain('/graph');
  });

  it('does not expose the graph entry offline or before reflective structure exists', () => {
    expect(render({ offline: true })).toBe('');
    expect(
      render({ book: { ...book, readingMode: 'reflective' } }),
    ).not.toContain('/graph');
  });
});
