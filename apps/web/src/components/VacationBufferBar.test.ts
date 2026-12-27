import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReviewFreezeStateView } from '@qiandu/shared';
import { VacationBufferBar } from './VacationBufferBar.tsx';

function render(freezeState: ReviewFreezeStateView, busy = false) {
  return renderToStaticMarkup(
    createElement(VacationBufferBar, {
      freezeState,
      busy,
      onRefresh: () => undefined,
      onError: () => undefined,
    }),
  );
}

const forbiddenTerms = ['簇', '知识对象', 'FSRS', '检查点'];

describe('VacationBufferBar', () => {
  it('renders compact normal controls for starting vacation pause and postponing by book', () => {
    const html = render({
      vacationPausedAt: null,
      backlogSoftLandingUntilDay: null,
      isSoftLandingActive: false,
      effectiveDailyNew: 10,
      configuredDailyNew: 10,
    });
    expect(html).toContain('开启休假免扰');
    expect(html).toContain('按书顺延到期');
    expect(html).not.toContain('休假免扰中');
    expect(html).not.toContain('归来缓冲期');
    for (const term of forbiddenTerms) expect(html).not.toContain(term);
  });

  it('renders the warm vacation active banner with start date and resume button', () => {
    const html = render({
      vacationPausedAt: '2026-12-20T08:00:00.000Z',
      backlogSoftLandingUntilDay: null,
      isSoftLandingActive: false,
      effectiveDailyNew: 0,
      configuredDailyNew: 10,
    });
    expect(html).toContain('休假免扰中（始于 2026-12-20）');
    expect(html).toContain('复习到期日将在结束休假时自动顺延');
    expect(html).toContain('结束休假并恢复复习');
    expect(html).not.toContain('开启休假免扰');
    for (const term of forbiddenTerms) expect(html).not.toContain(term);
  });

  it('renders the soft-landing buffer bar with end date and early recovery action', () => {
    const html = render({
      vacationPausedAt: null,
      backlogSoftLandingUntilDay: '2026-12-28',
      isSoftLandingActive: true,
      effectiveDailyNew: 0,
      configuredDailyNew: 10,
    });
    expect(html).toContain('归来缓冲期（至 2026-12-28）');
    expect(html).toContain('暂停新知识点入队，优先清理待安排复习');
    expect(html).toContain('立即恢复每日新知');
    expect(html).toContain('按书顺延到期');
    for (const term of forbiddenTerms) expect(html).not.toContain(term);
  });
});
