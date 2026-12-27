import { computeRetrievability, type ReviewLogRecord } from '@qiandu/shared';
import type { DatabaseSync } from 'node:sqlite';
import {
  clusterCoverage,
  graphMastery,
  type CoverageMember,
} from './graph-domain.ts';
import type {
  BookGraphResponse,
  FsrsRating,
  GraphObject,
  GraphCluster,
  KnowledgeEdgeRecord,
  KnowledgeObjectRecord,
  ArgumentClusterRecord,
  SectionKind,
} from '@qiandu/shared';
import { compareClustersByBookOrder } from './anchor-order.ts';
import {
  ACTIVE_CHAPTER_SQL,
  INACTIVE_CHAPTER_SQL,
} from './active-chapter-sql.ts';
import {
  getDeletedEdgeKeys,
  getHiddenGraphIds,
  readPendingMergeConfirmations,
  visibleL1Sql,
  visibleL2Sql,
} from './graph-corrections-service.ts';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { readStructureStates } from './prep-artifacts.ts';
import {
  activeBook,
  createReadingProgressService,
  type SessionContext,
} from './reading-progress-service.ts';

export function readBookGraph(
  { db, clock }: SessionContext,
  bookId: string,
): BookGraphResponse {
  const { reading_mode: mode } = activeBook(db, bookId);
  const { targetRetention, vacationPausedAt } = createCognitiveSettingsService(
    db,
    clock,
  ).getCognitiveSettings();
  const cognitive = mode === 'cognitive';
  const points = readObjects(
    db,
    bookId,
    targetRetention,
    cognitive ? clock.toIsoString() : null,
    vacationPausedAt !== null,
  );
  const objects = points.filter((point) => point.status !== 'disabled');
  const disabledObjects = cognitive
    ? points.filter((point) => point.status === 'disabled' && !point.isOrphaned)
    : [];
  const progress = createReadingProgressService({ db, clock }).getProgress(
    bookId,
  );
  const readChapters = new Set(
    objects.filter((o) => o.status !== 'candidate').map((o) => o.chapterId),
  );
  const chapterMetadata = new Map(
    (
      db
        .prepare(
          `SELECT id, chapter_index AS chapterIndex, title, level, section_kind AS sectionKind
           FROM book_chapters WHERE book_id=? ORDER BY chapter_index, id`,
        )
        .all(bookId) as Array<{
        id: string;
        chapterIndex: number;
        title: string;
        level: number;
        sectionKind: SectionKind;
      }>
    ).map((row) => [String(row.id), row]),
  );
  const chapters = Array.from(
    readStructureStates(db, bookId),
    ([chapterId, structureState]) => {
      const state = progress.chapterStates[chapterId];
      const read =
        readChapters.has(chapterId) ||
        progress.currentChapterId === chapterId ||
        !!state?.postReadingStep ||
        Object.values(state?.checkpointStates ?? {}).some(
          (status) => status !== 'not_reached',
        );
      const metadata = chapterMetadata.get(chapterId);
      return {
        chapterId,
        chapterIndex: Number(metadata?.chapterIndex ?? 0),
        title: String(metadata?.title ?? ''),
        level: Number(metadata?.level ?? 1),
        sectionKind: (metadata?.sectionKind ?? 'content') as SectionKind,
        structureState,
        read,
      };
    },
  ).sort(
    (a, b) =>
      a.chapterIndex - b.chapterIndex || a.chapterId.localeCompare(b.chapterId),
  );
  const members = new Map(objects.map((o) => [o.id, o]));
  const hidden = getHiddenGraphIds(db, bookId);
  const deletedEdges = getDeletedEdgeKeys(db, bookId);
  const clusters = readClusters(db, bookId, members, cognitive, hidden);
  const edges = readEdges(
    db,
    bookId,
    new Set(clusters.map((c) => c.id)),
    new Set(members.keys()),
    deletedEdges,
  );
  return {
    bookId,
    mode,
    targetRetention,
    redThreshold: 0.75 * targetRetention,
    vacationPausedAt,
    chapters,
    clusters,
    objects,
    ...(disabledObjects.length ? { disabledObjects } : {}),
    edges,
    pendingMergeConfirmations: readPendingMergeConfirmations(db, bookId),
  };
}

