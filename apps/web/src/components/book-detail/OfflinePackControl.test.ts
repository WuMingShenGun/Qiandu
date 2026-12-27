import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  OfflinePackControl,
  canPackOfflineBundle,
} from './OfflinePackControl.tsx';

describe('OfflinePackControl', () => {
  it('gates portable pack creation on window.isSecureContext', () => {
    expect(canPackOfflineBundle(true, 'localhost')).toEqual({
      allowed: true,
      reason: null,
    });
    const insecure = canPackOfflineBundle(false, '198.51.100.12');
    expect(insecure.allowed).toBe(false);
    expect(insecure.reason).toContain('198.51.100.12');
    expect(insecure.reason).toContain('开启本地 HTTPS');
  });

  it('renders insecure HTTP guidance and HTTPS guide trigger when window is unavailable/insecure', () => {
    const html = renderToStaticMarkup(
      createElement(OfflinePackControl, { bookId: 'book-1' }),
    );
    expect(html).toContain('离线随身包');
    expect(html).toContain('查看开启 HTTPS 指南');
    expect(html).toContain('disabled=""');
  });
});
