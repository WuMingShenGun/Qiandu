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

const nowIso = '2026-03-01T00:00:00.000Z';
const future = '2026-03-03T00:00:00.000Z';
const postponed = {
  nowIso,
  dueAt: future,
  postponedUntilAt: future,
  vacationPaused: false,
};

function coverageWithCandidate(point: ReturnType<typeof graphMastery>) {
  return clusterCoverage(
    ['point', 'candidate'],
    new Map([
      ['point', point],
      ['candidate', graphMastery('candidate', null, 0.8)],
    ]),
  );
}

it('treats exactly 60% as yellow at 80% target despite floating-point multiplication', () => {
  expect(graphMastery('scheduled', 0.6, 0.8, 'good', postponed)).toMatchObject({
    masteryColor: 'yellow',
    exempt: false,
  });
});

it.each([{ postponedUntilAt: nowIso }, { dueAt: nowIso }, { dueAt: null }])(
  'restores red risk when the postponement or due date is no longer future: %o',
  (dates) => {
    const point = graphMastery('scheduled', 0.58, 0.8, 'good', {
      ...postponed,
      ...dates,
    });
    expect(point).toMatchObject({ exempt: false, inFreezeWindow: false });
    expect(coverageWithCandidate(point).hasRed).toBe(true);
  },
);

it('suppresses yellow risk during the buffer without marking yellow or green points exempt', () => {
  const yellow = graphMastery('scheduled', 0.675, 0.9, 'good', postponed);
  expect(yellow).toMatchObject({ masteryColor: 'yellow', exempt: false });
  expect(coverageWithCandidate(yellow)).toEqual({
    coverage: 0.5,
    hasRed: false,
    hasYellow: false,
  });
  expect(graphMastery('scheduled', 0.95, 0.9, 'good', postponed)).toMatchObject(
    {
      masteryColor: 'green',
      exempt: false,
    },
  );
});

it('silences low retrieval during vacation even without postponement', () => {
  const point = graphMastery('scheduled', 0.61, 0.9, 'good', {
    nowIso,
    vacationPaused: true,
    postponedUntilAt: null,
    dueAt: nowIso,
  });
  expect(point.exempt).toBe(true);
  expect(coverageWithCandidate(point).hasRed).toBe(false);
});

it('keeps low retrieval and judged coverage while postponement silences red risk', () => {
  const overdue = graphMastery('scheduled', 0.58, 0.8, 'good', {
    ...postponed,
    dueAt: '2026-02-28T00:00:00.000Z',
    postponedUntilAt: null,
  });
  expect(overdue).toMatchObject({ exempt: false, masteryColor: 'red' });
  expect(coverageWithCandidate(overdue)).toEqual({
    coverage: 0.5,
    hasRed: true,
    hasYellow: false,
  });
  const frozen = graphMastery('scheduled', 0.58, 0.8, 'good', postponed);
  expect(frozen).toMatchObject({
    exempt: true,
    retrievability: 0.58,
    masteryScore: 58,
    masteryColor: 'red',
  });
  expect(coverageWithCandidate(frozen)).toEqual({
    coverage: 0.5,
    hasRed: false,
    hasYellow: false,
  });
});
