import type { QuoteAnchor } from '@qiandu/shared';
import {
  compareAnchorStart,
  compareClustersByBookOrder,
} from './anchor-order.ts';

export interface CompanionPlannerCluster {
  readonly id: string;
  readonly clusterSeq: number;
  readonly claim: string;
  readonly importance: number;
  readonly anchors: readonly QuoteAnchor[];
  readonly unitIds: readonly string[];
  readonly objectIds: readonly string[];
}

export interface CompanionPlannerUnit {
  readonly id: string;
  readonly unitIndex: number;
  readonly startAnchor: QuoteAnchor;
  readonly endAnchor: QuoteAnchor;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
}

export interface CompanionPlannerObject {
  readonly id: string;
  readonly statement: string;
  readonly importance: number;
  readonly anchors: readonly QuoteAnchor[];
}

interface CompanionPlannerInput {
  readonly clusters: readonly CompanionPlannerCluster[];
  readonly units: readonly CompanionPlannerUnit[];
  readonly isolatedObjects: readonly CompanionPlannerObject[];
}

export interface CompanionBeatPlan {
  readonly beatIndex: number;
  readonly beatTotal: number;
  readonly startAnchor: QuoteAnchor;
  readonly endAnchor: QuoteAnchor;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly unitId: string | null;
  readonly unitIds: readonly string[];
  readonly isFinal: boolean;
}

export interface CompanionClusterPlan {
  readonly clusterId: string;
  readonly claim: string;
  readonly clusterSeq: number;
  readonly importance: number;
  readonly anchors: readonly QuoteAnchor[];
  readonly unitIds: readonly string[];
  readonly objectIds: readonly string[];
  readonly beats: readonly CompanionBeatPlan[];
}

interface CompanionOrphanChallengePlan {
  readonly objectId: string;
  readonly statement: string;
  readonly importance: number;
  readonly anchor: QuoteAnchor | null;
}

export interface CompanionChapterPlan {
  readonly mode: 'clusters' | 'unit_reading_with_checks' | 'unit_reading_only';
  readonly clusters: readonly CompanionClusterPlan[];
  readonly unitBeats: readonly CompanionBeatPlan[];
  readonly orphanChallenges: readonly CompanionOrphanChallengePlan[];
}

const MAX_CLUSTER_BEATS = 3;
const MIN_ORPHAN_OBJECTS_FOR_CHECKS = 3;
const MAX_ORPHAN_CHALLENGES = 2;

function sortedUnits(units: readonly CompanionPlannerUnit[]) {
  return [...units].sort(
    (left, right) =>
      left.unitIndex - right.unitIndex || left.id.localeCompare(right.id),
  );
}

function groupUnits(
  units: readonly CompanionPlannerUnit[],
  maxGroups: number,
): CompanionPlannerUnit[][] {
  if (units.length <= maxGroups) return units.map((unit) => [unit]);
  const base = Math.floor(units.length / maxGroups);
  const remainder = units.length % maxGroups;
  const groups: CompanionPlannerUnit[][] = [];
  let cursor = 0;
  for (let group = 0; group < maxGroups; group++) {
    const size = base + (group < remainder ? 1 : 0);
    groups.push(units.slice(cursor, cursor + size));
    cursor += size;
  }
  return groups;
}

function beatFromUnits(
  group: readonly CompanionPlannerUnit[],
  beatIndex: number,
  beatTotal: number,
  isFinal: boolean,
): CompanionBeatPlan {
  const first = group[0]!;
  const last = group[group.length - 1]!;
  return {
    beatIndex,
    beatTotal,
    startAnchor: first.startAnchor,
    endAnchor: last.endAnchor,
    startPhysicalPage: first.startPhysicalPage,
    endPhysicalPage: last.endPhysicalPage,
    unitId: first.id,
    unitIds: group.map((unit) => unit.id),
    isFinal,
  };
}

function beatsFromUnits(
  units: readonly CompanionPlannerUnit[],
  maxGroups: number,
): CompanionBeatPlan[] {
  const groups = groupUnits(sortedUnits(units), maxGroups);
  return groups.map((group, index) =>
    beatFromUnits(group, index + 1, groups.length, index === groups.length - 1),
  );
}

function anchorBounds(anchors: readonly QuoteAnchor[]) {
  if (!anchors.length) return null;
  let start = anchors[0]!;
  let end = anchors[0]!;
  for (const anchor of anchors.slice(1)) {
    if (compareAnchorStart(anchor, start) < 0) start = anchor;
    const anchorEnd = {
      physicalPage: anchor.physicalPage,
      startOffset: anchor.endOffset,
      endOffset: anchor.endOffset,
    };
    const currentEnd = {
      physicalPage: end.physicalPage,
      startOffset: end.endOffset,
      endOffset: end.endOffset,
    };
    if (compareAnchorStart(anchorEnd, currentEnd) > 0) end = anchor;
  }
  return { start, end };
}

