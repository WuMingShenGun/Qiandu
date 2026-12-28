import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeAnchorSpanOverlapRatio,
  type ApplyGraphCorrectionRequest,
  type ApplyGraphCorrectionResponse,
  type BookChapterSummary,
  type DerivedExcludedNodeView,
  type GraphCorrectionLayer,
  type GraphMergePreview,
  type HiddenGraphItemsResponse,
  type KnowledgeObjectStatus,
  type ManualDeletedEdgeView,
  type ManualHiddenNodeView,
  type PendingMergeConfirmationView,
  type QuoteAnchor,
  type ResolveMergeCorrectionRequest,
  type ResolveMergeCorrectionResponse,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  ACTIVE_CHAPTER_SQL,
  INACTIVE_CHAPTER_SQL,
} from './active-chapter-sql.ts';
import { rebalanceBookQuota } from './book-quota.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import {
  activeBook,
  sessionError,
  type SessionContext,
} from './reading-progress-service.ts';

const REVERSIBLE_OVERLAP_THRESHOLD = 0.5;
const MERGE_OVERLAP_THRESHOLD = 0.85;
const MIN_CLUSTER_ACTIVE_CHILDREN = 3;

interface CorrectionRow {
  id: string;
  book_id: string;
  action_type: 'hide_node' | 'merge_node' | 'delete_edge';
  target_layer: GraphCorrectionLayer;
  target_id: string;
  secondary_id: string | null;
  anchor_fingerprint_json: string;
  statement_snapshot: string | null;
  payload_json: string;
  review_status: 'applied' | 'needs_confirm' | 'revoked';
  revoked_at: string | null;
  created_at: string;
}

interface CorrectionPayload {
  cascadeObjectIds?: string[];
  chapterId?: string | null;
  chapterIds?: string[];
  relationType?: string;
  fromAnchors?: QuoteAnchor[];
  toAnchors?: QuoteAnchor[];
  secondaryStatementSnapshot?: string | null;
  fsrsSourceId?: string | null;
  keptStability?: number | null;
  mergedStability?: number | null;
  candidatePrimaryId?: string | null;
  candidateSecondaryId?: string | null;
  primaryOverlap?: number;
  secondaryOverlap?: number;
  confirmReason?: PendingMergeConfirmationView['reason'];
  revokeReason?: string;
}

interface MergeFingerprint {
  primary: QuoteAnchor[];
  secondary: QuoteAnchor[];
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseAnchors(raw: string | null | undefined): QuoteAnchor[] {
  const parsed = parseJson<unknown>(raw, []);
  return Array.isArray(parsed) ? (parsed as QuoteAnchor[]) : [];
}

function parseMergeFingerprint(raw: string): MergeFingerprint {
  const parsed = parseJson<unknown>(raw, null);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as { primary?: unknown; secondary?: unknown };
    return {
      primary: Array.isArray(record.primary)
        ? (record.primary as QuoteAnchor[])
        : [],
      secondary: Array.isArray(record.secondary)
        ? (record.secondary as QuoteAnchor[])
        : [],
    };
  }
  return { primary: [], secondary: [] };
}

function edgeKey(
  layer: string,
  sourceId: string,
  targetId: string,
  edgeType: string,
): string {
  return `${layer}\0${sourceId}\0${targetId}\0${edgeType}`;
}

