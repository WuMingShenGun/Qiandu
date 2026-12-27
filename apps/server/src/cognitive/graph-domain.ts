import {
  computeMasteryColor,
  computeMasteryScore,
  type FsrsRating,
  type GraphObject,
  type KnowledgeObjectStatus,
} from '@qiandu/shared';

export function graphMastery(
  status: KnowledgeObjectStatus,
  value: number | null,
  targetRetention: number,
  lastRating?: FsrsRating | null,
  schedule?: {
    vacationPaused: boolean;
    nowIso: string;
    dueAt: string | null;
    postponedUntilAt: string | null;
  },
) {
  const active = status === 'judged' || status === 'scheduled';
  const retrievability = active ? value : null;
  const needsRelearn = active && lastRating === 'again';
  const inFreezeWindow =
    !!schedule &&
    (schedule.vacationPaused ||
      (schedule.postponedUntilAt !== null &&
        schedule.postponedUntilAt > schedule.nowIso &&
        schedule.dueAt !== null &&
        schedule.dueAt > schedule.nowIso));
  // Use the unrounded 0.75 × target boundary before the 'again' display override.
  const retrievalColor = computeMasteryColor(retrievability, targetRetention);
  return {
    status,
    retrievability,
    inFreezeWindow,
    exempt: inFreezeWindow && retrievalColor === 'red',
    masteryScore: needsRelearn ? null : computeMasteryScore(retrievability),
    masteryColor: needsRelearn ? ('red' as const) : retrievalColor,
    needsRelearn,
    waitingForAdmission: status === 'judged',
  };
}

export type CoverageMember = Pick<
  GraphObject,
  'status' | 'masteryColor' | 'exempt' | 'inFreezeWindow'
>;

export function clusterCoverage(
  ids: readonly string[],
  members: ReadonlyMap<string, CoverageMember>,
) {
  const points = [...new Set(ids)].flatMap((id) => members.get(id) ?? []);
  const judged = points.filter((point) => point.status !== 'candidate');
  return {
    coverage: points.length ? judged.length / points.length : 0,
    hasRed: points.some(
      (point) => !point.exempt && point.masteryColor === 'red',
    ),
    hasYellow: points.some(
      (point) =>
        !point.exempt &&
        !point.inFreezeWindow &&
        point.masteryColor === 'yellow',
    ),
  };
}
