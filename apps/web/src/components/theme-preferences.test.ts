import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CognitiveSettingsSection } from './CognitiveSettingsSection.tsx';
import { ThemeCycleButton } from './ThemeCycleButton.tsx';

describe('three-state theme controls', () => {
  it('renders the shared cycle button with preference, resolved theme, and next action labels', () => {
    const html = renderToStaticMarkup(
      createElement(ThemeCycleButton, {
        className: 'theme-cycle',
        iconClassName: 'h-4 w-4',
      }),
    );
    expect(html).toContain('data-theme-toggle="cycle"');
    expect(html).toContain('data-theme-preference="system"');
    expect(html).toContain('data-theme-resolved="light"');
    expect(html).toContain(
      'aria-label="当前主题：跟随系统（当前浅色）；点击切换至浅色"',
    );
    expect(html).toContain(
      'title="当前主题：跟随系统（当前浅色）；点击切换至浅色"',
    );
    expect(html).toContain('aria-hidden="true"');
  });

  it('renders the settings segmented three-state selector and dark PDF dim toggle', () => {
    const html = renderToStaticMarkup(createElement(CognitiveSettingsSection));
    expect(html).toContain('阅读与复习');
    expect(html).toContain('界面主题');
    expect(html).toContain('深色 PDF 柔和调暗');
    expect(html).toContain('跟随系统 · 实际生效：浅色');

    const buttons = Array.from(
      html.matchAll(
        /<button\b[^>]*data-theme-preference-choice="[^"]+"[^>]*>/g,
      ),
      (match) => match[0],
    );
    expect(buttons).toHaveLength(3);
    expect(
      buttons.map(
        (tag) => /data-theme-preference-choice="([^"]+)"/.exec(tag)?.[1],
      ),
    ).toEqual(['system', 'light', 'dark']);
    expect(
      buttons.filter((tag) => tag.includes('aria-checked="true"')),
    ).toHaveLength(1);
    expect(buttons[0]).toContain('aria-checked="true"');
    expect(buttons[1]).toContain('aria-checked="false"');
    expect(buttons[2]).toContain('aria-checked="false"');
    expect(buttons[0]).toContain('tabindex="0"');
    expect(buttons[1]).toContain('tabindex="-1"');
    expect(buttons[2]).toContain('tabindex="-1"');
    expect(html).toContain('>跟随系统</button>');
    expect(html).toContain('>浅色</button>');
    expect(html).toContain('>深色</button>');

    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="界面主题偏好"');
    expect(html).toContain('data-theme-dim-toggle="checkbox"');
    expect(html).toContain('data-theme-status');
  });
});
