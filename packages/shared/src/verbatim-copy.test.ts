import { expect, it } from 'vitest';
import { detectVerbatimCopy } from './verbatim-copy.ts';

const quote = 'Memory becomes more durable through repeated retrieval.';

it.each([
  ['a short term', 'retrieval helps', false],
  ['twelve to thirty four copied characters', quote.slice(0, 34), false],
  [
    'a qualifying quote below half of the answer',
    `${quote} ${'own synthesis '.repeat(8)}`,
    false,
  ],
  [
    'a thirty five character quote one character below half',
    `${quote.slice(0, 35)}${'x'.repeat(36)}`,
    false,
  ],
  [
    'a thirty five character quote that is exactly half',
    `${quote.slice(0, 35)}${'x'.repeat(35)}`,
    true,
  ],
  ['a full copied answer', quote, true],
])('%s', (_name, answer, detected) => {
  expect(detectVerbatimCopy(answer, [quote]).detected).toBe(detected);
});

it('merges overlapping and duplicated matches without double counting', () => {
  const head = 'abcdefghijklmnopqrst';
  const middle = 'uvwxyzABCDEFGHIJKLMN';
  const tail = 'OPQRSTUVWXYZ01234567';
  const answer = `${head}${middle}${tail}`;
  const overlap = detectVerbatimCopy(answer, [
    `${head}${middle}`,
    `${middle}${tail}`,
  ]);
  expect(overlap).toMatchObject({ detected: true, matchedLength: 60 });
  expect(overlap.spans).toEqual([[0, 60]]);
  const duplicated = detectVerbatimCopy(answer, [
    `${head}${middle}`,
    `${head}${middle}`,
  ]);
  expect(duplicated.matchedLength).toBe(40);
  // Naive summing would count 80 of 160 characters and falsely trigger.
  const padded = `${answer}${'own words '.repeat(10)}`;
  expect(padded.length).toBe(160);
  expect(
    detectVerbatimCopy(padded, [`${head}${middle}`, `${middle}${tail}`])
      .detected,
  ).toBe(false);
});

it('adds disjoint spans and normalizes Chinese and English text', () => {
  const first =
    '主动回忆通过练习巩固记忆并且让知识在长时间内保持可提取的状态而不只是短时记住';
  const second =
    '提取后及时反馈可以纠正错误并且让下一次提取更加准确从而避免同样的误解反复出现';
  const answer = `${first}中间${second}${'自己的理解'.repeat(3)}`;
  const detection = detectVerbatimCopy(answer, [`${first}\n${second}`]);
  expect(detection).toMatchObject({ detected: true, matchedLength: 76 });
  expect(detection.spans).toEqual([
    [0, 38],
    [40, 78],
  ]);
  const source = 'retrieval practice helps recall every single day';
  expect(
    detectVerbatimCopy(
      'ＲＥＴＲＩＥＶＡＬ\n practice  helps recall every single day',
      [source],
    ).detected,
  ).toBe(true);
  expect(
    detectVerbatimCopy('ＲＥＴＲＩＥＶＡＬ\n practice helps', [source])
      .detected,
  ).toBe(false);
});
