import {
  computeMasteryColor,
  computeMasteryScore,
  type FsrsRating,
  type KnowledgeObjectStatus,
} from '@qiandu/shared';

export function graphMastery(
  status: KnowledgeObjectStatus,
  value: number | null,
  targetRetention: number,
  lastRating?: FsrsRating | null,
) {
  const active = status === 'judged' || status === 'scheduled';
  const retrievability = active ? value : null;
  const needsRelearn = active && lastRating === 'again';
  return {
    status,
    retrievability,
    masteryScore: needsRelearn ? null : computeMasteryScore(retrievability),
    masteryColor: needsRelearn
      ? ('red' as const)
      : computeMasteryColor(retrievability, targetRetention),
    needsRelearn,
    waitingForAdmission: status === 'judged',
  };
}

export function clusterCoverage(
  ids: readonly string[],
  members: ReadonlyMap<
    string,
    Pick<ReturnType<typeof graphMastery>, 'status' | 'masteryColor'>
  >,
) {
  const points = [...new Set(ids)].flatMap((id) => members.get(id) ?? []);
  const judged = points.filter((point) => point.status !== 'candidate');
  return {
    coverage: points.length ? judged.length / points.length : 0,
    hasRed: points.some((point) => point.masteryColor === 'red'),
    hasYellow: points.some((point) => point.masteryColor === 'yellow'),
  };
}
