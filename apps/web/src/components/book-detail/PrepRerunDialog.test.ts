import { expect, it } from 'vitest';
import { resolvePrepRerunOptions } from './PrepRerunDialog.tsx';

it('exposes stage2_only as the fourth option with independent availability gating', () => {
  const options = resolvePrepRerunOptions({
    questionsOnlyAvailable: false,
    stage2OnlyAvailable: true,
  });
  expect(options.map((option) => option.value)).toEqual([
    'questions_only',
    'stage2_only',
    'keep_history',
    'clear_history',
  ]);
  const questionsOnly = options.find((o) => o.value === 'questions_only')!;
  const stage2Only = options.find((o) => o.value === 'stage2_only')!;
  expect(questionsOnly.unavailable).toBe(true);
  expect(stage2Only.unavailable).toBe(false);
  expect(stage2Only.label).toBe('只重跑结构与出题');
  expect(stage2Only.displayDescription).toBe(
    '保留已提取的知识点与学习历史，只重新生成论点与回顾题。',
  );

  const stage2Disabled = resolvePrepRerunOptions({
    questionsOnlyAvailable: true,
    stage2OnlyAvailable: false,
  });
  expect(
    stage2Disabled.find((o) => o.value === 'questions_only')?.unavailable,
  ).toBe(false);
  expect(
    stage2Disabled.find((o) => o.value === 'stage2_only')?.unavailable,
  ).toBe(true);
  expect(
    stage2Disabled.find((o) => o.value === 'stage2_only')?.displayDescription,
  ).toContain('知识点');
});

it('warns that clearing history also removes graph corrections', () => {
  const clear = resolvePrepRerunOptions({}).find(
    (option) => option.value === 'clear_history',
  );
  expect(clear?.displayDescription).toContain(
    '你在知识图谱中手动标记的不相关节点、删边与合并修正记录也将一并清除',
  );
});