function dedupeAnchors(
  left: readonly QuoteAnchor[],
  right: readonly QuoteAnchor[],
): QuoteAnchor[] {
  const seen = new Set<string>();
  const result: QuoteAnchor[] = [];
  for (const anchor of [...left, ...right]) {
    const key = `${anchor.physicalPage}:${anchor.layerType}:${anchor.startOffset}:${anchor.endOffset}:${anchor.quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(anchor);
  }
  return result;
}

function parseStability(stateJson: string | null | undefined): number {
  if (!stateJson) return -1;
  const parsed = parseJson<{ stability?: unknown }>(stateJson, {});
  return typeof parsed.stability === 'number' &&
    Number.isFinite(parsed.stability)
    ? parsed.stability
    : -1;
}

export function getHiddenGraphIds(db: DatabaseSync, bookId: string) {
  const l1 = new Set<string>();
  const l2 = new Set<string>();
  const rows = db
    .prepare(
      `SELECT action_type, target_layer, target_id, secondary_id, payload_json
       FROM graph_corrections
       WHERE book_id = ? AND review_status = 'applied' AND revoked_at IS NULL
         AND action_type IN ('hide_node', 'merge_node')`,
    )
    .all(bookId) as unknown as Array<
    Pick<
      CorrectionRow,
      | 'action_type'
      | 'target_layer'
      | 'target_id'
      | 'secondary_id'
      | 'payload_json'
    >
  >;
  for (const row of rows) {
    if (row.action_type === 'hide_node') {
      if (row.target_layer === 'l1') {
        l1.add(row.target_id);
        const payload = parseJson<CorrectionPayload>(row.payload_json, {});
        for (const childId of payload.cascadeObjectIds ?? []) {
          if (typeof childId === 'string' && childId) l2.add(childId);
        }
      } else {
        l2.add(row.target_id);
      }
    } else if (row.action_type === 'merge_node' && row.secondary_id) {
      if (row.target_layer === 'l1') l1.add(row.secondary_id);
      else l2.add(row.secondary_id);
    }
  }
  return { l1, l2 };
}

export function getDeletedEdgeKeys(
  db: DatabaseSync,
  bookId: string,
): Set<string> {
  const keys = new Set<string>();
  const rows = db
    .prepare(
      `SELECT target_layer, target_id, secondary_id, statement_snapshot, payload_json
       FROM graph_corrections
       WHERE book_id = ? AND action_type = 'delete_edge'
         AND review_status = 'applied' AND revoked_at IS NULL`,
    )
    .all(bookId) as unknown as Array<
    Pick<
      CorrectionRow,
      | 'target_layer'
      | 'target_id'
      | 'secondary_id'
      | 'statement_snapshot'
      | 'payload_json'
    >
  >;
  for (const row of rows) {
    if (!row.secondary_id) continue;
    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    const relationType = payload.relationType ?? row.statement_snapshot ?? '';
    if (!relationType) continue;
    keys.add(
      edgeKey(row.target_layer, row.target_id, row.secondary_id, relationType),
    );
  }
  return keys;
}

function findClustersContainingObject(
  db: DatabaseSync,
  bookId: string,
  objectIds: readonly string[],
): string[] {
  if (!objectIds.length) return [];
  const rows = db
    .prepare(
      `SELECT DISTINCT id FROM argument_clusters
       WHERE book_id = ? AND is_orphaned = 0
         AND EXISTS (
           SELECT 1 FROM json_each(child_object_ids_json) member
           WHERE member.value IN (SELECT value FROM json_each(?))
         )`,
    )
    .all(bookId, JSON.stringify([...new Set(objectIds)])) as Array<{
    id: string;
  }>;
  return rows.map((row) => String(row.id));
}

function countClusterChildrenState(
  db: DatabaseSync,
  bookId: string,
  childIds: readonly string[],
) {
  const uniqueIds = [...new Set(childIds)];
  if (!uniqueIds.length) return { activeCount: 0, orphanedOrMissing: 0 };
  const serialized = JSON.stringify(uniqueIds);
  const activeRow = db
    .prepare(
      `SELECT count(*) AS n
       FROM knowledge_objects ko
       LEFT JOIN book_chapters ch ON ch.id = ko.chapter_id AND ch.book_id = ko.book_id
       WHERE ko.book_id = ?
         AND ko.id IN (SELECT value FROM json_each(?))
         AND ko.is_orphaned = 0
         AND ko.status != 'disabled'
         AND (ch.id IS NULL OR (${ACTIVE_CHAPTER_SQL}))
         AND ${visibleL2Sql('ko')}`,
    )
    .get(bookId, serialized) as { n: number };
  const presentRow = db
    .prepare(
      `SELECT count(*) AS n
       FROM knowledge_objects ko
       WHERE ko.book_id = ?
         AND ko.id IN (SELECT value FROM json_each(?))
         AND ko.is_orphaned = 0`,
    )
    .get(bookId, serialized) as { n: number };
  return {
    activeCount: Number(activeRow.n),
    orphanedOrMissing: uniqueIds.length - Number(presentRow.n),
  };
}

function recomputeClusterStaleInTx(
  db: DatabaseSync,
  bookId: string,
  clusterIds: readonly string[],
  nowIso: string,
  options: {
    allowClear?: boolean;
    priorActiveCounts?: ReadonlyMap<string, number>;
  } = {},
) {
  const uniqueClusters = [...new Set(clusterIds)];
  const readCluster = db.prepare(
    `SELECT id, child_object_ids_json, stale, is_orphaned
     FROM argument_clusters WHERE book_id = ? AND id = ?`,
  );
  const updateStale = db.prepare(
    'UPDATE argument_clusters SET stale = ?, updated_at = ? WHERE book_id = ? AND id = ?',
  );
  for (const clusterId of uniqueClusters) {
    const row = readCluster.get(bookId, clusterId) as
      | {
          id: string;
          child_object_ids_json: string;
          stale: number;
          is_orphaned: number;
        }
      | undefined;
    if (!row || row.is_orphaned) continue;
    const childIds = parseJson<string[]>(row.child_object_ids_json, []);
    const { activeCount, orphanedOrMissing } = countClusterChildrenState(
      db,
      bookId,
      childIds,
    );
    if (activeCount < MIN_CLUSTER_ACTIVE_CHILDREN) {
      if (!row.stale) updateStale.run(1, nowIso, bookId, clusterId);
      continue;
    }
    const priorActive = options.priorActiveCounts?.get(clusterId);
    if (
      options.allowClear &&
      row.stale &&
      orphanedOrMissing === 0 &&
      (priorActive === undefined || priorActive < MIN_CLUSTER_ACTIVE_CHILDREN)
    ) {
      updateStale.run(0, nowIso, bookId, clusterId);
    }
  }
}

function snapshotClusterActiveCounts(
  db: DatabaseSync,
  bookId: string,
  clusterIds: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const readCluster = db.prepare(
    'SELECT child_object_ids_json FROM argument_clusters WHERE book_id = ? AND id = ?',
  );
  for (const clusterId of new Set(clusterIds)) {
    const row = readCluster.get(bookId, clusterId) as
      { child_object_ids_json: string } | undefined;
    if (!row) continue;
    const childIds = parseJson<string[]>(row.child_object_ids_json, []);
    counts.set(
      clusterId,
      countClusterChildrenState(db, bookId, childIds).activeCount,
    );
  }
  return counts;
}

function readNodeForLayer(
  db: DatabaseSync,
  bookId: string,
  layer: GraphCorrectionLayer,
  id: string,
) {
  if (layer === 'l2') {
    const row = db
      .prepare(
        `SELECT id, book_id, chapter_id, statement, anchors_json, status, importance, is_orphaned
         FROM knowledge_objects WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          book_id: string;
          chapter_id: string;
          statement: string;
          anchors_json: string;
          status: KnowledgeObjectStatus;
          importance: number;
          is_orphaned: number;
        }
      | undefined;
    if (row) {
      if (row.book_id !== bookId)
        sessionError(422, 'Cross-book node correction is not allowed.');
      return {
        layer: 'l2' as const,
        id: row.id,
        chapterId: row.chapter_id,
        statement: row.statement,
        anchors: parseAnchors(row.anchors_json),
        status: row.status,
        importance: Number(row.importance),
        isOrphaned: !!row.is_orphaned,
        childObjectIds: [] as string[],
      };
    }
    const wrongLayer = db
      .prepare('SELECT book_id FROM argument_clusters WHERE id = ?')
      .get(id) as { book_id: string } | undefined;
    if (wrongLayer)
      sessionError(422, 'Cross-layer node correction is not allowed.');
    sessionError(404, `Knowledge object not found: ${id}`);
  }
  const row = db
    .prepare(
      `SELECT id, book_id, chapter_id, claim, anchors_json, child_object_ids_json, importance, is_orphaned
       FROM argument_clusters WHERE id = ?`,
    )
    .get(id) as
    | {
        id: string;
        book_id: string;
        chapter_id: string;
        claim: string;
        anchors_json: string;
        child_object_ids_json: string;
        importance: number;
        is_orphaned: number;
      }
    | undefined;
  if (row) {
    if (row.book_id !== bookId)
      sessionError(422, 'Cross-book node correction is not allowed.');
    return {
      layer: 'l1' as const,
      id: row.id,
      chapterId: row.chapter_id,
      statement: row.claim,
      anchors: parseAnchors(row.anchors_json),
      status: null,
      importance: Number(row.importance),
      isOrphaned: !!row.is_orphaned,
      childObjectIds: parseJson<string[]>(row.child_object_ids_json, []),
    };
  }
  const wrongLayer = db
    .prepare('SELECT book_id FROM knowledge_objects WHERE id = ?')
    .get(id) as { book_id: string } | undefined;
  if (wrongLayer)
    sessionError(422, 'Cross-layer node correction is not allowed.');
  sessionError(404, `Argument cluster not found: ${id}`);
}

function repointEdgesInTx(
  db: DatabaseSync,
  bookId: string,
  layer: GraphCorrectionLayer,
  primaryId: string,
  secondaryId: string,
) {
  const edges = db
    .prepare(
      `SELECT id, source_id, target_id, edge_type
       FROM knowledge_edges
       WHERE book_id = ? AND layer = ? AND (source_id = ? OR target_id = ?)`,
    )
    .all(bookId, layer, secondaryId, secondaryId) as unknown as Array<{
    id: string;
    source_id: string;
    target_id: string;
    edge_type: string;
  }>;
  const existingKeys = new Set(
    (
      db
        .prepare(
          `SELECT id, source_id, target_id, edge_type
           FROM knowledge_edges WHERE book_id = ? AND layer = ?`,
        )
        .all(bookId, layer) as unknown as Array<{
        id: string;
        source_id: string;
        target_id: string;
        edge_type: string;
      }>
    )
      .filter(
        (edge) =>
          edge.source_id !== secondaryId && edge.target_id !== secondaryId,
      )
      .map((edge) =>
        edgeKey(layer, edge.source_id, edge.target_id, edge.edge_type),
      ),
  );
  const delEdge = db.prepare('DELETE FROM knowledge_edges WHERE id = ?');
  const updEdge = db.prepare(
    'UPDATE knowledge_edges SET source_id = ?, target_id = ? WHERE id = ?',
  );
  for (const edge of edges) {
    const newSource =
      edge.source_id === secondaryId ? primaryId : edge.source_id;
    const newTarget =
      edge.target_id === secondaryId ? primaryId : edge.target_id;
    if (newSource === newTarget) {
      delEdge.run(edge.id);
      continue;
    }
    const key = edgeKey(layer, newSource, newTarget, edge.edge_type);
    if (existingKeys.has(key)) {
      delEdge.run(edge.id);
      continue;
    }
    existingKeys.add(key);
    updEdge.run(newSource, newTarget, edge.id);
  }
}

interface ReviewItemRow {
  id: string;
  book_id: string;
  knowledge_object_id: string;
  fsrs_state_json: string;
  baseline_before_today_json: string | null;
  last_judged_local_day: string | null;
  admitted_local_day: string | null;
  due_at: string;
  last_verdict: string | null;
  last_rating: string | null;
  consecutive_easy: number;
  baseline_easy: number;
  is_stabilized: number;
  first_reviewed_at: string | null;
  postponed_until_at: string | null;
}

