import { expect, it } from 'vitest';
import {
  chapterBadge,
  hasExtractedKnowledge,
  hasPreparedStructure,
  languageHint,
} from './prep-state.ts';

it('only counts already prepared chapters with a different output language', () => {
  const chapters = [
    { qaLanguageUsed: 'zh', preparedAt: 'now' },
    { qaLanguageUsed: 'zh', preparedAt: null },
    { qaLanguageUsed: null, preparedAt: null },
  ] as const;
  expect(languageHint(chapters, 'zh', 'en')).toBeNull();
  expect(languageHint(chapters, 'book', 'zh')).toBeNull();
  expect(languageHint(chapters, 'book', 'en')).toBe(
    '已有 1 章按旧语言备课，如需改用新语言请手动重跑备课',
  );
});

it('detects chapters with reusable prepared structure for questions_only', () => {
  expect(
    hasPreparedStructure({
      preparedAt: '2026-12-17T00:00:00.000Z',
      objectCount: 2,
      clusterCount: 0,
    }),
  ).toBe(true);
  expect(
    hasPreparedStructure({
      preparedAt: '2026-12-17T00:00:00.000Z',
      objectCount: 0,
      clusterCount: 1,
    }),
  ).toBe(true);
  expect(
    hasPreparedStructure({
      preparedAt: '2026-12-17T00:00:00.000Z',
      objectCount: 0,
      clusterCount: 0,
    }),
  ).toBe(false);
  expect(
    hasPreparedStructure({
      preparedAt: null,
      objectCount: 3,
      clusterCount: 1,
    }),
  ).toBe(false);
});

it('detects chapters with extracted units and objects for stage2_only even without preparedAt', () => {
  expect(hasExtractedKnowledge({ unitCount: 1, objectCount: 3 })).toBe(true);
  expect(hasExtractedKnowledge({ unitCount: 0, objectCount: 3 })).toBe(false);
  expect(hasExtractedKnowledge({ unitCount: 1, objectCount: 0 })).toBe(false);
});

it('shows all chapter states and usable counts', () => {
  const states = [
    'not_started',
    'queued',
    'extracting',
    'clustering',
    'qc',
    'ready',
    'partial_available',
    'needs_ocr',
    'failed',
  ] as const;
  expect(
    states.map((status) =>
      chapterBadge({
        status,
        totalClusters: 5,
        usableClusters: 3,
        errorCode: null,
      }),
    ),
  ).toEqual([
    '未备课',
    '备课中',
    '备课中',
    '备课中',
    '备课中',
    '已备课',
    '部分可用（3/5 个论点已就绪）',
    '需先 OCR',
    '失败',
  ]);
});
