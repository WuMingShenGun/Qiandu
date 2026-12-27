import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OfflineMentalReview } from './OfflineMentalReview.tsx';

describe('OfflineMentalReview', () => {
  it('renders offline status banner and empty completion copy before snapshot loads', () => {
    const html = renderToStaticMarkup(createElement(OfflineMentalReview));
    expect(html).toContain('离线快刷中 · 联网后自动同步进度');
    expect(html).toContain('当前离线快刷卡已完成。');
  });
});