function executeL2MergeInTx(
  db: DatabaseSync,
  bookId: string,
  primaryId: string,
  secondaryId: string,
  nowIso: string,
): {
  mergePreview: GraphMergePreview;
  affectedClusterIds: string[];
  primaryAnchors: QuoteAnchor[];
  secondaryAnchors: QuoteAnchor[];
  primaryStatement: string;
  secondaryStatement: string;
  chapterIds: string[];
} {
  const primary = readNodeForLayer(db, bookId, 'l2', primaryId);
  const secondary = readNodeForLayer(db, bookId, 'l2', secondaryId);
  if (primary.isOrphaned || secondary.isOrphaned)
    sessionError(409, 'Cannot merge orphaned knowledge objects.');

  const primaryItem = db
    .prepare(
      `SELECT * FROM review_items WHERE book_id = ? AND knowledge_object_id = ?`,
    )
    .get(bookId, primaryId) as ReviewItemRow | undefined;
  const secondaryItem = db
    .prepare(
      `SELECT * FROM review_items WHERE book_id = ? AND knowledge_object_id = ?`,
    )
    .get(bookId, secondaryId) as ReviewItemRow | undefined;

  const primaryStability = parseStability(primaryItem?.fsrs_state_json);
  const secondaryStability = parseStability(secondaryItem?.fsrs_state_json);
  const useSecondaryFsrs =
    secondaryItem !== undefined && secondaryStability > primaryStability;
  const fsrsSourceId = useSecondaryFsrs
    ? secondaryId
    : primaryItem !== undefined
      ? primaryId
      : null;

  if (primaryItem && secondaryItem) {
    db.prepare(
      'UPDATE review_logs SET review_item_id = ? WHERE book_id = ? AND review_item_id = ?',
    ).run(primaryItem.id, bookId, secondaryItem.id);
    if (useSecondaryFsrs) {
      db.prepare(
        `UPDATE review_items SET
           fsrs_state_json = ?,
           baseline_before_today_json = ?,
           last_judged_local_day = ?,
           admitted_local_day = ?,
           due_at = ?,
           last_verdict = ?,
           last_rating = ?,
           consecutive_easy = ?,
           baseline_easy = ?,
           is_stabilized = ?,
           first_reviewed_at = ?,
           postponed_until_at = ?,
           state_version = state_version + 1,
           updated_at = ?
         WHERE id = ?`,
      ).run(
        secondaryItem.fsrs_state_json,
        secondaryItem.baseline_before_today_json,
        secondaryItem.last_judged_local_day,
        secondaryItem.admitted_local_day,
        secondaryItem.due_at,
        secondaryItem.last_verdict,
        secondaryItem.last_rating,
        secondaryItem.consecutive_easy,
        secondaryItem.baseline_easy,
        secondaryItem.is_stabilized,
        secondaryItem.first_reviewed_at,
        secondaryItem.postponed_until_at,
        nowIso,
        primaryItem.id,
      );
    }
    db.prepare('DELETE FROM review_items WHERE id = ?').run(secondaryItem.id);
  } else if (!primaryItem && secondaryItem) {
    db.prepare(
      `UPDATE review_items SET knowledge_object_id = ?, state_version = state_version + 1, updated_at = ? WHERE id = ?`,
    ).run(primaryId, nowIso, secondaryItem.id);
  }

  db.prepare('DELETE FROM review_leases WHERE object_id = ?').run(secondaryId);
  db.prepare(
    'DELETE FROM review_deferrals WHERE book_id = ? AND object_id = ?',
  ).run(bookId, secondaryId);

  const nextStatus =
    primary.status === 'candidate' &&
    secondary.status !== null &&
    secondary.status !== 'candidate' &&
    secondary.status !== 'disabled'
      ? secondary.status
      : primary.status;

  const unionAnchors = dedupeAnchors(primary.anchors, secondary.anchors);
  db.prepare(
    `UPDATE knowledge_objects
     SET anchors_json = ?, status = ?, state_version = state_version + 1, updated_at = ?
     WHERE book_id = ? AND id = ?`,
  ).run(JSON.stringify(unionAnchors), nextStatus, nowIso, bookId, primaryId);

  repointEdgesInTx(db, bookId, 'l2', primaryId, secondaryId);

  const affectedClusters = db
    .prepare(
      `SELECT id, child_object_ids_json, child_snapshots_json
       FROM argument_clusters
       WHERE book_id = ? AND is_orphaned = 0
         AND (
           EXISTS (SELECT 1 FROM json_each(child_object_ids_json) m WHERE m.value IN (?, ?))
           OR EXISTS (SELECT 1 FROM json_each(child_snapshots_json) s WHERE json_extract(s.value, '$.id') = ?)
         )`,
    )
    .all(bookId, primaryId, secondaryId, secondaryId) as unknown as Array<{
    id: string;
    child_object_ids_json: string;
    child_snapshots_json: string;
  }>;

  const updateCluster = db.prepare(
    `UPDATE argument_clusters SET child_object_ids_json = ?, child_snapshots_json = ?, updated_at = ? WHERE id = ?`,
  );
  for (const cluster of affectedClusters) {
    const rawIds = parseJson<string[]>(cluster.child_object_ids_json, []);
    const nextIds = [
      ...new Set(rawIds.map((id) => (id === secondaryId ? primaryId : id))),
    ];
    const rawSnapshots = parseJson<Array<{ id: string; [k: string]: unknown }>>(
      cluster.child_snapshots_json,
      [],
    );
    const hasPrimarySnapshot = rawSnapshots.some(
      (snap) => snap.id === primaryId,
    );
    const nextSnapshots = rawSnapshots
      .map((snap) =>
        snap.id === secondaryId
          ? hasPrimarySnapshot
            ? null
            : { ...snap, id: primaryId }
          : snap,
      )
      .filter((snap): snap is NonNullable<typeof snap> => snap !== null);
    updateCluster.run(
      JSON.stringify(nextIds),
      JSON.stringify(nextSnapshots),
      nowIso,
      cluster.id,
    );
  }

  return {
    mergePreview: {
      targetLayer: 'l2',
      keptId: primaryId,
      mergedId: secondaryId,
      fsrsSourceId,
      keptStability: primaryStability >= 0 ? primaryStability : null,
      mergedStability: secondaryStability >= 0 ? secondaryStability : null,
    },
    affectedClusterIds: affectedClusters.map((cluster) => cluster.id),
    primaryAnchors: primary.anchors,
    secondaryAnchors: secondary.anchors,
    primaryStatement: primary.statement,
    secondaryStatement: secondary.statement,
    chapterIds: [...new Set([primary.chapterId, secondary.chapterId])],
  };
}

function executeL1MergeInTx(
  db: DatabaseSync,
  bookId: string,
  primaryId: string,
  secondaryId: string,
  nowIso: string,
): {
  mergePreview: GraphMergePreview;
  affectedClusterIds: string[];
  primaryAnchors: QuoteAnchor[];
  secondaryAnchors: QuoteAnchor[];
  primaryStatement: string;
  secondaryStatement: string;
  chapterIds: string[];
} {
  const primaryRow = db
    .prepare(
      `SELECT id, book_id, chapter_id, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, is_orphaned
       FROM argument_clusters WHERE id = ?`,
    )
    .get(primaryId) as
    | {
        id: string;
        book_id: string;
        chapter_id: string;
        claim: string;
        anchors_json: string;
        unit_ids_json: string;
        child_object_ids_json: string;
        child_snapshots_json: string;
        is_orphaned: number;
      }
    | undefined;
  const secondaryRow = db
    .prepare(
      `SELECT id, book_id, chapter_id, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, is_orphaned
       FROM argument_clusters WHERE id = ?`,
    )
    .get(secondaryId) as typeof primaryRow;

  // Reuse readNodeForLayer to emit consistent 422/404 for cross-book/cross-layer/missing
  const primaryMeta = readNodeForLayer(db, bookId, 'l1', primaryId);
  const secondaryMeta = readNodeForLayer(db, bookId, 'l1', secondaryId);
  if (
    !primaryRow ||
    !secondaryRow ||
    primaryMeta.isOrphaned ||
    secondaryMeta.isOrphaned
  )
    sessionError(409, 'Cannot merge orphaned argument clusters.');

  const unionAnchors = dedupeAnchors(
    primaryMeta.anchors,
    secondaryMeta.anchors,
  );
  const unionUnits = [
    ...new Set([
      ...parseJson<string[]>(primaryRow.unit_ids_json, []),
      ...parseJson<string[]>(secondaryRow.unit_ids_json, []),
    ]),
  ];
  const unionChildren = [
    ...new Set([
      ...parseJson<string[]>(primaryRow.child_object_ids_json, []),
      ...parseJson<string[]>(secondaryRow.child_object_ids_json, []),
    ]),
  ];
  const primarySnaps = parseJson<Array<{ id: string; [k: string]: unknown }>>(
    primaryRow.child_snapshots_json,
    [],
  );
  const secondarySnaps = parseJson<Array<{ id: string; [k: string]: unknown }>>(
    secondaryRow.child_snapshots_json,
    [],
  );
  const seenSnapIds = new Set<string>();
  const unionSnapshots = [...primarySnaps, ...secondarySnaps].filter((snap) => {
    if (seenSnapIds.has(snap.id)) return false;
    seenSnapIds.add(snap.id);
    return true;
  });

  db.prepare(
    `UPDATE argument_clusters
     SET anchors_json = ?, unit_ids_json = ?, child_object_ids_json = ?, child_snapshots_json = ?, updated_at = ?
     WHERE book_id = ? AND id = ?`,
  ).run(
    JSON.stringify(unionAnchors),
    JSON.stringify(unionUnits),
    JSON.stringify(unionChildren),
    JSON.stringify(unionSnapshots),
    nowIso,
    bookId,
    primaryId,
  );

  repointEdgesInTx(db, bookId, 'l1', primaryId, secondaryId);

  return {
    mergePreview: {
      targetLayer: 'l1',
      keptId: primaryId,
      mergedId: secondaryId,
    },
    affectedClusterIds: [primaryId, secondaryId],
    primaryAnchors: primaryMeta.anchors,
    secondaryAnchors: secondaryMeta.anchors,
    primaryStatement: primaryMeta.statement,
    secondaryStatement: secondaryMeta.statement,
    chapterIds: [...new Set([primaryMeta.chapterId, secondaryMeta.chapterId])],
  };
}

