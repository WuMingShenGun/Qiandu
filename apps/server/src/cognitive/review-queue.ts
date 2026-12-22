export interface Cluster {
  id: string;
  importance: number;
  ids: string[];
}

function byImportance(a: Cluster, b: Cluster) {
  return b.importance - a.importance || a.id.localeCompare(b.id);
}

export function admitPool(
  pool: { id: string; judgedAt: string }[],
  clusters: Cluster[],
  dailyNew: number,
  remaining: number,
) {
  const pending = new Map(pool.map((point) => [point.id, point.judgedAt]));
  const ordered = clusters
    .map((cluster) => ({
      ...cluster,
      last:
        cluster.ids
          .map((id) => pending.get(id) ?? '')
          .sort()
          .at(-1) ?? '',
    }))
    .sort((a, b) => a.last.localeCompare(b.last) || byImportance(a, b));
  const admitted: string[] = [];
  for (const cluster of ordered) {
    const ids = cluster.ids.filter((id) => pending.has(id));
    if (ids.length > remaining && dailyNew !== 5) return admitted;
    for (const id of ids.slice(0, remaining)) {
      admitted.push(id);
      pending.delete(id);
      remaining--;
    }
    if (!remaining) return admitted;
  }
  const isolated = [...pending].sort(
    ([a, time], [b, other]) => time.localeCompare(other) || a.localeCompare(b),
  );
  return admitted.concat(isolated.slice(0, remaining).map(([id]) => id));
}
interface DuePoint {
  id: string;
  dueAt: string;
  lastRating: string;
  stability: number;
}
const ratings = ['again', 'hard', 'good', 'easy'];
function byPriority(a: DuePoint, b: DuePoint) {
  return (
    a.dueAt.localeCompare(b.dueAt) ||
    ratings.indexOf(a.lastRating) - ratings.indexOf(b.lastRating) ||
    a.stability - b.stability ||
    a.id.localeCompare(b.id)
  );
}

export function dueGroups<T extends DuePoint>(due: T[], clusters: Cluster[]) {
  const available = new Map(due.map((point) => [point.id, point]));
  // Rank before assigning shared members so earlier assignments cannot move a cluster.
  const ranked = clusters
    .map((cluster) => ({
      ...cluster,
      points: cluster.ids
        .flatMap((id) => available.get(id) ?? [])
        .sort(byPriority),
    }))
    .filter((group) => group.points.length)
    .sort(
      (a, b) =>
        a.points[0]!.dueAt.localeCompare(b.points[0]!.dueAt) ||
        byImportance(a, b),
    );
  const groups: { clusterId: string | null; points: T[] }[] = [];
  for (const group of ranked) {
    const points = group.points.filter((point) => available.delete(point.id));
    if (points.length) groups.push({ clusterId: group.id, points });
  }
  for (const point of available.values())
    groups.push({ clusterId: null, points: [point] });
  return groups.sort((a, b) => byPriority(a.points[0]!, b.points[0]!));
}