function readObjects(
  db: DatabaseSync,
  bookId: string,
  targetRetention: number,
  now: string | null,
  vacationPaused: boolean,
): GraphObject[] {
  const history = now
    ? readHistory(db, bookId)
    : new Map<string, ReviewLogRecord[]>();
  const rows = db
    .prepare(
      `SELECT k.id,k.book_id AS bookId,k.chapter_id AS chapterId,k.chapter_seq AS chapterSeq,
 k.object_type AS objectType,k.statement,k.anchors_json AS anchorsJson,k.status,k.importance,
 k.is_orphaned AS orphaned,k.state_version AS stateVersion,k.created_at AS createdAt,k.updated_at AS updatedAt,
 r.id AS itemId,r.fsrs_state_json AS stateJson,r.last_verdict AS lastVerdict,r.last_rating AS lastRating,
 r.due_at AS dueAt,r.postponed_until_at AS postponedUntilAt
 FROM knowledge_objects k LEFT JOIN book_chapters ch ON ch.id=k.chapter_id
 LEFT JOIN review_items r ON r.book_id=k.book_id AND r.knowledge_object_id=k.id WHERE k.book_id=? AND (ch.id IS NULL OR (${ACTIVE_CHAPTER_SQL})) AND ${visibleL2Sql('k')} ORDER BY ch.chapter_index,k.chapter_seq,k.id`,
    )
    .all(bookId) as Array<
    Omit<KnowledgeObjectRecord, 'anchors' | 'isOrphaned'> & {
      anchorsJson: string;
      orphaned: number;
      itemId: string | null;
      stateJson: string | null;
      lastVerdict: GraphObject['lastVerdict'];
      lastRating: FsrsRating | null;
      dueAt: string | null;
      postponedUntilAt: string | null;
    }
  >;
  return rows.map(
    ({
      anchorsJson,
      orphaned,
      stateJson,
      itemId,
      lastVerdict,
      lastRating,
      dueAt,
      postponedUntilAt,
      ...record
    }) => {
      const state = now && stateJson ? JSON.parse(stateJson) : null;
      const value = now && state ? computeRetrievability(state, now) : null;
      const mastery = graphMastery(
        record.status,
        value,
        targetRetention,
        now ? lastRating : null,
        now
          ? { nowIso: now, dueAt, postponedUntilAt, vacationPaused }
          : undefined,
      );
      return {
        ...record,
        anchors: JSON.parse(anchorsJson),
        isOrphaned: !!orphaned,
        ...mastery,
        ...(now ? { reviewStability: state?.stability ?? null } : {}),
        waitingForAdmission: !!now && mastery.waitingForAdmission,
        lastVerdict: now ? lastVerdict : null,
        dueAt: now ? dueAt : null,
        postponedUntilAt: now ? postponedUntilAt : null,
        reviewHistory: itemId ? (history.get(itemId) ?? []) : [],
      };
    },
  );
}

function readHistory(db: DatabaseSync, bookId: string) {
  const history = new Map<string, ReviewLogRecord[]>();
  const rows = db
    .prepare(
      `SELECT id,book_id AS bookId,review_item_id AS reviewItemId,learning_event_id AS learningEventId,
 rating,rating_source AS ratingSource,scheduler_before_json AS beforeJson,scheduler_after_json AS afterJson,
 local_day AS localDay,reviewed_at AS reviewedAt FROM review_logs WHERE book_id=? ORDER BY reviewed_at DESC,id`,
    )
    .all(bookId) as Array<
    Omit<ReviewLogRecord, 'schedulerBefore' | 'schedulerAfter'> & {
      beforeJson: string;
      afterJson: string;
    }
  >;
  for (const { beforeJson, afterJson, ...record } of rows) {
    const logs = history.get(record.reviewItemId) ?? [];
    logs.push({
      ...record,
      schedulerBefore: JSON.parse(beforeJson),
      schedulerAfter: JSON.parse(afterJson),
    });
    history.set(record.reviewItemId, logs);
  }
  return history;
}

