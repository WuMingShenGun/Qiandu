import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CompanionCursor } from '@qiandu/shared';
import { CompanionSyncBanners } from './CompanionSyncBanners.tsx';

const cursor: CompanionCursor = {
  chapterId: 'ch2',
  chapterTitle: '第二章 记忆提取',
  clusterId: null,
  clusterIndex: null,
  clusterTotal: 0,
  unitId: null,
  beatIndex: null,
  beatTotal: null,
  phase: 'chapter_opening',
  trackMode: 'read_guided',
  tempTrackOverride: null,
  intensity: 'standard',
  activeHintLevel: 'none',
  physicalPage: 7,
};

const baseProps = {
  viewportChapter: {
    id: 'ch1',
    title: '第一章 缓存一致性',
    chapterIndex: 0,
  },
  cursor,
  currentPhysicalPage: 2,
  busy: false,
  onSwitchChapterHere: () => undefined,
  onNewThreadHere: () => undefined,
};

describe('CompanionSyncBanners', () => {
  it('hides the jump action when no jump handler is provided', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, baseProps),
    );
    expect(html).toContain('data-companion-paused-banner="true"');
    expect(html).toContain('此对话停在《第二章 记忆提取》第 7 页');
    expect(html).not.toContain('跳转过去');
    expect(html).not.toContain('data-companion-jump-paused');
  });

  it('renders the jump action only when a real handler is supplied', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        onJumpToPausedPage: () => undefined,
      }),
    );
    expect(html).toContain('data-companion-jump-paused="true"');
    expect(html).toContain('跳转过去 ↗');
    expect(html).toContain('把当前对话切到这里');
    expect(html).toContain('新开对话读第 1 章');
  });

  it('renders a dismissible non-blocking lesson upgrade banner only when prep is available', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        needsLessonUpgrade: true,
        prepAvailable: true,
        onUpgradeLesson: () => undefined,
        onDismissLessonUpgrade: () => undefined,
      }),
    );
    expect(html).toContain('data-companion-lesson-upgrade-banner="true"');
    expect(html).toContain('不会影响已有笔记与复习记录');
    expect(html).toContain('一键升级教案');
    expect(html).toContain('data-companion-lesson-dismiss="true"');
    const unavailable = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        needsLessonUpgrade: true,
        prepAvailable: false,
        onUpgradeLesson: () => undefined,
        onDismissLessonUpgrade: () => undefined,
      }),
    );
    expect(unavailable).not.toContain('data-companion-lesson-upgrade-banner');
  });

  it('hides the lesson upgrade banner when prep availability is not confirmed', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        needsLessonUpgrade: true,
        onUpgradeLesson: () => undefined,
        onDismissLessonUpgrade: () => undefined,
      }),
    );
    expect(html).not.toContain('data-companion-lesson-upgrade-banner');
  });

  it('suppresses the paused banner while reading inside the active beat span', () => {
    const activeCursor: CompanionCursor = {
      ...cursor,
      chapterId: 'ch1',
      chapterTitle: '第一章 缓存一致性',
      phase: 'beat_reading',
      physicalPage: 2,
    };
    const activeBeatSpan = {
      startAnchor: {
        kind: 'quote' as const,
        physicalPage: 2,
        printedPage: '2',
        layerType: 'native' as const,
        startOffset: 0,
        endOffset: 4,
        quote: '第一拍',
        contextBefore: '',
        contextAfter: '',
      },
      endAnchor: {
        kind: 'quote' as const,
        physicalPage: 3,
        printedPage: '3',
        layerType: 'native' as const,
        startOffset: 0,
        endOffset: 4,
        quote: '第一拍尾',
        contextBefore: '',
        contextAfter: '',
      },
      startPhysicalPage: 2,
      endPhysicalPage: 3,
      beatIndex: 1,
      beatTotal: 1,
      clusterIndex: 1,
      clusterTotal: 1,
      clusterId: 'c1',
      unitId: 'u1',
    };
    const within = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        cursor: activeCursor,
        activeBeatSpan,
        currentPhysicalPage: 3,
      }),
    );
    expect(within).not.toContain('data-companion-paused-banner');
    expect(within).not.toContain('此对话停在第');
    const outside = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        cursor: activeCursor,
        activeBeatSpan,
        currentPhysicalPage: 5,
      }),
    );
    expect(outside).toContain('data-companion-paused-banner="true"');
    expect(outside).toContain('此对话停在');
  });

  it('hides the dismiss button when no dismiss handler is provided', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        needsLessonUpgrade: true,
        prepAvailable: true,
        onUpgradeLesson: () => undefined,
      }),
    );
    expect(html).toContain('data-companion-lesson-upgrade-banner="true"');
    expect(html).toContain('data-companion-lesson-upgrade="true"');
    expect(html).not.toContain('data-companion-lesson-dismiss');
    expect(html).not.toContain('关闭');
  });

  it('hides the lesson upgrade banner when no upgrade handler is provided', () => {
    const html = renderToStaticMarkup(
      createElement(CompanionSyncBanners, {
        ...baseProps,
        needsLessonUpgrade: true,
        prepAvailable: true,
        onDismissLessonUpgrade: () => undefined,
      }),
    );
    expect(html).not.toContain('data-companion-lesson-upgrade-banner');
  });
});
