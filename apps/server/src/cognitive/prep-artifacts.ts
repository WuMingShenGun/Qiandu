import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeDeterministicObjectId,
  type BookChapterSummary,
  type BookPrepResponse,
  type BookQaLanguage,
  type CompanionLessonAsset,
  type PreReadingMapView,
  type QuoteAnchor,
  type PrepMode,
  type StructureNode,
  type StructureCluster,
} from '@qiandu/shared';
import type { ChapterPage } from '../library/chapter-pages.ts';
import { compareAnchorEnd, compareAnchorStart } from './anchor-order.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import {
  replayGraphCorrectionsForLayer,
  visibleL1Sql,
  visibleL2Sql,
} from './graph-corrections-service.ts';
import { createAnchorResolver } from './prep-anchor-resolver.ts';
import { QC_REPAIR_FAILED, STRUCTURE_ANCHOR_INVALID } from '@qiandu/shared';
import { MIN_OBJECT_IMPORTANCE } from './prep-quality-gate.ts';
import type {
  ChapterContext,
  ClusterKnowledgeObject,
  qualityGate,
} from './prep-quality-gate.ts';
import type { Extraction, Generation } from './prep-schemas.ts';
import { promptVersionOf } from './prompt-registry.ts';
import { beginReconciliation, countChapterClusters } from './prep-rerun.ts';
import { remapCompanionLessonIds } from './companion-lesson-gate.ts';