function clusterUnits(
  cluster: CompanionPlannerCluster,
  units: readonly CompanionPlannerUnit[],
): CompanionPlannerUnit[] {
  const byId = new Map(units.map((unit) => [unit.id, unit]));
  const referenced = new Map<string, CompanionPlannerUnit>();
  for (const unitId of cluster.unitIds) {
    const unit = byId.get(unitId);
    if (unit) referenced.set(unit.id, unit);
  }
  if (referenced.size > 0) return sortedUnits([...referenced.values()]);
  const bounds = anchorBounds(cluster.anchors);
  if (!bounds) return [];
  const startPage = bounds.start.physicalPage;
  const endPage = bounds.end.physicalPage;
  const overlapping = units.filter(
    (unit) =>
      unit.startPhysicalPage <= endPage && unit.endPhysicalPage >= startPage,
  );
  return sortedUnits(overlapping);
}

function clusterBeats(
  cluster: CompanionPlannerCluster,
  units: readonly CompanionPlannerUnit[],
): CompanionBeatPlan[] {
  const resolved = clusterUnits(cluster, units);
  if (resolved.length > 0) return beatsFromUnits(resolved, MAX_CLUSTER_BEATS);
  const bounds = anchorBounds(cluster.anchors);
  if (!bounds) return [];
  return [
    {
      beatIndex: 1,
      beatTotal: 1,
      startAnchor: bounds.start,
      endAnchor: bounds.end,
      startPhysicalPage: bounds.start.physicalPage,
      endPhysicalPage: bounds.end.physicalPage,
      unitId: null,
      unitIds: [],
      isFinal: true,
    },
  ];
}

function orphanChallenges(
  objects: readonly CompanionPlannerObject[],
): CompanionOrphanChallengePlan[] {
  if (objects.length < MIN_ORPHAN_OBJECTS_FOR_CHECKS) return [];
  const ranked = [...objects].sort((left, right) => {
    const importanceDelta = right.importance - left.importance;
    if (importanceDelta !== 0) return importanceDelta;
    const leftAnchor = anchorBounds(left.anchors)?.start;
    const rightAnchor = anchorBounds(right.anchors)?.start;
    if (leftAnchor && rightAnchor) {
      const delta = compareAnchorStart(leftAnchor, rightAnchor);
      if (delta !== 0) return delta;
    } else if (leftAnchor) return -1;
    else if (rightAnchor) return 1;
    return left.id.localeCompare(right.id);
  });
  return ranked
    .slice(0, Math.min(MAX_ORPHAN_CHALLENGES, ranked.length))
    .map((object) => ({
      objectId: object.id,
      statement: object.statement,
      importance: object.importance,
      anchor: anchorBounds(object.anchors)?.start ?? null,
    }));
}

export function planCompanionChapter(
  input: CompanionPlannerInput,
): CompanionChapterPlan {
  const units = sortedUnits(input.units);
  if (input.clusters.length > 0) {
    const ordered = [...input.clusters].sort((left, right) =>
      compareClustersByBookOrder(
        {
          anchors: left.anchors,
          importance: left.importance,
          seq: left.clusterSeq,
          id: left.id,
        },
        {
          anchors: right.anchors,
          importance: right.importance,
          seq: right.clusterSeq,
          id: right.id,
        },
      ),
    );
    const clusters = ordered.map((cluster): CompanionClusterPlan => {
      const beats = clusterBeats(cluster, units);
      const resolvedUnitIds = [
        ...new Set(beats.flatMap((beat) => beat.unitIds)),
      ];
      return {
        clusterId: cluster.id,
        claim: cluster.claim,
        clusterSeq: cluster.clusterSeq,
        importance: cluster.importance,
        anchors: cluster.anchors,
        unitIds: resolvedUnitIds,
        objectIds: cluster.objectIds,
        beats,
      };
    });
    return {
      mode: 'clusters',
      clusters,
      unitBeats: [],
      orphanChallenges: [],
    };
  }
  const unitBeats = units.map((unit, index) =>
    beatFromUnits([unit], index + 1, units.length, index === units.length - 1),
  );
  const orphan = orphanChallenges(input.isolatedObjects);
  return {
    mode: orphan.length > 0 ? 'unit_reading_with_checks' : 'unit_reading_only',
    clusters: [],
    unitBeats,
    orphanChallenges: orphan,
  };
}
