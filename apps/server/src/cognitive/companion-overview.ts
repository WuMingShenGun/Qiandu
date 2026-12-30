import type { DatabaseSync } from 'node:sqlite';
import type {
  CompanionOverviewCluster,
  CompanionOverviewClusterStatus,
  CompanionOverviewNote,
  CompanionOverviewPoint,
  CompanionOverviewResponse,
  FsrsCardState,
  PointVerdict,
} from '@qiandu/shared';
import { compareClustersByBookOrder } from './anchor-order.ts';
import { createBookSynthesisService } from './book-synthesis-service.ts';
import { parseAnchorsFromJson, requireBook } from './companion-store.ts';
import { readChapterReadCoverage } from './checkpoint-coverage.ts';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { masteryAt } from './fsrs-write-service.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

interface OverviewChapterRow {
  readonly id: string;
  readonly title: string;
  readonly start_physical_page: number;
  readonly end_physical_page: number;
}

interface OverviewObjectRow {
  readonly id: string;
  readonly chapter_seq: number;
  readonly statement: string;
  readonly importance: number;
  readonly status: CompanionOverviewPoint['status'];
  readonly due_at: string | null;
  readonly last_verdict: PointVerdict | null;
  readonly fsrs_state_json: string | null;
}

interface OverviewClusterRow {
  readonly id: string;
  readonly cluster_seq: number;
  readonly claim: string;
  readonly importance: number;
  readonly anchors_json: string;
  readonly child_object_ids_json: string | null;
}