export function applyGraphCorrection(
  { db, clock }: SessionContext,
  bookId: string,
  input: ApplyGraphCorrectionRequest,
): ApplyGraphCorrectionResponse {
  return withImmediateTransaction(db, () => {
    activeBook(db, bookId);
    const nowIso = clock.toIsoString();

    if (input.kind === 'hide_node') {
      const node = readNodeForLayer(
        db,
        bookId,
        input.targetLayer,
        input.targetId,
      );
      if (node.isOrphaned) sessionError(409, 'Cannot hide an orphaned node.');
      const hidden = getHiddenGraphIds(db, bookId);
      const alreadyHidden =
        input.targetLayer === 'l1'
          ? hidden.l1.has(input.targetId)
          : hidden.l2.has(input.targetId);
      if (alreadyHidden) sessionError(409, 'Node is already hidden.');

      const cascadeObjectIds =
        input.targetLayer === 'l1' && input.cascadeChildren !== false
          ? [...new Set(node.childObjectIds)].filter(
              (childId) => !hidden.l2.has(childId),
            )
          : [];
      const correctionId = randomUUID();
      const payload: CorrectionPayload = {
        chapterId: node.chapterId,
        ...(input.targetLayer === 'l1' ? { cascadeObjectIds } : {}),
      };
      db.prepare(
        `INSERT INTO graph_corrections(
           id, book_id, action_type, target_layer, target_id, secondary_id,
           anchor_fingerprint_json, statement_snapshot, payload_json, review_status, created_at
         ) VALUES (?, ?, 'hide_node', ?, ?, NULL, ?, ?, ?, 'applied', ?)`,
      ).run(
        correctionId,
        bookId,
        input.targetLayer,
        input.targetId,
        JSON.stringify(node.anchors),
        node.statement,
        JSON.stringify(payload),
        nowIso,
      );

      const affectedIds =
        input.targetLayer === 'l2' ? [input.targetId] : cascadeObjectIds;
      const affectedClusterIds = findClustersContainingObject(
        db,
        bookId,
        affectedIds,
      );
      if (
        input.targetLayer === 'l1' &&
        !affectedClusterIds.includes(input.targetId)
      ) {
        affectedClusterIds.push(input.targetId);
      }
      recomputeClusterStaleInTx(db, bookId, affectedClusterIds, nowIso);
      rebalanceBookQuota(db, bookId, nowIso);
      return {
        correctionId,
        kind: input.kind,
        affectedClusterIds,
      };
    }

    if (input.kind === 'restore_node') {
      let correctionId: string | null = null;
      const affectedObjectIds: string[] = [];
      const affectedClusterIds: string[] = [];

      if (input.targetLayer === 'l2' && input.targetId) {
        const directRow = db
          .prepare(
            `SELECT id FROM graph_corrections
             WHERE book_id = ? AND action_type = 'hide_node' AND target_layer = 'l2'
               AND target_id = ? AND review_status = 'applied' AND revoked_at IS NULL
               AND (? IS NULL OR id = ?)
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(
            bookId,
            input.targetId,
            input.correctionId ?? null,
            input.correctionId ?? null,
          ) as { id: string } | undefined;

        if (directRow) {
          correctionId = directRow.id;
          db.prepare(
            `UPDATE graph_corrections SET review_status = 'revoked', revoked_at = ? WHERE id = ?`,
          ).run(nowIso, directRow.id);
          affectedObjectIds.push(input.targetId);
        } else {
          const parentRows = db
            .prepare(
              `SELECT id, payload_json FROM graph_corrections
               WHERE book_id = ? AND action_type = 'hide_node' AND target_layer = 'l1'
                 AND review_status = 'applied' AND revoked_at IS NULL
                 AND (? IS NULL OR id = ?)`,
            )
            .all(
              bookId,
              input.correctionId ?? null,
              input.correctionId ?? null,
            ) as unknown as Array<{ id: string; payload_json: string }>;
          let removed = false;
          for (const parent of parentRows) {
            const payload = parseJson<CorrectionPayload>(
              parent.payload_json,
              {},
            );
            const list = payload.cascadeObjectIds ?? [];
            if (!list.includes(input.targetId)) continue;
            const nextPayload: CorrectionPayload = {
              ...payload,
              cascadeObjectIds: list.filter((id) => id !== input.targetId),
            };
            db.prepare(
              'UPDATE graph_corrections SET payload_json = ? WHERE id = ?',
            ).run(JSON.stringify(nextPayload), parent.id);
            correctionId = parent.id;
            affectedObjectIds.push(input.targetId);
            removed = true;
            break;
          }
          if (!removed)
            sessionError(404, 'Active hidden node correction not found.');
        }
      } else {
        const row = (
          input.correctionId
            ? db
                .prepare(
                  `SELECT id, target_layer, target_id, payload_json FROM graph_corrections
                   WHERE book_id = ? AND id = ? AND action_type = 'hide_node'
                     AND review_status = 'applied' AND revoked_at IS NULL`,
                )
                .get(bookId, input.correctionId)
            : db
                .prepare(
                  `SELECT id, target_layer, target_id, payload_json FROM graph_corrections
                   WHERE book_id = ? AND action_type = 'hide_node' AND target_layer = ?
                     AND target_id = ? AND review_status = 'applied' AND revoked_at IS NULL
                   ORDER BY created_at DESC LIMIT 1`,
                )
                .get(bookId, input.targetLayer ?? '', input.targetId ?? '')
        ) as
          | {
              id: string;
              target_layer: GraphCorrectionLayer;
              target_id: string;
              payload_json: string;
            }
          | undefined;
        if (!row) sessionError(404, 'Active hidden node correction not found.');
        correctionId = row.id;
        const payload = parseJson<CorrectionPayload>(row.payload_json, {});
        if (row.target_layer === 'l2') {
          affectedObjectIds.push(row.target_id);
        } else {
          affectedClusterIds.push(row.target_id);
          affectedObjectIds.push(...(payload.cascadeObjectIds ?? []));
        }

        const candidateClusters = [
          ...new Set([
            ...affectedClusterIds,
            ...findClustersContainingObject(db, bookId, affectedObjectIds),
          ]),
        ];
        const priorCounts = snapshotClusterActiveCounts(
          db,
          bookId,
          candidateClusters,
        );
        db.prepare(
          `UPDATE graph_corrections SET review_status = 'revoked', revoked_at = ? WHERE id = ?`,
        ).run(nowIso, row.id);
        recomputeClusterStaleInTx(db, bookId, candidateClusters, nowIso, {
          allowClear: true,
          priorActiveCounts: priorCounts,
        });
        rebalanceBookQuota(db, bookId, nowIso);
        return {
          correctionId,
          kind: input.kind,
          affectedClusterIds: candidateClusters,
        };
      }

      const candidateClusters = findClustersContainingObject(
        db,
        bookId,
        affectedObjectIds,
      );
      const priorCounts = snapshotClusterActiveCounts(
        db,
        bookId,
        candidateClusters,
      );
      // Note: single cascaded child restore already updated payload_json above
      recomputeClusterStaleInTx(db, bookId, candidateClusters, nowIso, {
        allowClear: true,
        priorActiveCounts: priorCounts,
      });
      rebalanceBookQuota(db, bookId, nowIso);
      return {
        correctionId,
        kind: input.kind,
        affectedClusterIds: candidateClusters,
      };
    }

    if (input.kind === 'deactivate_object') {
      const node = readNodeForLayer(db, bookId, 'l2', input.objectId);
      if (node.isOrphaned)
        sessionError(409, 'Cannot deactivate an orphaned object.');
      db.prepare(
        `UPDATE knowledge_objects SET status = 'disabled', state_version = state_version + 1, updated_at = ?
         WHERE book_id = ? AND id = ?`,
      ).run(nowIso, bookId, input.objectId);
      const affectedClusterIds = findClustersContainingObject(db, bookId, [
        input.objectId,
      ]);
      recomputeClusterStaleInTx(db, bookId, affectedClusterIds, nowIso);
      rebalanceBookQuota(db, bookId, nowIso);
      return {
        correctionId: null,
        kind: input.kind,
        affectedClusterIds,
      };
    }

    if (input.kind === 'activate_object') {
      const node = readNodeForLayer(db, bookId, 'l2', input.objectId);
      if (node.isOrphaned)
        sessionError(409, 'Cannot activate an orphaned object.');
      const reviewItem = db
        .prepare(
          `SELECT admitted_local_day, first_reviewed_at FROM review_items
           WHERE book_id = ? AND knowledge_object_id = ?`,
        )
        .get(bookId, input.objectId) as
        | {
            admitted_local_day: string | null;
            first_reviewed_at: string | null;
          }
        | undefined;
      const restoredStatus: KnowledgeObjectStatus = reviewItem
        ? reviewItem.admitted_local_day !== null ||
          reviewItem.first_reviewed_at !== null
          ? 'scheduled'
          : 'judged'
        : 'candidate';

      const affectedClusterIds = findClustersContainingObject(db, bookId, [
        input.objectId,
      ]);
      const priorCounts = snapshotClusterActiveCounts(
        db,
        bookId,
        affectedClusterIds,
      );
      db.prepare(
        `UPDATE knowledge_objects SET status = ?, state_version = state_version + 1, updated_at = ?
         WHERE book_id = ? AND id = ?`,
      ).run(restoredStatus, nowIso, bookId, input.objectId);
      recomputeClusterStaleInTx(db, bookId, affectedClusterIds, nowIso, {
        allowClear: true,
        priorActiveCounts: priorCounts,
      });
      rebalanceBookQuota(db, bookId, nowIso);
      return {
        correctionId: null,
        kind: input.kind,
        affectedClusterIds,
      };
    }

    if (input.kind === 'delete_edge') {
      const edgeRow = db
        .prepare(
          `SELECT id, evidence_anchor_json FROM knowledge_edges
           WHERE book_id = ? AND layer = ? AND source_id = ? AND target_id = ? AND edge_type = ?
           LIMIT 1`,
        )
        .get(
          bookId,
          input.targetLayer,
          input.fromId,
          input.toId,
          input.relationType,
        ) as { id: string; evidence_anchor_json: string } | undefined;
      const fromNode = readNodeForLayer(
        db,
        bookId,
        input.targetLayer,
        input.fromId,
      );
      const toNode = readNodeForLayer(
        db,
        bookId,
        input.targetLayer,
        input.toId,
      );
      if (!edgeRow) sessionError(404, 'Edge not found.');

      const existing = db
        .prepare(
          `SELECT id, payload_json, statement_snapshot FROM graph_corrections
           WHERE book_id = ? AND action_type = 'delete_edge' AND target_layer = ?
             AND target_id = ? AND secondary_id = ? AND review_status = 'applied' AND revoked_at IS NULL`,
        )
        .all(
          bookId,
          input.targetLayer,
          input.fromId,
          input.toId,
        ) as unknown as Array<{
        id: string;
        payload_json: string;
        statement_snapshot: string | null;
      }>;
      const dup = existing.find(
        (row) =>
          (parseJson<CorrectionPayload>(row.payload_json, {}).relationType ??
            row.statement_snapshot) === input.relationType,
      );
      if (dup) sessionError(409, 'Edge is already deleted.');

      const evidenceAnchor = parseJson<QuoteAnchor | null>(
        edgeRow.evidence_anchor_json,
        null,
      );
      const correctionId = randomUUID();
      const payload: CorrectionPayload = {
        relationType: input.relationType,
        fromAnchors: fromNode.anchors,
        toAnchors: toNode.anchors,
        chapterIds: [...new Set([fromNode.chapterId, toNode.chapterId])],
      };
      db.prepare(
        `INSERT INTO graph_corrections(
           id, book_id, action_type, target_layer, target_id, secondary_id,
           anchor_fingerprint_json, statement_snapshot, payload_json, review_status, created_at
         ) VALUES (?, ?, 'delete_edge', ?, ?, ?, ?, ?, ?, 'applied', ?)`,
      ).run(
        correctionId,
        bookId,
        input.targetLayer,
        input.fromId,
        input.toId,
        JSON.stringify(evidenceAnchor ? [evidenceAnchor] : []),
        input.relationType,
        JSON.stringify(payload),
        nowIso,
      );
      return {
        correctionId,
        kind: input.kind,
        affectedClusterIds: [],
      };
    }

    if (input.kind === 'restore_edge') {
      const result = db
        .prepare(
          `UPDATE graph_corrections
           SET review_status = 'revoked', revoked_at = ?
           WHERE book_id = ? AND id = ? AND action_type = 'delete_edge'
             AND review_status = 'applied' AND revoked_at IS NULL`,
        )
        .run(nowIso, bookId, input.correctionId);
      if (result.changes !== 1)
        sessionError(404, 'Active deleted edge correction not found.');
      return {
        correctionId: input.correctionId,
        kind: input.kind,
        affectedClusterIds: [],
      };
    }

    // merge_node
    if (input.primaryId === input.secondaryId)
      sessionError(400, 'Cannot merge a node into itself.');
    const hidden = getHiddenGraphIds(db, bookId);
    const hiddenSet = input.targetLayer === 'l1' ? hidden.l1 : hidden.l2;
    if (hiddenSet.has(input.primaryId) || hiddenSet.has(input.secondaryId))
      sessionError(409, 'Cannot merge a hidden or already merged node.');

    const merged =
      input.targetLayer === 'l2'
        ? executeL2MergeInTx(
            db,
            bookId,
            input.primaryId,
            input.secondaryId,
            nowIso,
          )
        : executeL1MergeInTx(
            db,
            bookId,
            input.primaryId,
            input.secondaryId,
            nowIso,
          );

    const correctionId = randomUUID();
    const fingerprint: MergeFingerprint = {
      primary: merged.primaryAnchors,
      secondary: merged.secondaryAnchors,
    };
    const payload: CorrectionPayload = {
      secondaryStatementSnapshot: merged.secondaryStatement,
      fsrsSourceId: merged.mergePreview.fsrsSourceId ?? null,
      keptStability: merged.mergePreview.keptStability ?? null,
      mergedStability: merged.mergePreview.mergedStability ?? null,
      chapterIds: merged.chapterIds,
    };
    db.prepare(
      `INSERT INTO graph_corrections(
         id, book_id, action_type, target_layer, target_id, secondary_id,
         anchor_fingerprint_json, statement_snapshot, payload_json, review_status, created_at
       ) VALUES (?, ?, 'merge_node', ?, ?, ?, ?, ?, ?, 'applied', ?)`,
    ).run(
      correctionId,
      bookId,
      input.targetLayer,
      input.primaryId,
      input.secondaryId,
      JSON.stringify(fingerprint),
      merged.primaryStatement,
      JSON.stringify(payload),
      nowIso,
    );

    recomputeClusterStaleInTx(db, bookId, merged.affectedClusterIds, nowIso);
    rebalanceBookQuota(db, bookId, nowIso);
    return {
      correctionId,
      kind: input.kind,
      mergePreview: merged.mergePreview,
      affectedClusterIds: merged.affectedClusterIds,
    };
  });
}

export function resolveGraphCorrection(
  { db, clock }: SessionContext,
  bookId: string,
  correctionId: string,
  input: ResolveMergeCorrectionRequest,
): ResolveMergeCorrectionResponse {
  return withImmediateTransaction(db, () => {
    activeBook(db, bookId);
    const nowIso = clock.toIsoString();
    const row = db
      .prepare(
        `SELECT * FROM graph_corrections
         WHERE book_id = ? AND id = ? AND action_type = 'merge_node'
           AND review_status = 'needs_confirm' AND revoked_at IS NULL`,
      )
      .get(bookId, correctionId) as CorrectionRow | undefined;
    if (!row) sessionError(404, 'Pending merge confirmation not found.');

    if (input.decision === 'cancel') {
      db.prepare(
        `UPDATE graph_corrections SET review_status = 'revoked', revoked_at = ? WHERE id = ?`,
      ).run(nowIso, correctionId);
      return {
        correctionId,
        status: 'revoked',
        affectedClusterIds: [],
      };
    }

    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    const primaryId = payload.candidatePrimaryId;
    const secondaryId = payload.candidateSecondaryId;
    if (!primaryId || !secondaryId || primaryId === secondaryId)
      sessionError(
        409,
        'Pending merge confirmation does not have distinct candidate nodes.',
      );
    const hidden = getHiddenGraphIds(db, bookId);
    const hiddenSet = row.target_layer === 'l1' ? hidden.l1 : hidden.l2;
    if (hiddenSet.has(primaryId) || hiddenSet.has(secondaryId))
      sessionError(409, 'Cannot merge a hidden or already merged node.');

    const merged =
      row.target_layer === 'l2'
        ? executeL2MergeInTx(db, bookId, primaryId, secondaryId, nowIso)
        : executeL1MergeInTx(db, bookId, primaryId, secondaryId, nowIso);

    const nextPayload: CorrectionPayload = {
      ...payload,
      secondaryStatementSnapshot: merged.secondaryStatement,
      fsrsSourceId: merged.mergePreview.fsrsSourceId ?? null,
      keptStability: merged.mergePreview.keptStability ?? null,
      mergedStability: merged.mergePreview.mergedStability ?? null,
      chapterIds: merged.chapterIds,
    };
    const nextFingerprint: MergeFingerprint = {
      primary: merged.primaryAnchors,
      secondary: merged.secondaryAnchors,
    };
    db.prepare(
      `UPDATE graph_corrections
       SET target_id = ?, secondary_id = ?, anchor_fingerprint_json = ?,
           statement_snapshot = ?, payload_json = ?, review_status = 'applied'
       WHERE id = ?`,
    ).run(
      primaryId,
      secondaryId,
      JSON.stringify(nextFingerprint),
      merged.primaryStatement,
      JSON.stringify(nextPayload),
      correctionId,
    );

    recomputeClusterStaleInTx(db, bookId, merged.affectedClusterIds, nowIso);
    rebalanceBookQuota(db, bookId, nowIso);
    return {
      correctionId,
      status: 'applied',
      mergePreview: merged.mergePreview,
      affectedClusterIds: merged.affectedClusterIds,
    };
  });
}

export function readPendingMergeConfirmations(
  db: DatabaseSync,
  bookId: string,
): PendingMergeConfirmationView[] {
  const rows = db
    .prepare(
      `SELECT id, target_layer, statement_snapshot, payload_json, created_at
       FROM graph_corrections
       WHERE book_id = ? AND action_type = 'merge_node'
         AND review_status = 'needs_confirm' AND revoked_at IS NULL
       ORDER BY created_at DESC, id`,
    )
    .all(bookId) as unknown as Array<
    Pick<
      CorrectionRow,
      | 'id'
      | 'target_layer'
      | 'statement_snapshot'
      | 'payload_json'
      | 'created_at'
    >
  >;
  const lookupL2 = db.prepare(
    'SELECT statement FROM knowledge_objects WHERE book_id = ? AND id = ?',
  );
  const lookupL1 = db.prepare(
    'SELECT claim AS statement FROM argument_clusters WHERE book_id = ? AND id = ?',
  );
  return rows.map((row) => {
    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    const lookup = row.target_layer === 'l2' ? lookupL2 : lookupL1;
    const primaryCandidate = payload.candidatePrimaryId
      ? (lookup.get(bookId, payload.candidatePrimaryId) as
          { statement: string } | undefined)
      : undefined;
    const secondaryCandidate = payload.candidateSecondaryId
      ? (lookup.get(bookId, payload.candidateSecondaryId) as
          { statement: string } | undefined)
      : undefined;
    return {
      correctionId: row.id,
      targetLayer: row.target_layer,
      primaryStatementSnapshot: row.statement_snapshot,
      secondaryStatementSnapshot: payload.secondaryStatementSnapshot ?? null,
      candidatePrimaryId: payload.candidatePrimaryId ?? null,
      candidatePrimaryStatement: primaryCandidate?.statement ?? null,
      candidateSecondaryId: payload.candidateSecondaryId ?? null,
      candidateSecondaryStatement: secondaryCandidate?.statement ?? null,
      primaryOverlap: payload.primaryOverlap ?? 0,
      secondaryOverlap: payload.secondaryOverlap ?? 0,
      reason: payload.confirmReason ?? 'low_overlap',
      createdAt: row.created_at,
    };
  });
}

export function readHiddenGraphItems(
  db: DatabaseSync,
  bookId: string,
): HiddenGraphItemsResponse {
  activeBook(db, bookId);
  const chapterTitles = new Map(
    (
      db
        .prepare('SELECT id, title FROM book_chapters WHERE book_id = ?')
        .all(bookId) as Array<{ id: string; title: string }>
    ).map((row) => [String(row.id), String(row.title)]),
  );
  const l2Lookup = db.prepare(
    'SELECT statement, chapter_id FROM knowledge_objects WHERE book_id = ? AND id = ?',
  );
  const l1Lookup = db.prepare(
    'SELECT claim AS statement, chapter_id FROM argument_clusters WHERE book_id = ? AND id = ?',
  );

  const activeCorrections = db
    .prepare(
      `SELECT id, action_type, target_layer, target_id, secondary_id, statement_snapshot, payload_json, created_at
       FROM graph_corrections
       WHERE book_id = ? AND review_status = 'applied' AND revoked_at IS NULL
         AND action_type IN ('hide_node', 'delete_edge')
       ORDER BY created_at DESC, id`,
    )
    .all(bookId) as unknown as Array<
    Pick<
      CorrectionRow,
      | 'id'
      | 'action_type'
      | 'target_layer'
      | 'target_id'
      | 'secondary_id'
      | 'statement_snapshot'
      | 'payload_json'
      | 'created_at'
    >
  >;

  const manualHiddenNodes: ManualHiddenNodeView[] = [];
  const manualDeletedEdges: ManualDeletedEdgeView[] = [];

  for (const row of activeCorrections) {
    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    if (row.action_type === 'hide_node') {
      const lookup = row.target_layer === 'l2' ? l2Lookup : l1Lookup;
      const node = lookup.get(bookId, row.target_id) as
        { statement: string; chapter_id: string } | undefined;
      const chapterId = node?.chapter_id ?? payload.chapterId ?? null;
      manualHiddenNodes.push({
        correctionId: row.id,
        targetLayer: row.target_layer,
        targetId: row.target_id,
        statement: node?.statement ?? row.statement_snapshot ?? '',
        chapterId,
        chapterTitle: chapterId ? (chapterTitles.get(chapterId) ?? null) : null,
        isCascadedChild: false,
        canRestore: true,
        createdAt: row.created_at,
      });
      if (row.target_layer === 'l1') {
        for (const childId of payload.cascadeObjectIds ?? []) {
          const child = l2Lookup.get(bookId, childId) as
            { statement: string; chapter_id: string } | undefined;
          const childChapterId = child?.chapter_id ?? chapterId;
          manualHiddenNodes.push({
            correctionId: row.id,
            targetLayer: 'l2',
            targetId: childId,
            statement: child?.statement ?? '',
            chapterId: childChapterId,
            chapterTitle: childChapterId
              ? (chapterTitles.get(childChapterId) ?? null)
              : null,
            isCascadedChild: true,
            canRestore: true,
            createdAt: row.created_at,
          });
        }
      }
    } else if (row.action_type === 'delete_edge' && row.secondary_id) {
      manualDeletedEdges.push({
        correctionId: row.id,
        targetLayer: row.target_layer,
        fromId: row.target_id,
        toId: row.secondary_id,
        relationType: payload.relationType ?? row.statement_snapshot ?? '',
        canRestore: true,
        createdAt: row.created_at,
      });
    }
  }

  const excludedL1 = db
    .prepare(
      `SELECT ac.id, ac.claim AS statement, ac.chapter_id, ch.title AS chapter_title, ch.section_kind
       FROM argument_clusters ac
       JOIN book_chapters ch ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
       WHERE ac.book_id = ? AND ac.is_orphaned = 0 AND ${INACTIVE_CHAPTER_SQL}
       ORDER BY ch.chapter_index, ac.cluster_seq, ac.id`,
    )
    .all(bookId) as Array<{
    id: string;
    statement: string;
    chapter_id: string;
    chapter_title: string;
    section_kind: string;
  }>;
  const excludedL2 = db
    .prepare(
      `SELECT ko.id, ko.statement, ko.chapter_id, ch.title AS chapter_title, ch.section_kind
       FROM knowledge_objects ko
       JOIN book_chapters ch ON ch.id = ko.chapter_id AND ch.book_id = ko.book_id
       WHERE ko.book_id = ? AND ko.is_orphaned = 0 AND ${INACTIVE_CHAPTER_SQL}
       ORDER BY ch.chapter_index, ko.chapter_seq, ko.id`,
    )
    .all(bookId) as Array<{
    id: string;
    statement: string;
    chapter_id: string;
    chapter_title: string;
    section_kind: string;
  }>;

  const derivedExcludedNodes: DerivedExcludedNodeView[] = [
    ...excludedL1.map((row) => ({
      targetLayer: 'l1' as const,
      targetId: String(row.id),
      statement: String(row.statement),
      chapterId: String(row.chapter_id),
      chapterTitle: String(row.chapter_title),
      source: (row.section_kind !== 'content'
        ? 'non_content_chapter'
        : 'prep_disabled_chapter') as DerivedExcludedNodeView['source'],
      canRestore: false as const,
    })),
    ...excludedL2.map((row) => ({
      targetLayer: 'l2' as const,
      targetId: String(row.id),
      statement: String(row.statement),
      chapterId: String(row.chapter_id),
      chapterTitle: String(row.chapter_title),
      source: (row.section_kind !== 'content'
        ? 'non_content_chapter'
        : 'prep_disabled_chapter') as DerivedExcludedNodeView['source'],
      canRestore: false as const,
    })),
  ];

  return {
    bookId,
    manualHiddenNodes,
    manualDeletedEdges,
    derivedExcludedNodes,
  };
}

interface ActiveCandidateNode {
  id: string;
  anchors: QuoteAnchor[];
}

function loadActiveCandidatesForLayer(
  db: DatabaseSync,
  bookId: string,
  layer: GraphCorrectionLayer,
): ActiveCandidateNode[] {
  const rows = (
    layer === 'l2'
      ? db
          .prepare(
            `SELECT id, anchors_json FROM knowledge_objects
             WHERE book_id = ? AND is_orphaned = 0`,
          )
          .all(bookId)
      : db
          .prepare(
            `SELECT id, anchors_json FROM argument_clusters
             WHERE book_id = ? AND is_orphaned = 0`,
          )
          .all(bookId)
  ) as Array<{ id: string; anchors_json: string }>;
  return rows.map((row) => ({
    id: String(row.id),
    anchors: parseAnchors(row.anchors_json),
  }));
}

function findBestOverlapMatch(
  fingerprint: readonly QuoteAnchor[],
  candidates: readonly ActiveCandidateNode[],
): { id: string | null; ratio: number } {
  let bestId: string | null = null;
  let bestRatio = 0;
  for (const candidate of candidates) {
    const ratio = computeAnchorSpanOverlapRatio(fingerprint, candidate.anchors);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestId = candidate.id;
    }
  }
  return { id: bestId, ratio: bestRatio };
}

function correctionTouchesChapter(
  row: CorrectionRow,
  payload: CorrectionPayload,
  chapter: BookChapterSummary,
  candidatesById: ReadonlyMap<string, { chapterId: string }>,
): boolean {
  if (payload.chapterId === chapter.id) return true;
  if (payload.chapterIds?.includes(chapter.id)) return true;
  if (candidatesById.get(row.target_id)?.chapterId === chapter.id) return true;
  if (
    row.secondary_id &&
    candidatesById.get(row.secondary_id)?.chapterId === chapter.id
  )
    return true;
  const startPage = chapter.startPhysicalPage;
  const endPage = chapter.endPhysicalPage;
  const anchors =
    row.action_type === 'merge_node'
      ? (() => {
          const fp = parseMergeFingerprint(row.anchor_fingerprint_json);
          return [...fp.primary, ...fp.secondary];
        })()
      : [
          ...parseAnchors(row.anchor_fingerprint_json),
          ...(payload.fromAnchors ?? []),
          ...(payload.toAnchors ?? []),
        ];
  return anchors.some(
    (anchor) =>
      anchor.physicalPage >= startPage && anchor.physicalPage <= endPage,
  );
}

/**
 * Replays active graph corrections against freshly reconciled nodes for a
 * chapter/layer inside the rerun transaction.
 *
 * - Reversible actions (`hide_node`, `delete_edge`): keep if ID survived, else
 *   match by anchor span overlap > 0.5; revoke if unmatched.
 * - Irreversible `merge_node`: NEVER short-circuits by ID survival. Automatically
 *   merges ONLY when BOTH primary and secondary fingerprints uniquely match two
 *   distinct nodes with overlap >= 0.85. Otherwise sets `review_status = 'needs_confirm'`
 *   without performing a physical merge.
 */
export function replayGraphCorrectionsForLayer(
  db: DatabaseSync,
  bookId: string,
  chapter: BookChapterSummary,
  layer: GraphCorrectionLayer,
  nowIso: string,
) {
  const rows = db
    .prepare(
      `SELECT * FROM graph_corrections
       WHERE book_id = ? AND target_layer = ?
         AND review_status IN ('applied', 'needs_confirm') AND revoked_at IS NULL
       ORDER BY created_at ASC, id`,
    )
    .all(bookId, layer) as unknown as CorrectionRow[];
  if (!rows.length) return;

  const candidates = loadActiveCandidatesForLayer(db, bookId, layer);
  const candidateMetaRows = (
    layer === 'l2'
      ? db
          .prepare(
            `SELECT id, chapter_id FROM knowledge_objects WHERE book_id = ? AND is_orphaned = 0`,
          )
          .all(bookId)
      : db
          .prepare(
            `SELECT id, chapter_id FROM argument_clusters WHERE book_id = ? AND is_orphaned = 0`,
          )
          .all(bookId)
  ) as Array<{ id: string; chapter_id: string }>;
  const candidateChapters = new Map(
    candidateMetaRows.map((row) => [
      String(row.id),
      { chapterId: String(row.chapter_id) },
    ]),
  );
  const candidateIds = new Set(candidates.map((c) => c.id));
  const affectedClusters: string[] = [];

  for (const row of rows) {
    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    if (!correctionTouchesChapter(row, payload, chapter, candidateChapters))
      continue;

    if (row.action_type === 'hide_node') {
      if (candidateIds.has(row.target_id)) {
        if (layer === 'l2')
          affectedClusters.push(
            ...findClustersContainingObject(db, bookId, [row.target_id]),
          );
        continue;
      }
      const fingerprint = parseAnchors(row.anchor_fingerprint_json);
      const best = findBestOverlapMatch(fingerprint, candidates);
      if (best.id && best.ratio > REVERSIBLE_OVERLAP_THRESHOLD) {
        db.prepare(
          `UPDATE graph_corrections SET target_id = ?, review_status = 'applied' WHERE id = ?`,
        ).run(best.id, row.id);
        if (layer === 'l2')
          affectedClusters.push(
            ...findClustersContainingObject(db, bookId, [best.id]),
          );
      } else {
        const nextPayload: CorrectionPayload = {
          ...payload,
          revokeReason: 'unmatched_after_rerun',
        };
        db.prepare(
          `UPDATE graph_corrections SET review_status = 'revoked', revoked_at = ?, payload_json = ? WHERE id = ?`,
        ).run(nowIso, JSON.stringify(nextPayload), row.id);
      }
      continue;
    }

    if (row.action_type === 'delete_edge') {
      const fromId = candidateIds.has(row.target_id)
        ? row.target_id
        : (() => {
            const best = findBestOverlapMatch(
              payload.fromAnchors ?? [],
              candidates,
            );
            return best.id && best.ratio > REVERSIBLE_OVERLAP_THRESHOLD
              ? best.id
              : null;
          })();
      const toId =
        row.secondary_id && candidateIds.has(row.secondary_id)
          ? row.secondary_id
          : (() => {
              const best = findBestOverlapMatch(
                payload.toAnchors ?? [],
                candidates,
              );
              return best.id && best.ratio > REVERSIBLE_OVERLAP_THRESHOLD
                ? best.id
                : null;
            })();
      if (fromId && toId && fromId !== toId) {
        db.prepare(
          `UPDATE graph_corrections SET target_id = ?, secondary_id = ?, review_status = 'applied' WHERE id = ?`,
        ).run(fromId, toId, row.id);
      } else {
        const nextPayload: CorrectionPayload = {
          ...payload,
          revokeReason: 'unmatched_after_rerun',
        };
        db.prepare(
          `UPDATE graph_corrections SET review_status = 'revoked', revoked_at = ?, payload_json = ? WHERE id = ?`,
        ).run(nowIso, JSON.stringify(nextPayload), row.id);
      }
      continue;
    }

    // merge_node: strict high-safety tiered replay (guardrail 8 / spec §6 ⑤)
    const fp = parseMergeFingerprint(row.anchor_fingerprint_json);
    const primaryStrong = candidates.filter(
      (c) =>
        computeAnchorSpanOverlapRatio(fp.primary, c.anchors) >=
        MERGE_OVERLAP_THRESHOLD,
    );
    const secondaryStrong = candidates.filter(
      (c) =>
        computeAnchorSpanOverlapRatio(fp.secondary, c.anchors) >=
        MERGE_OVERLAP_THRESHOLD,
    );
    const bestPrimary = findBestOverlapMatch(fp.primary, candidates);
    const bestSecondary = findBestOverlapMatch(fp.secondary, candidates);

    if (
      primaryStrong.length === 1 &&
      secondaryStrong.length === 1 &&
      primaryStrong[0]!.id !== secondaryStrong[0]!.id
    ) {
      const nextPrimaryId = primaryStrong[0]!.id;
      const nextSecondaryId = secondaryStrong[0]!.id;
      const merged =
        layer === 'l2'
          ? executeL2MergeInTx(
              db,
              bookId,
              nextPrimaryId,
              nextSecondaryId,
              nowIso,
            )
          : executeL1MergeInTx(
              db,
              bookId,
              nextPrimaryId,
              nextSecondaryId,
              nowIso,
            );
      const nextPayload: CorrectionPayload = {
        ...payload,
        candidatePrimaryId: nextPrimaryId,
        candidateSecondaryId: nextSecondaryId,
        primaryOverlap: bestPrimary.ratio,
        secondaryOverlap: bestSecondary.ratio,
        confirmReason: undefined,
        chapterIds: merged.chapterIds,
      };
      db.prepare(
        `UPDATE graph_corrections
         SET target_id = ?, secondary_id = ?, payload_json = ?, review_status = 'applied'
         WHERE id = ?`,
      ).run(
        nextPrimaryId,
        nextSecondaryId,
        JSON.stringify(nextPayload),
        row.id,
      );
      affectedClusters.push(...merged.affectedClusterIds);
      continue;
    }

    const reason: PendingMergeConfirmationView['reason'] =
      primaryStrong.length > 1 || secondaryStrong.length > 1
        ? 'ambiguous'
        : bestPrimary.id &&
            bestSecondary.id &&
            bestPrimary.id === bestSecondary.id
          ? 'same_node'
          : !bestPrimary.id && !bestSecondary.id
            ? 'unmatched'
            : 'low_overlap';

    const nextPayload: CorrectionPayload = {
      ...payload,
      candidatePrimaryId: bestPrimary.id,
      candidateSecondaryId: bestSecondary.id,
      primaryOverlap: bestPrimary.ratio,
      secondaryOverlap: bestSecondary.ratio,
      confirmReason: reason,
    };
    db.prepare(
      `UPDATE graph_corrections
       SET review_status = 'needs_confirm', payload_json = ?
       WHERE id = ?`,
    ).run(JSON.stringify(nextPayload), row.id);
  }

  if (affectedClusters.length) {
    recomputeClusterStaleInTx(db, bookId, affectedClusters, nowIso);
  }
}

export function clearGraphCorrectionsForScope(
  db: DatabaseSync,
  bookId: string,
  chapter?: BookChapterSummary,
  removedNodeIds: readonly string[] = [],
  options?: { readonly isolateById?: boolean },
) {
  if (!chapter) {
    db.prepare('DELETE FROM graph_corrections WHERE book_id = ?').run(bookId);
    return;
  }
  const idSet = new Set(removedNodeIds);
  const rows = db
    .prepare(
      `SELECT id, action_type, target_id, secondary_id, anchor_fingerprint_json, payload_json
       FROM graph_corrections WHERE book_id = ?`,
    )
    .all(bookId) as unknown as Array<
    Pick<
      CorrectionRow,
      | 'id'
      | 'action_type'
      | 'target_id'
      | 'secondary_id'
      | 'anchor_fingerprint_json'
      | 'payload_json'
    >
  >;
  const del = db.prepare('DELETE FROM graph_corrections WHERE id = ?');
  for (const row of rows) {
    const payload = parseJson<CorrectionPayload>(row.payload_json, {});
    const matchesId =
      idSet.has(row.target_id) ||
      (row.secondary_id !== null && idSet.has(row.secondary_id));
    const hasChapterMeta =
      Boolean(payload.chapterId) || (payload.chapterIds?.length ?? 0) > 0;
    const matchesChapterMeta =
      payload.chapterId === chapter.id ||
      (payload.chapterIds?.includes(chapter.id) ?? false);
    const matchesPageRange =
      !options?.isolateById &&
      !hasChapterMeta &&
      (() => {
        const anchors =
          row.action_type === 'merge_node'
            ? (() => {
                const fp = parseMergeFingerprint(row.anchor_fingerprint_json);
                return [...fp.primary, ...fp.secondary];
              })()
            : [
                ...parseAnchors(row.anchor_fingerprint_json),
                ...(payload.fromAnchors ?? []),
                ...(payload.toAnchors ?? []),
              ];
        return anchors.some(
          (anchor) =>
            anchor.physicalPage >= chapter.startPhysicalPage &&
            anchor.physicalPage <= chapter.endPhysicalPage,
        );
      })();
    if (matchesId || matchesChapterMeta || matchesPageRange) del.run(row.id);
  }
}

export { visibleL1Sql, visibleL2Sql };
