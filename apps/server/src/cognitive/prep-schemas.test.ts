import { expect, it } from 'vitest';
import { validateExtraction, validateQuestions } from './prep-schemas.ts';

it('accepts an extraction with no reading units, objects or edges', () => {
  expect(
    validateExtraction({ readingUnits: [], objects: [], edges: [] }),
  ).toEqual({
    ok: true,
    value: { readingUnits: [], objects: [], edges: [] },
  });
});

it('accepts an extraction whose objects array is empty', () => {
  const anchor = { physicalPage: 1, quote: 'Active recall.' };
  expect(
    validateExtraction({
      readingUnits: [{ title: null, startAnchor: anchor, endAnchor: anchor }],
      objects: [],
      edges: [],
    }),
  ).toEqual({
    ok: true,
    value: {
      readingUnits: [{ title: null, startAnchor: anchor, endAnchor: anchor }],
      objects: [],
      edges: [],
    },
  });
});

it('parses missing or null stance as null and accepts valid A/B/C stance', () => {
  expect(validateQuestions({ questions: [] })).toEqual({
    ok: true,
    value: { questions: [], stance: null, clusters: [], edges: [] },
  });
  expect(validateQuestions({ questions: [], stance: null })).toEqual({
    ok: true,
    value: { questions: [], stance: null, clusters: [], edges: [] },
  });
  const stance = {
    questionKey: 'stance-1',
    stem: '重复阅读和自我测验哪个更有效？',
    options: [
      { key: 'A', label: '重复阅读' },
      { key: 'B', label: '自我测验' },
      { key: 'C', label: '暂无直觉' },
    ],
  };
  expect(validateQuestions({ questions: [], stance })).toEqual({
    ok: true,
    value: { questions: [], stance, clusters: [], edges: [] },
  });
});

it('rejects malformed stance options or empty stance stem', () => {
  const wrongOrder = {
    questionKey: 'stance-1',
    stem: '问题',
    options: [
      { key: 'B', label: 'b' },
      { key: 'A', label: 'a' },
      { key: 'C', label: '暂无直觉' },
    ],
  };
  expect(validateQuestions({ questions: [], stance: wrongOrder }).ok).toBe(
    false,
  );
  const missingC = {
    questionKey: 'stance-1',
    stem: '问题',
    options: [
      { key: 'A', label: 'a' },
      { key: 'B', label: 'b' },
    ],
  };
  expect(validateQuestions({ questions: [], stance: missingC }).ok).toBe(false);
  const extraOption = {
    questionKey: 'stance-1',
    stem: '问题',
    options: [
      { key: 'A', label: 'a' },
      { key: 'B', label: 'b' },
      { key: 'C', label: '暂无直觉' },
      { key: 'C', label: '多一条' },
    ],
  };
  expect(validateQuestions({ questions: [], stance: extraOption }).ok).toBe(
    false,
  );
  const emptyStem = {
    questionKey: 'stance-1',
    stem: '   ',
    options: [
      { key: 'A', label: 'a' },
      { key: 'B', label: 'b' },
      { key: 'C', label: '暂无直觉' },
    ],
  };
  expect(validateQuestions({ questions: [], stance: emptyStem }).ok).toBe(
    false,
  );
});