function writeEdge(
  db: DatabaseSync,
  edge: {
    bookId: string;
    layer: 'l1' | 'l2';
    source: string;
    target: string;
    edgeType: string;
    anchor: QuoteAnchor;
    now: string;
  },
) {
  const { bookId, layer, source, target, edgeType, anchor, now } = edge;
  db.prepare(
    `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
    VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    randomUUID(),
    bookId,
    layer,
    source,
    target,
    edgeType,
    JSON.stringify(anchor),
    now,
  );
}

export function storeExtraction(
  db: DatabaseSync,
  chapter: BookChapterSummary,
  bookHash: string,
  pages: ChapterPage[],
  data: Extraction,
  now: string,
  keepHistory: boolean,
) {
  const { bookId, id } = chapter;
  const reconciliation = keepHistory
    ? beginReconciliation(db, chapter, 'l2', now)
    : null;
  const resolve = createAnchorResolver(pages);
  const unitIds: string[] = [];
  const insertUnit =
    db.prepare(`INSERT INTO reading_units (id,book_id,chapter_id,unit_index,title,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
    start_anchor_json=excluded.start_anchor_json,end_anchor_json=excluded.end_anchor_json,
    start_physical_page=excluded.start_physical_page,end_physical_page=excluded.end_physical_page,char_count=excluded.char_count`);
  const resolvedUnits = data.readingUnits
    .flatMap((unit) => {
      const start = resolve(unit.startAnchor);
      const end = resolve(unit.endAnchor);
      if (
        !start ||
        !end ||
        start.physicalPage > end.physicalPage ||
        (start.physicalPage === end.physicalPage &&
          start.startOffset > end.startOffset)
      )
        return [];
      const length = pages
        .filter(
          (page) =>
            page.physicalPage >= start.physicalPage &&
            page.physicalPage <= end.physicalPage,
        )
        .reduce(
          (sum, page) =>
            sum +
            (page.physicalPage === end.physicalPage
              ? end.endOffset
              : page.canonicalText.length),
          -start.startOffset,
        );
      return [{ title: unit.title, start, end, length }];
    })
    .sort(
      (left, right) =>
        compareAnchorStart(left.start, right.start) ||
        compareAnchorEnd(left.end, right.end),
    );
  for (const [index, unit] of resolvedUnits.entries()) {
    const unitId = `${id}_u${index}`;
    unitIds.push(unitId);
    insertUnit.run(
      unitId,
      bookId,
      id,
      index,
      unit.title,
      JSON.stringify(unit.start),
      JSON.stringify(unit.end),
      unit.start.physicalPage,
      unit.end.physicalPage,
      unit.length,
      now,
    );
  }
  if (keepHistory)
    db.prepare(
      `DELETE FROM reading_units WHERE chapter_id=? AND id NOT IN (SELECT value FROM json_each(?))`,
    ).run(id, JSON.stringify(unitIds));
  const insertObject =
    db.prepare(`INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,importance,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chapter_seq=excluded.chapter_seq,
    object_type=excluded.object_type,statement=excluded.statement,anchors_json=excluded.anchors_json,
    importance=excluded.importance,updated_at=excluded.updated_at`);
  const objectIds = new Map<string, string>();
  const candidates = [];
  for (const [seq, object] of data.objects.entries()) {
    if (object.importance < MIN_OBJECT_IMPORTANCE) continue;
    const anchors = object.anchors
      .map(resolve)
      .filter((anchor) => anchor !== null);
    if (
      !object.objectKey ||
      objectIds.has(object.objectKey) ||
      !object.statement ||
      !anchors.length
    )
      continue;
    const fingerprint = computeDeterministicObjectId(
      bookHash,
      id,
      seq,
      object.statement,
    );
    objectIds.set(object.objectKey, fingerprint);
    candidates.push({ seq, object, anchors, fingerprint });
  }
  const assignments = reconciliation?.matchAll(candidates);
  for (const { seq, object, anchors, fingerprint } of candidates) {
    const objectId = assignments?.get(fingerprint) ?? fingerprint;
    insertObject.run(
      objectId,
      bookId,
      id,
      seq,
      object.objectType,
      object.statement,
      JSON.stringify(anchors),
      object.importance,
      now,
      now,
    );
    objectIds.set(object.objectKey, objectId);
  }
  reconciliation?.finish();
  if (keepHistory) {
    replayGraphCorrectionsForLayer(db, bookId, chapter, 'l2', now);
  }
  for (const edge of data.edges) {
    const source = objectIds.get(edge.source);
    const target = objectIds.get(edge.target);
    const anchor = resolve(edge.evidenceAnchor);
    if (source && target && source !== target && anchor)
      writeEdge(db, {
        bookId,
        layer: 'l2',
        source,
        target,
        edgeType: edge.edgeType,
        anchor,
        now,
      });
  }
  db.prepare(
    'UPDATE chapter_prep_states SET total_objects=? WHERE chapter_id=?',
  ).run(objectIds.size, id);
}

export function loadChapterContext(
  db: DatabaseSync,
  chapter: BookChapterSummary,
): ChapterContext {
  const { bookId, chapterIndex, id } = chapter;
  const units = db
    .prepare(
      'SELECT * FROM reading_units WHERE chapter_id=? ORDER BY unit_index',
    )
    .all(id)
    .map((unit) => ({
      unitId: String(unit.id),
      title: unit.title === null ? null : String(unit.title),
      startAnchor: JSON.parse(String(unit.start_anchor_json)),
      endAnchor: JSON.parse(String(unit.end_anchor_json)),
    }));
  const prior: ChapterContext['prior'] = { objects: [], clusters: [] };
  const objects: ClusterKnowledgeObject[] = [];
  for (const row of db
    .prepare(
      `SELECT ko.* FROM knowledge_objects ko JOIN book_chapters ch ON ko.chapter_id=ch.id
    WHERE ko.book_id=? AND ch.chapter_index<=? AND ko.is_orphaned=0 AND ch.section_kind='content' ORDER BY ch.chapter_index, ko.chapter_seq`,
    )
    .iterate(bookId, chapterIndex)) {
    const members = row.chapter_id === id ? objects : prior.objects;
    members.push({
      objectId: String(row.id),
      statement: String(row.statement),
      anchors: JSON.parse(String(row.anchors_json)),
      importance: Number(row.importance),
      objectType: String(row.object_type),
      stateVersion: Number(row.state_version),
      status: String(row.status),
    });
  }
  for (const row of db
    .prepare(
      `SELECT ac.* FROM argument_clusters ac JOIN book_chapters ch ON ac.chapter_id=ch.id
    WHERE ac.book_id=? AND ch.chapter_index<? AND ac.is_orphaned=0 AND ac.stale=0 AND ch.section_kind='content' ORDER BY ch.chapter_index, ac.cluster_seq`,
    )
    .iterate(bookId, chapterIndex)) {
    prior.clusters.push({
      clusterId: String(row.id),
      claim: String(row.claim),
      childObjectIds: JSON.parse(String(row.child_object_ids_json)),
    });
  }
  return { objects, units, prior };
}

export function chapterHasReusableStructure(
  db: DatabaseSync,
  chapterId: string,
): boolean {
  return !!(
    db
      .prepare(
        'SELECT 1 FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 LIMIT 1',
      )
      .get(chapterId) ||
    db
      .prepare(
        'SELECT 1 FROM argument_clusters WHERE chapter_id=? AND is_orphaned=0 LIMIT 1',
      )
      .get(chapterId)
  );
}

export function chapterHasExtractedKnowledge(
  db: DatabaseSync,
  chapterId: string,
): boolean {
  return !!(
    db
      .prepare('SELECT 1 FROM reading_units WHERE chapter_id=? LIMIT 1')
      .get(chapterId) &&
    db
      .prepare(
        'SELECT 1 FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 LIMIT 1',
      )
      .get(chapterId)
  );
}

export function loadStructure(
  db: DatabaseSync,
  chapterId: string,
  options: { readonly skipDegraded?: boolean } = {},
): Generation['clusters'] {
  const rows = db
    .prepare(
      `SELECT * FROM argument_clusters WHERE chapter_id=? AND is_orphaned=0 AND stale=0 ORDER BY cluster_seq`,
    )
    .all(chapterId)
    .map((row) => ({
      bookId: String(row.book_id),
      clusterKey: String(row.id),
      claim: String(row.claim),
      importance: Number(row.importance),
      childObjectIds: JSON.parse(String(row.child_object_ids_json)) as string[],
      unitIds: JSON.parse(String(row.unit_ids_json)) as string[],
      anchors: JSON.parse(String(row.anchors_json)),
    }));
  if (!options.skipDegraded || !rows.length) {
    return rows.map(({ bookId: _bookId, ...cluster }) => cluster);
  }
  const bookId = rows[0]!.bookId;
  const validObjectIds = new Set(
    (
      db
        .prepare(
          `SELECT id FROM knowledge_objects ko WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status!='disabled' AND ${visibleL2Sql('ko')}`,
        )
        .all(bookId) as Array<{ id: string }>
    ).map((row) => String(row.id)),
  );
  return rows
    .filter(
      (cluster) =>
        new Set(cluster.childObjectIds.filter((id) => validObjectIds.has(id)))
          .size >= 3,
    )
    .map(({ bookId: _bookId, ...cluster }) => cluster);
}

export function loadPreparedQuestions(
  db: DatabaseSync,
  chapterId: string,
): Generation['questions'] {
  return db
    .prepare(`SELECT * FROM questions WHERE chapter_id=?`)
    .all(chapterId)
    .map((row) => ({
      questionKey: String(row.id),
      questionType:
        row.question_type as Generation['questions'][number]['questionType'],
      clusterKey: row.cluster_id === null ? null : String(row.cluster_id),
      stem: String(row.stem),
      answerPoints: JSON.parse(String(row.answer_points_json)),
      coverageObjectIds: JSON.parse(String(row.coverage_object_ids_json)),
      evidenceAnchors: JSON.parse(String(row.evidence_anchors_json)),
    }));
}

type StructureState = NonNullable<
  BookPrepResponse['chapters'][number]['structureState']
>;

export function readStructureStates(db: DatabaseSync, bookId: string) {
  const states = new Map<string, StructureState>();
  for (const row of db
    .prepare(
      `SELECT ch.id, s.prepared_at, s.error_code,
    EXISTS(SELECT 1 FROM knowledge_objects ko WHERE ko.chapter_id=ch.id AND ko.is_orphaned=0
      AND ko.status!='disabled' AND ${visibleL2Sql('ko')} AND json_extract(ko.anchors_json,'$[0].physicalPage')>0) AS navigable,
    EXISTS(SELECT 1 FROM book_pages p WHERE p.book_id=ch.book_id
      AND p.physical_page BETWEEN ch.prep_start_physical_page AND ch.prep_end_physical_page
      AND (p.has_native_text=1 OR p.layer_type='ocr') AND trim(p.canonical_text, char(9,10,13,32))!='') AS readable
    FROM book_chapters ch LEFT JOIN chapter_prep_states s ON ch.id=s.chapter_id
    WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
      AND ch.prep_start_physical_page IS NOT NULL AND ch.prep_end_physical_page IS NOT NULL`,
    )
    .iterate(bookId)) {
    states.set(
      String(row.id),
      row.prepared_at &&
        row.navigable &&
        row.error_code !== STRUCTURE_ANCHOR_INVALID
        ? 'available'
        : row.readable
          ? 'missing'
          : 'needs_ocr',
    );
  }
  return states;
}

export function readOutline(
  db: DatabaseSync,
  bookId: string,
): StructureCluster[] {
  const objects = new Map<string, StructureNode>();
  const groups = new Map<
    string,
    StructureCluster & { children: StructureNode[] }
  >();
  for (const row of db
    .prepare(
      `SELECT ko.id,ko.chapter_id,ko.statement,ch.title,json_extract(ko.anchors_json,'$[0].physicalPage') AS page FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status!='disabled' AND ch.section_kind='content' AND ${visibleL2Sql('ko')} ORDER BY ch.chapter_index,ko.chapter_seq`,
    )
    .iterate(bookId)) {
    if (row.page) {
      const node = {
        id: String(row.id),
        text: String(row.statement),
        physicalPage: Number(row.page),
      };
      objects.set(node.id, node);
      const id = String(row.chapter_id);
      const group = groups.get(id) ?? {
        id,
        text: String(row.title),
        physicalPage: node.physicalPage,
        kind: 'chapter',
        children: [],
      };
      group.children.push(node);
      groups.set(id, group);
    }
  }
  const result: StructureCluster[] = [];
  const clustered = new Set<string>();
  for (const row of db
    .prepare(
      `SELECT ac.id,claim,child_object_ids_json,json_extract(anchors_json,'$[0].physicalPage') AS page FROM argument_clusters ac JOIN book_chapters ch ON ch.id=ac.chapter_id WHERE ac.book_id=? AND ac.is_orphaned=0 AND stale=0 AND ch.section_kind='content' AND ${visibleL1Sql('ac')} ORDER BY ch.chapter_index,cluster_seq`,
    )
    .iterate(bookId)) {
    const ids: string[] = JSON.parse(String(row.child_object_ids_json));
    const children = ids.flatMap((id) => objects.get(id) ?? []);
    if (row.page && children.length >= 3) {
      for (const child of children) clustered.add(child.id);
      result.push({
        id: String(row.id),
        text: String(row.claim),
        physicalPage: Number(row.page),
        children,
      });
    }
  }
  for (const group of groups.values()) {
    const children = group.children.filter((node) => !clustered.has(node.id));
    if (children.length) result.push({ ...group, children });
  }
  return result;
}

export function storeQualityResult(
  db: DatabaseSync,
  chapter: BookChapterSummary,
  result: Awaited<ReturnType<typeof qualityGate>>,
  now: string,
  keepHistory: boolean,
  qaLanguage: BookQaLanguage,
  prepMode: PrepMode,
  reuseStructure: boolean,
  questionsOnly = false,
  companionLesson: CompanionLessonAsset | null = null,
) {
  const { bookId, id } = chapter;
  const previousState = questionsOnly
    ? (db
        .prepare(
          'SELECT prep_mode, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(id) as
        | {
            prep_mode?: string;
            total_clusters?: number;
            usable_clusters?: number;
          }
        | undefined)
    : undefined;
  const reconciliation =
    keepHistory && !reuseStructure
      ? beginReconciliation(db, chapter, 'l1', now)
      : null;
  const members = new Set(
    db
      .prepare(
        'SELECT id FROM knowledge_objects WHERE book_id=? AND is_orphaned=0',
      )
      .all(bookId)
      .map((row) => row.id),
  );
  const clusters = result.clusters.filter((cluster) =>
    cluster.childObjectIds.every((member) => members.has(member)),
  );
  const existing = prepMode === 'structure_only' ? loadStructure(db, id) : [];
  const claims = new Set(existing.map((cluster) => cluster.claim.trim()));
  const retained =
    reconciliation?.matchAll(
      clusters.map(({ clusterId, anchors }) => ({
        fingerprint: clusterId,
        anchors,
      })),
    ) ?? new Map(clusters.map(({ clusterId }) => [clusterId, clusterId]));
  const insertCluster =
    db.prepare(`INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cluster_seq=excluded.cluster_seq,
    claim=excluded.claim,anchors_json=excluded.anchors_json,unit_ids_json=excluded.unit_ids_json,
    child_object_ids_json=excluded.child_object_ids_json,child_snapshots_json=excluded.child_snapshots_json,
    importance=excluded.importance,updated_at=excluded.updated_at,stale=0`);
  if (!reuseStructure) {
    let clusterSeq = 0;
    for (const cluster of clusters) {
      if (prepMode === 'structure_only') {
        const claim = cluster.claim.trim();
        if (claims.has(claim) || claims.size >= 6) {
          retained.delete(cluster.clusterId);
          continue;
        }
        claims.add(claim);
      }
      insertCluster.run(
        retained.get(cluster.clusterId)!,
        bookId,
        id,
        clusterSeq++,
        cluster.claim,
        JSON.stringify(cluster.anchors),
        JSON.stringify(cluster.unitIds),
        JSON.stringify(cluster.childObjectIds),
        JSON.stringify(cluster.childSnapshots),
        cluster.importance,
        now,
        now,
      );
    }
  }
  reconciliation?.finish();
  if (keepHistory && !reuseStructure) {
    replayGraphCorrectionsForLayer(db, bookId, chapter, 'l1', now);
  }
  for (const edge of result.edges) {
    if (
      result.clusters.some(
        (cluster) =>
          [edge.source, edge.target].includes(cluster.clusterId) &&
          !retained.has(cluster.clusterId),
      )
    )
      continue;
    writeEdge(db, {
      bookId,
      layer: 'l1',
      source: retained.get(edge.source) ?? edge.source,
      target: retained.get(edge.target) ?? edge.target,
      edgeType: edge.edgeType,
      anchor: edge.anchor,
      now,
    });
  }
  if (questionsOnly || (keepHistory && !reuseStructure))
    db.prepare('DELETE FROM questions WHERE chapter_id=?').run(id);
  const insertQuestion =
    db.prepare(`INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  for (const question of result.questions) {
    if (
      (question.clusterId && !retained.has(question.clusterId)) ||
      !question.coverageObjectIds.every((member) => members.has(member))
    )
      continue;
    insertQuestion.run(
      randomUUID(),
      bookId,
      id,
      question.clusterId ? retained.get(question.clusterId)! : null,
      question.questionType,
      question.stem,
      JSON.stringify(question.answerPoints),
      JSON.stringify(question.coverageObjectIds),
      JSON.stringify(question.evidenceAnchors),
      now,
    );
  }
  const counts =
    prepMode === 'structure_only'
      ? {
          usable: claims.size,
          total: claims.size + (result.totalClusters - clusters.length),
        }
      : countChapterClusters(db, id);
  const { usable, total } = counts;
  const preserveFull = questionsOnly && previousState?.prep_mode === 'full';
  const errorCode = result.invalidStructureAnchors
    ? STRUCTURE_ANCHOR_INVALID
    : result.repairFailed
      ? QC_REPAIR_FAILED
      : null;
  const preReadingQuestions = result.questions.filter(
    (question) => question.questionType === 'pre_reading',
  );
  const preReadingMapJson =
    preReadingQuestions.length > 0 || result.stance !== null
      ? JSON.stringify({
          schemaVer: 1,
          promptVersion: promptVersionOf('prep-questions'),
          generatedAt: now,
          questions: preReadingQuestions.map((question) => ({
            questionKey: question.questionKey,
            stem: question.stem,
            whyItMatters: null,
            evidenceAnchors: question.evidenceAnchors,
          })),
          stance: result.stance,
        } satisfies PreReadingMapView)
      : null;
  const companionLessonJson = companionLesson
    ? JSON.stringify(remapCompanionLessonIds(companionLesson, retained))
    : null;
  const lessonAssignment = reuseStructure
    ? 'companion_lesson_json=coalesce(?,companion_lesson_json)'
    : 'companion_lesson_json=?';
  db.prepare(
    `UPDATE chapter_prep_states SET prep_mode=?,total_clusters=?,usable_clusters=?,status=?,error_code=?,prepared_at=?,updated_at=?,qa_language_used=?,pre_reading_map_json=coalesce(?,pre_reading_map_json),${lessonAssignment} WHERE chapter_id=?`,
  ).run(
    prepMode === 'full' && reuseStructure && result.incomplete && !preserveFull
      ? 'structure_only'
      : prepMode,
    total,
    usable,
    result.incomplete || usable < total ? 'partial_available' : 'ready',
    errorCode,
    now,
    now,
    qaLanguage,
    preReadingMapJson,
    companionLessonJson,
    id,
  );
}