interface OverviewNoteRow {
  readonly id: string;
  readonly category: 'question' | 'disagree';
  readonly body: string;
  readonly quote: string | null;
  readonly physical_page: number | null;
  readonly printed_page: string | null;
  readonly anchor_kind: string;
  readonly chapter_id: string | null;
  readonly start_offset: number | null;
  readonly created_at: string;
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

function clusterStatus(
  points: readonly CompanionOverviewPoint[],
  evaluatedIds: ReadonlySet<string>,
): CompanionOverviewClusterStatus {
  if (points.length === 0) return 'not_started';
  const evaluated = points.filter((point) =>
    evaluatedIds.has(point.objectId),
  ).length;
  if (evaluated === points.length) return 'completed';
  if (
    evaluated > 0 ||
    points.some(
      (point) => point.status === 'scheduled' || point.status === 'judged',
    )
  )
    return 'in_progress';
  return 'not_started';
}

function loadChapterNotes(
  db: DatabaseSync,
  bookId: string,
  chapter: OverviewChapterRow,
): CompanionOverviewNote[] {
  const rows = db
    .prepare(
      `SELECT id, category, body, quote, physical_page, printed_page,
         anchor_kind, chapter_id, start_offset, created_at
       FROM notes
       WHERE book_id=? AND type='margin' AND deleted_at IS NULL
         AND category IN ('question', 'disagree')`,
    )
    .all(bookId) as unknown as OverviewNoteRow[];
  const matched = rows.filter((row) =>
    row.anchor_kind === 'quote'
      ? row.physical_page !== null &&
        row.physical_page >= chapter.start_physical_page &&
        row.physical_page <= chapter.end_physical_page
      : row.anchor_kind === 'chapter' && row.chapter_id === chapter.id,
  );
  const sortPage = (row: OverviewNoteRow) =>
    row.anchor_kind === 'quote' && row.physical_page !== null
      ? row.physical_page
      : Number.MAX_SAFE_INTEGER;
  matched.sort(
    (left, right) =>
      sortPage(left) - sortPage(right) ||
      (left.start_offset ?? 0) - (right.start_offset ?? 0) ||
      left.created_at.localeCompare(right.created_at) ||
      left.id.localeCompare(right.id),
  );
  return matched.map((row) => ({
    noteId: row.id,
    category: row.category,
    body: row.body,
    quote: row.quote,
    physicalPage: row.anchor_kind === 'quote' ? row.physical_page : null,
    printedPage: row.anchor_kind === 'quote' ? row.printed_page : null,
    anchorKind: row.anchor_kind === 'chapter' ? 'chapter' : 'quote',
    createdAt: row.created_at,
  }));
}

export function loadCompanionOverview(
  runtime: PrepRuntime,
  bookId: string,
  chapterId: string,
): CompanionOverviewResponse {
  const { db, clock } = runtime;
  requireBook(db, bookId);
  const chapter = db
    .prepare(
      `SELECT id, title, start_physical_page, end_physical_page
       FROM book_chapters WHERE id=? AND book_id=?`,
    )
    .get(chapterId, bookId) as OverviewChapterRow | undefined;
  if (!chapter) sessionError(404, 'Chapter not found.');
  const { targetRetention } = createCognitiveSettingsService(
    db,
    clock,
  ).getCognitiveSettings();
  const nowIso = clock.toIsoString();
  const objectRows = db
    .prepare(
      `SELECT ko.id, ko.chapter_seq, ko.statement, ko.importance, ko.status,
         ri.due_at, ri.last_verdict, ri.fsrs_state_json
       FROM knowledge_objects ko
       LEFT JOIN review_items ri
         ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
       WHERE ko.book_id=? AND ko.chapter_id=? AND ko.is_orphaned=0
         AND ko.status!='disabled' AND ${visibleL2Sql('ko')}
       ORDER BY ko.chapter_seq ASC, ko.rowid ASC`,
    )
    .all(bookId, chapterId) as unknown as OverviewObjectRow[];
  const points = new Map<string, CompanionOverviewPoint>();
  for (const row of objectRows) {
    let fsrsState: FsrsCardState | null = null;
    if (row.fsrs_state_json) {
      try {
        fsrsState = JSON.parse(row.fsrs_state_json) as FsrsCardState;
      } catch {
        fsrsState = null;
      }
    }
    points.set(row.id, {
      objectId: row.id,
      statement: row.statement,
      importance: Number(row.importance),
      status: row.status,
      ...masteryAt(fsrsState, nowIso, targetRetention),
      dueAt: row.due_at,
      lastVerdict: row.last_verdict,
    });
  }
  const coverage = readChapterReadCoverage(db, bookId, chapterId, [
    ...points.keys(),
  ]);
  const evaluatedIds = new Set<string>([
    ...coverage.hitObjectIds,
    ...coverage.partialObjectIds,
    ...coverage.missedObjectIds,
  ]);
  for (const [objectId, point] of points)
    if (point.lastVerdict !== null) evaluatedIds.add(objectId);

  const clusterRows = db
    .prepare(
      `SELECT ac.id, ac.cluster_seq, ac.claim, ac.importance, ac.anchors_json,
         ac.child_object_ids_json
       FROM argument_clusters ac
       WHERE ac.book_id=? AND ac.chapter_id=? AND ac.is_orphaned=0
         AND ac.stale=0
         AND ${visibleL1Sql('ac')}
       ORDER BY ac.cluster_seq ASC, ac.rowid ASC`,
    )
    .all(bookId, chapterId) as unknown as OverviewClusterRow[];
  const clusteredObjectIds = new Set<string>();
  const sortedClusters = clusterRows
    .map((row) => {
      const anchors = parseAnchorsFromJson(row.anchors_json);
      const childIds = parseStringArray(row.child_object_ids_json);
      for (const objectId of childIds) clusteredObjectIds.add(objectId);
      return { row, anchors };
    })
    .sort((left, right) =>
      compareClustersByBookOrder(
        {
          anchors: left.anchors,
          importance: Number(left.row.importance),
          seq: Number(left.row.cluster_seq),
          id: left.row.id,
        },
        {
          anchors: right.anchors,
          importance: Number(right.row.importance),
          seq: Number(right.row.cluster_seq),
          id: right.row.id,
        },
      ),
    );
  const clusters: CompanionOverviewCluster[] = sortedClusters.map(
    ({ row, anchors }, index) => {
      const childIds = parseStringArray(row.child_object_ids_json);
      const clusterPoints = childIds
        .map((objectId) => points.get(objectId))
        .filter((point): point is CompanionOverviewPoint => !!point);
      return {
        clusterId: row.id,
        claim: row.claim,
        importance: Number(row.importance),
        orderIndex: index + 1,
        status: clusterStatus(clusterPoints, evaluatedIds),
        coveredPointCount: clusterPoints.length,
        evaluatedPointCount: clusterPoints.filter((point) =>
          evaluatedIds.has(point.objectId),
        ).length,
        anchors,
        points: clusterPoints,
      };
    },
  );
  const isolatedObjects = [...points.values()].filter(
    (point) => !clusteredObjectIds.has(point.objectId),
  );
  const questionNotes = loadChapterNotes(db, bookId, chapter);
  const synthesisList = createBookSynthesisService(runtime).list(bookId);
  return {
    bookId,
    chapterId,
    chapterTitle: chapter.title,
    clusters,
    isolatedObjects,
    questionNotes,
    synthesis: {
      bookScope:
        synthesisList.scopes.find((scope) => scope.scopeKind === 'book') ??
        null,
      scopes: synthesisList.scopes,
    },
  };
}
