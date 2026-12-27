import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HostUpdateState } from '@qiandu/shared';
import { DesktopUpdateStatusView } from './DesktopUpdateStatusLine.tsx';
import {
  formatDownloadingText,
  formatUpdateBytes,
  formatUpdatePercent,
  isSafeReleaseUrl,
} from './useHostUpdateStatus.ts';

function makeState(
  overrides: Partial<HostUpdateState> & { phase: HostUpdateState['phase'] },
): HostUpdateState {
  return {
    version: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: null,
    message: null,
    releasePageUrl: null,
    updatedAt: '2026-12-26T08:00:00.000Z',
    ...overrides,
  };
}

describe('DesktopUpdateStatusLine formatting helpers', () => {
  it('formats percent and byte sizes cleanly', () => {
    expect(formatUpdatePercent(null)).toBeNull();
    expect(formatUpdatePercent(37.4)).toBe('37%');
    expect(formatUpdatePercent(120)).toBe('100%');
    expect(formatUpdatePercent(-5)).toBe('0%');

    expect(formatUpdateBytes(0)).toBe('0 B');
    expect(formatUpdateBytes(512)).toBe('512 B');
    expect(formatUpdateBytes(2048)).toBe('2.0 KB');
    expect(formatUpdateBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('formats downloading label with percent or fallback bytes', () => {
    expect(
      formatDownloadingText(
        makeState({
          phase: 'downloading',
          version: '0.3.0',
          downloadedBytes: 37,
          totalBytes: 100,
          percent: 37,
        }),
      ),
    ).toBe('正在下载 v0.3.0 · 37%');

    expect(
      formatDownloadingText(
        makeState({
          phase: 'downloading',
          version: '0.3.0',
          downloadedBytes: 2 * 1024 * 1024,
          totalBytes: 0,
          percent: null,
        }),
      ),
    ).toBe('正在下载 v0.3.0 · 2.0 MB');
  });

  it('allows only http/https release page URLs', () => {
    expect(
      isSafeReleaseUrl('https://github.com/example/qiandu/releases/tag/v0.3.0'),
    ).toBe(true);
    expect(isSafeReleaseUrl('http://127.0.0.1:8080/release')).toBe(true);
    expect(isSafeReleaseUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeReleaseUrl('data:text/html,hi')).toBe(false);
    expect(isSafeReleaseUrl(null)).toBe(false);
  });
});

describe('DesktopUpdateStatusView four-phase rendering', () => {
  const noop = () => {};

  it('renders nothing when phase is idle', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({ phase: 'idle' }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(html).toBe('');
  });

  it('renders downloading progress with cancel button and role="status"', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({
          phase: 'downloading',
          version: '0.3.0',
          downloadedBytes: 370,
          totalBytes: 1000,
          percent: 37,
        }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('正在下载 v0.3.0 · 37%');
    expect(html).toContain('width:37%');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="取消下载更新"');
    expect(html).toContain('取消');
  });

  it('renders downloading bytes without percentage when percent is null', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({
          phase: 'downloading',
          version: '0.3.0',
          downloadedBytes: 1536 * 1024,
          totalBytes: 0,
          percent: null,
        }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(html).toContain('正在下载 v0.3.0 · 1.5 MB');
    expect(html).not.toContain('%');
  });

  it('renders staged ready state with restart button', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({
          phase: 'staged',
          version: '0.3.0',
          percent: 100,
        }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('v0.3.0 已就绪');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="立即重启并安装更新"');
    expect(html).toContain('立即重启');
  });

  it('renders error state with dismiss button and safe release link', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({
          phase: 'error',
          version: '0.3.0',
          message: 'SHA-256 校验未通过',
          releasePageUrl: 'https://github.com/example/qiandu/releases/v0.3.0',
        }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('更新失败：SHA-256 校验未通过');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="关闭更新失败提示"');
    expect(html).toContain('关闭');
    expect(html).toContain(
      'href="https://github.com/example/qiandu/releases/v0.3.0"',
    );
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('打开发布页');

    const unsafeHtml = renderToStaticMarkup(
      createElement(DesktopUpdateStatusView, {
        state: makeState({
          phase: 'error',
          message: '网络错误',
          releasePageUrl: 'javascript:alert(1)',
        }),
        busy: false,
        onAction: noop,
      }),
    );
    expect(unsafeHtml).not.toContain('<a ');
    expect(unsafeHtml).not.toContain('打开发布页');
  });
});
