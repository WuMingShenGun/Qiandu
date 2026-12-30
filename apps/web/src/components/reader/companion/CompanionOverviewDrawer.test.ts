import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CompanionOverviewDrawer } from './CompanionOverviewDrawer.tsx';

describe('CompanionOverviewDrawer offline state', () => {
  it('shows an offline notice and suppresses overview content while offline', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionOverviewDrawer, {
        bookId: 'book',
        chapterId: 'ch1',
        chapterTitle: '第一章',
        readingMode: 'cognitive',
        isOffline: true,
        busy: false,
        onClose: () => undefined,
        onPullNote: () => undefined,
      }),
    );
    expect(html).toContain('data-companion-overview-offline="true"');
    expect(html).toContain('离线状态下暂不可加载本章总览');
    expect(html).not.toContain('正在整理本章总览');
    expect(html).not.toContain('data-companion-overview-clusters');
    expect(html).toContain('离线状态下暂不可查看全书统合状态');
  });
});
