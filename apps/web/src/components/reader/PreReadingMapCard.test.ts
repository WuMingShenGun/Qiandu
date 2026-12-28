import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PreReadingMapView } from '@qiandu/shared';
import { PreReadingMapCard } from './PreReadingMapCard.tsx';

const sampleMap: PreReadingMapView = {
  schemaVer: 1,
  promptVersion: 'prep-questions.v5',
  generatedAt: '2026-12-26T00:00:00.000Z',
  questions: [
    {
      questionKey: 'pr-1',
      stem: '为什么费力回想反而记得牢？',
      whyItMatters: '帮助建立对提取效应的直觉。',
      evidenceAnchors: [],
    },
    {
      questionKey: 'pr-2',
      stem: '隔多久复习一次更省力？',
      whyItMatters: null,
      evidenceAnchors: [],
    },
  ],
  stance: {
    questionKey: 'stance-1',
    stem: '反复重读和自我测验哪个更有效？',
    options: [
      { key: 'A', label: '反复重读' },
      { key: 'B', label: '自我测验' },
      { key: 'C', label: '暂无直觉' },
    ],
  },
};

describe('PreReadingMapCard', () => {
  it('renders graceful degradation when map is null', () => {
    const html = renderToStaticMarkup(
      createElement(PreReadingMapCard, {
        map: null,
        stanceAnswer: null,
        reclaimExempt: true,
        busy: false,
        onStance: () => {},
        onSkip: () => {},
      }),
    );
    expect(html).toContain('本章暂无读前设问，可直接开始阅读');
    expect(html).toContain('开始阅读');
    expect(html).not.toContain('required=""');
  });

  it('renders inquiry chain, three stance options with C fixed label, and optional reason input without required textarea', () => {
    const html = renderToStaticMarkup(
      createElement(PreReadingMapCard, {
        map: sampleMap,
        stanceAnswer: null,
        reclaimExempt: true,
        busy: false,
        onStance: () => {},
        onSkip: () => {},
      }),
    );
    expect(html).toContain('为什么费力回想反而记得牢？');
    expect(html).toContain('隔多久复习一次更省力？');
    expect(html).toContain('为什么值得想一想');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('反复重读');
    expect(html).toContain('自我测验');
    expect(html).toContain('暂无直觉');
    expect(html).toContain('aria-label="一句话理由（可选）"');
    expect(html).not.toMatch(/required(?:="")?/);
    expect(html).not.toContain('<textarea');
    expect(html).toContain('开始阅读');
    expect(html).toContain('记下我的直觉');
  });

  it('displays previously submitted stance answer and allows changing choice', () => {
    const html = renderToStaticMarkup(
      createElement(PreReadingMapCard, {
        map: sampleMap,
        stanceAnswer: {
          stanceKey: 'A',
          reason: '平时都靠多看几遍',
          answeredAt: '2026-12-26T01:00:00.000Z',
        },
        reclaimExempt: false,
        busy: false,
        onStance: () => {},
        onSkip: () => {},
      }),
    );
    expect(html).toContain('我的读前直觉：A · 平时都靠多看几遍');
    expect(html).toContain('读后将对照这段直觉回顾');
  });
});