function readClusters(
  db: DatabaseSync,
  bookId: string,
  members: Map<string, GraphObject>,
  cognitive: boolean,
  hidden: { l1: Set<string>; l2: Set<string> },
): GraphCluster[] {
  const disabled = new Set(
    db
      .prepare(
        "SELECT id FROM knowledge_objects WHERE book_id=? AND status='disabled'",
      )
      .all(bookId)
      .map((row) => String(row.id)),
  );
  const hiddenBySectionKind = new Set(
    db
      .prepare(
        `SELECT ko.id FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
         WHERE ko.book_id=? AND ${INACTIVE_CHAPTER_SQL}`,
      )
      .all(bookId)
      .map((row) => String(row.id)),
  );
  const rows = db
    .prepare(
      `SELECT c.id,c.book_id AS bookId,c.chapter_id AS chapterId,ch.chapter_index AS chapterIndex,c.cluster_seq AS clusterSeq,
 c.claim,c.anchors_json AS anchorsJson,c.unit_ids_json AS unitsJson,c.child_object_ids_json AS childrenJson,
 c.child_snapshots_json AS snapshotsJson,c.importance,c.stale AS outdated,c.is_orphaned AS orphaned,
 c.created_at AS createdAt,c.updated_at AS updatedAt FROM argument_clusters c JOIN book_chapters ch ON ch.id=c.chapter_id
 WHERE c.book_id=? AND ${ACTIVE_CHAPTER_SQL} AND ${visibleL1Sql('c')} ORDER BY ch.chapter_index,c.cluster_seq,c.id`,
    )
    .all(bookId) as Array<
    Omit<
      ArgumentClusterRecord,
      | 'anchors'
      | 'unitIds'
      | 'childObjectIds'
      | 'childSnapshots'
      | 'stale'
      | 'isOrphaned'
    > & {
      chapterIndex: number;
      anchorsJson: string;
      unitsJson: string;
      childrenJson: string;
      snapshotsJson: string;
      outdated: number;
      orphaned: number;
    }
  >;
  const sorted = rows
    .map(
      ({
        chapterIndex,
        anchorsJson,
        unitsJson,
        childrenJson,
        snapshotsJson,
        outdated,
        orphaned,
        ...record
      }) => {
        const excluded = (id: string) =>
          disabled.has(id) || hiddenBySectionKind.has(id) || hidden.l2.has(id);
        const uniqueIds = [...new Set<string>(JSON.parse(childrenJson))];
        const ids = uniqueIds.filter((id) => !excluded(id));
        const childObjectIds = ids.filter((id) => members.has(id));
        const snapshots: GraphCluster['childSnapshots'] = JSON.parse(
          snapshotsJson,
        ).filter(
          (point: GraphCluster['childSnapshots'][number]) =>
            !excluded(point.id),
        );
        const coverageMembers = new Map<string, CoverageMember>(members);
        for (const point of snapshots) {
          if (!members.has(point.id))
            coverageMembers.set(point.id, {
              status: 'candidate',
              masteryColor: 'gray',
              exempt: false,
              inFreezeWindow: false,
            });
        }
        return {
          chapterIndex: Number(chapterIndex),
          cluster: {
            ...record,
            anchors: JSON.parse(anchorsJson) as GraphCluster['anchors'],
            unitIds: JSON.parse(unitsJson),
            childObjectIds,
            // Cascading also hides deactivated children, which are excluded from coverage.
            cascadeChildCount: uniqueIds.filter((id) => !hidden.l2.has(id))
              .length,
            childSnapshots: snapshots,
            stale: !!outdated || ids.some((id) => !members.has(id)),
            isOrphaned: !!orphaned,
            ...clusterCoverage(
              cognitive
                ? [
                    ...childObjectIds,
                    ...snapshots
                      .map((point) => point.id)
                      .filter((id) => !members.has(id)),
                  ]
                : [],
              coverageMembers,
            ),
          },
        };
      },
    )
    .sort(
      (left, right) =>
        left.chapterIndex - right.chapterIndex ||
        compareClustersByBookOrder(
          {
            anchors: left.cluster.anchors,
            importance: left.cluster.importance,
            seq: left.cluster.clusterSeq,
            id: left.cluster.id,
          },
          {
            anchors: right.cluster.anchors,
            importance: right.cluster.importance,
            seq: right.cluster.clusterSeq,
            id: right.cluster.id,
          },
        ),
    );
  const nextSeqByChapter = new Map<string, number>();
  return sorted.map(({ cluster }) => {
    const clusterSeq = nextSeqByChapter.get(cluster.chapterId) ?? 0;
    nextSeqByChapter.set(cluster.chapterId, clusterSeq + 1);
    return { ...cluster, clusterSeq };
  });
}

function readEdges(
  db: DatabaseSync,
  bookId: string,
  clusters: Set<string>,
  objects: Set<string>,
  deletedEdges: Set<string>,
): KnowledgeEdgeRecord[] {
  const rows = db
    .prepare(
      `SELECT id,book_id AS bookId,layer,source_id AS sourceId,target_id AS targetId,
 edge_type AS edgeType,evidence_anchor_json AS evidenceJson,created_at AS createdAt
 FROM knowledge_edges WHERE book_id=? ORDER BY layer,id`,
    )
    .all(bookId);
  return rows.flatMap(({ evidenceJson, ...edge }) => {
    const endpoints = edge.layer === 'l1' ? clusters : objects;
    if (
      !endpoints.has(String(edge.sourceId)) ||
      !endpoints.has(String(edge.targetId)) ||
      deletedEdges.has(
        `${String(edge.layer)}\0${String(edge.sourceId)}\0${String(edge.targetId)}\0${String(edge.edgeType)}`,
      )
    )
      return [];
    return [
      {
        ...edge,
        evidenceAnchor: JSON.parse(String(evidenceJson)),
      } as KnowledgeEdgeRecord,
    ];
  });
}
