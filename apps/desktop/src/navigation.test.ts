import { describe, expect, it } from 'vitest';
import { classifyNavigation } from './navigation.ts';

const APP_ORIGIN = 'http://127.0.0.1:3721';

describe('desktop window navigation policy', () => {
  it('allows same-origin routes and hash navigation inside the window', () => {
    expect(classifyNavigation('http://127.0.0.1:3721/', APP_ORIGIN)).toEqual({
      action: 'allow',
    });
    expect(
      classifyNavigation(
        'http://127.0.0.1:3721/#/books/book-1/read?page=22',
        APP_ORIGIN,
      ),
    ).toEqual({ action: 'allow' });
    expect(
      classifyNavigation('http://127.0.0.1:3721/v1/health', APP_ORIGIN),
    ).toEqual({ action: 'allow' });
  });

  it('routes external http and https links to the system browser', () => {
    expect(
      classifyNavigation('https://example.com/docs?q=1', APP_ORIGIN),
    ).toEqual({
      action: 'open-external',
      url: 'https://example.com/docs?q=1',
    });
    expect(classifyNavigation('http://example.org/page', APP_ORIGIN)).toEqual({
      action: 'open-external',
      url: 'http://example.org/page',
    });
    expect(
      classifyNavigation('http://127.0.0.1:9999/other', APP_ORIGIN),
    ).toEqual({
      action: 'open-external',
      url: 'http://127.0.0.1:9999/other',
    });
  });

  it('blocks non-http schemes and malformed targets', () => {
    for (const target of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'mailto:reader@example.com',
      'data:text/html,<h1>hi</h1>',
      'about:blank',
      'not a url',
      '',
    ]) {
      expect(classifyNavigation(target, APP_ORIGIN)).toEqual({
        action: 'block',
      });
    }
    expect(classifyNavigation('https://example.com/', 'not-an-origin')).toEqual(
      { action: 'block' },
    );
  });
});
