import { expect, it } from 'vitest';
import { graphMastery, clusterCoverage } from './graph-domain.ts';

it('grades unrounded retrieval at both inclusive yellow boundaries and masks inactive states', () => {
  const grade = (r: number | null) => graphMastery('judged', r, 0.9);
  expect(
    [null, 0.6749, 0.675, 0.9, 0.9001].map((r) => grade(r).masteryColor),
  ).toEqual(['gray', 'red', 'yellow', 'yellow', 'green']);
  expect(grade(0.6749)).toMatchObject({
    masteryScore: 67,
    waitingForAdmission: true,
  });
  for (const status of ['paused_quota', 'candidate'] as const)
    expect(graphMastery(status, 1, 0.8)).toMatchObject({
      masteryColor: 'gray',
      masteryScore: null,
      waitingForAdmission: false,
    });
});
it('projects an again rating as red needs-relearn without a score and restores live retrieval after later ratings', () => {
  expect(graphMastery('judged', 1, 0.8, 'again')).toMatchObject({
    masteryScore: null,
    masteryColor: 'red',
    needsRelearn: true,
    waitingForAdmission: true,
  });
  expect(graphMastery('scheduled', 1, 0.8, 'again')).toMatchObject({
    masteryScore: null,
    masteryColor: 'red',
    needsRelearn: true,
    waitingForAdmission: false,
  });
  for (const rating of ['hard', 'good', 'easy'] as const) {
    expect(graphMastery('scheduled', 0.85, 0.8, rating)).toMatchObject({
      masteryScore: 85,
      masteryColor: 'green',
      needsRelearn: false,
    });
  }
  expect(graphMastery('judged', 1, 0.8)).toMatchObject({
    masteryScore: 100,
    masteryColor: 'green',
    needsRelearn: false,
  });
  expect(graphMastery('paused_quota', 1, 0.8, 'again')).toMatchObject({
    masteryScore: null,
    masteryColor: 'gray',
    needsRelearn: false,
  });
  expect(
    clusterCoverage(
      ['relearn'],
      new Map([['relearn', graphMastery('judged', 1, 0.8, 'again')]]),
    ),
  ).toEqual({ coverage: 1, hasRed: true, hasYellow: false });
});
it('counts distinct judged members including paused points, with both risk flags', () => {
  const members = new Map([
    ['a', graphMastery('scheduled', 0.1, 0.8)],
    ['b', graphMastery('judged', 0.7, 0.8)],
    ['c', graphMastery('candidate', null, 0.8)],
    ['d', graphMastery('paused_quota', 1, 0.8)],
  ]);
  expect(clusterCoverage(['a', 'b', 'a', 'c', 'd'], members)).toEqual({
    coverage: 0.75,
    hasRed: true,
    hasYellow: true,
  });
  expect(clusterCoverage([], members).coverage).toBe(0);
});
