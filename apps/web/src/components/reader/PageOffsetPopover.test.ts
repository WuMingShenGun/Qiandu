import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  PageOffsetPopover,
  computePageOffsetFromBookPage,
} from './PageOffsetPopover.tsx';

describe('computePageOffsetFromBookPage', () => {
  it('computes pageOffset = physicalPage - inputBookPage with integer range validation', () => {
    expect(computePageOffsetFromBookPage(17, '1')).toBe(16);
    expect(computePageOffsetFromBookPage(158, '142')).toBe(16);
    expect(computePageOffsetFromBookPage(5, '10')).toBe(-5);
    expect(computePageOffsetFromBookPage(17, '')).toBeNull();
    expect(computePageOffsetFromBookPage(17, '0')).toBeNull();
    expect(computePageOffsetFromBookPage(17, '-3')).toBeNull();
    expect(computePageOffsetFromBookPage(17, '1.5')).toBeNull();
    expect(computePageOffsetFromBookPage(17, 'abc')).toBeNull();
    expect(computePageOffsetFromBookPage(500, '10000')).toBeNull();
  });
});

describe('PageOffsetPopover', () => {
  it('renders trigger button reflecting calibrated state', () => {
    const html = renderToStaticMarkup(
      createElement(PageOffsetPopover, {
        currentPhysicalPage: 158,
        pageOffset: 16,
        onSavePageOffset: vi.fn(async () => true),
      }),
    );
    expect(html).toContain('aria-label="校准印刷页码偏移"');
    expect(html).toContain('data-page-offset-calibrated="true"');
  });

  it('renders uncalibrated trigger and supports defaultOpen form copy', () => {
    const html = renderToStaticMarkup(
      createElement(PageOffsetPopover, {
        currentPhysicalPage: 17,
        pageOffset: null,
        defaultOpen: true,
        onSavePageOffset: vi.fn(async () => true),
      }),
    );
    expect(html).toContain('data-page-offset-calibrated="false"');
    expect(html).toContain('PDF 第 17 页');
    expect(html).toContain('恢复默认');
    expect(html).toContain('保存偏移');
  });
});
