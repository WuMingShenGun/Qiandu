import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  canPackOfflineBundle,
  OfflinePackControl,
} from './OfflinePackControl.tsx';

describe('canPackOfflineBundle', () => {
  it('honestly disables portable packs on insecure LAN HTTP', () => {
    expect(canPackOfflineBundle(false, 'lan-host')).toMatchObject({
      allowed: false,
    });
    const previous = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { isSecureContext: false, location: { hostname: 'lan-host' } },
    });
    try {
      const markup = renderToStaticMarkup(
        createElement(OfflinePackControl, { bookId: 'book-1' }),
      );
      expect(markup).toContain('disabled');
      expect(markup).toContain('1 分钟配置');
      expect(markup).toContain('查看开启 HTTPS 指南');
    } finally {
      if (previous === undefined)
        delete (globalThis as { window?: unknown }).window;
      else
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previous,
        });
    }
  });

  it('allows secure contexts', () => {
    expect(canPackOfflineBundle(true, 'localhost')).toEqual({
      allowed: true,
      reason: null,
    });
  });
});
