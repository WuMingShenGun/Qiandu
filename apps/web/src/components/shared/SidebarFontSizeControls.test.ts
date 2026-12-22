import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { SidebarFontSizeControls } from './SidebarFontSizeControls.tsx';

it('renders compact A- / A+ controls with current tier indicator and accessible labels', () => {
  const html = renderToStaticMarkup(createElement(SidebarFontSizeControls));
  expect(html).toContain('data-sidebar-font-size-controls="true"');
  expect(html).toContain('role="group"');
  expect(html).toContain('aria-label="阅读字号"');
  expect(html).toContain('data-sidebar-font-size-action="decrease"');
  expect(html).toContain('data-sidebar-font-size-action="increase"');
  expect(html).toContain('aria-label="减小字号（当前：标准）"');
  expect(html).toContain('aria-label="增大字号（当前：标准）"');
  expect(html).toContain('title="减小字号 · 当前：标准"');
  expect(html).toContain('title="增大字号 · 当前：标准"');
  expect(html).toContain('data-sidebar-font-size-label="true"');
  expect(html).toContain('>标准</span>');
  expect(html).toContain('A-');
  expect(html).toContain('A+');
  expect(html).not.toMatch(
    /data-sidebar-font-size-action="(?:decrease|increase)"[^>]*\sdisabled(?:=""|\s|>)/,
  );
});
