import type { DatabaseSync } from 'node:sqlite';
import type {
  CompanionHonestRedirect,
  CompanionJumpInTarget,
  CompanionMessageStructuredPayload,
  CompanionPrerequisiteSummary,
  CompanionIntensity,
  CompanionTrackMode,
  JumpCard,
} from '@qiandu/shared';
import type {
  CompanionBeatPlan,
  CompanionChapterPlan,
  CompanionClusterPlan,
} from './companion-beat-planner.ts';
import {
  createPlanLoader,
  hasPlayableContent,
  type ChapterRow,
  type LoadedChapter,
} from './companion-store.ts';

interface JumpInIntent {
  readonly matched: boolean;
  readonly explicitPhysicalPage: number | null;
}

const JUMP_INTENT_PATTERNS: readonly RegExp[] = [
  /从\s*第\s*\d+\s*页\s*开始/,
  /从\s*(?:当前(?:这|这一)?|这(?:一)?|本|这里|目前)\s*页?\s*开始/,
  /直接从?\s*(?:当前(?:这|这一)?|这(?:一)?|本|这里)\s*页?\s*(?:讲|读|开始|伴读)/,
  /(?:从这里|从这页|从这一页|从当前页)\s*(?:开始|起)/,
  /\bstart\s+(?:reading\s+)?from\s+(?:this\s+page|page\s+\d+)\b/i,
];

export function detectJumpInIntent(text: string): JumpInIntent {
  const trimmed = text.trim();
  if (!trimmed) return { matched: false, explicitPhysicalPage: null };
  const matched = JUMP_INTENT_PATTERNS.some((pattern) => pattern.test(trimmed));
  if (!matched) return { matched: false, explicitPhysicalPage: null };
  const pageMatch =
    /第\s*([0-9]{1,6})\s*页/.exec(trimmed) ??
    /\bpage\s+([0-9]{1,6})\b/i.exec(trimmed);
  const parsedPage = pageMatch ? Number(pageMatch[1]) : NaN;
  return {
    matched: true,
    explicitPhysicalPage:
      Number.isSafeInteger(parsedPage) && parsedPage >= 1 ? parsedPage : null,
  };
}

export interface JumpUnitInfo {
  readonly id: string;
  readonly unitIndex: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
}

interface JumpTargetSelection {
  readonly cluster: CompanionClusterPlan | null;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly beat: CompanionBeatPlan;
  readonly beatIndex: number;
  readonly beatTotal: number;
  readonly unitId: string | null;
  readonly isChapterStart: boolean;
}

function unitDistance(unit: JumpUnitInfo, page: number): number {
  if (page < unit.startPhysicalPage) return unit.startPhysicalPage - page;
  if (page > unit.endPhysicalPage) return page - unit.endPhysicalPage;
  return 0;
}

function chooseCoveringUnit(
  units: readonly JumpUnitInfo[],
  page: number,
): JumpUnitInfo | null {
  if (units.length === 0) return null;
  const covering = units
    .filter(
      (unit) => unit.startPhysicalPage <= page && page <= unit.endPhysicalPage,
    )
    .sort(
      (left, right) =>
        left.endPhysicalPage -
          left.startPhysicalPage -
          (right.endPhysicalPage - right.startPhysicalPage) ||
        left.unitIndex - right.unitIndex ||
        left.id.localeCompare(right.id),
    );
  if (covering[0]) return covering[0];
  const nearest = [...units].sort(
    (left, right) =>
      unitDistance(left, page) - unitDistance(right, page) ||
      left.unitIndex - right.unitIndex ||
      left.id.localeCompare(right.id),
  );
  return nearest[0] ?? null;
}

function beatContainsPage(beat: CompanionBeatPlan, page: number): boolean {
  return beat.startPhysicalPage <= page && page <= beat.endPhysicalPage;
}

function beatPageDistance(beat: CompanionBeatPlan, page: number): number {
  if (page < beat.startPhysicalPage) return beat.startPhysicalPage - page;
  if (page > beat.endPhysicalPage) return page - beat.endPhysicalPage;
  return 0;
}

function beatMatchesUnit(beat: CompanionBeatPlan, unitId: string): boolean {
  return beat.unitId === unitId || beat.unitIds.includes(unitId);
}

export function selectJumpTargetFromPlan(input: {
  readonly plan: CompanionChapterPlan;
  readonly units: readonly JumpUnitInfo[];
  readonly physicalPage: number;
}): JumpTargetSelection | null {
  const { plan, units, physicalPage } = input;
  const unit = chooseCoveringUnit(units, physicalPage);
  if (plan.clusters.length > 0) {
    let selected: {
      readonly cluster: CompanionClusterPlan;
      readonly index: number;
      readonly beat: CompanionBeatPlan;
    } | null = null;
    if (unit) {
      for (let index = 0; index < plan.clusters.length; index++) {
        const cluster = plan.clusters[index]!;
        const beat = cluster.beats.find((candidate) =>
          beatMatchesUnit(candidate, unit.id),
        );
        if (beat) {
          selected = { cluster, index, beat };
          break;
        }
      }
    }
    if (!selected) {
      let best: {
        cluster: CompanionClusterPlan;
        index: number;
        beat: CompanionBeatPlan;
        containing: boolean;
        distance: number;
        order: number;
      } | null = null;
      let order = 0;
      for (let index = 0; index < plan.clusters.length; index++) {
        const cluster = plan.clusters[index]!;
        for (const beat of cluster.beats) {
          const containing = beatContainsPage(beat, physicalPage);
          const candidate = {
            cluster,
            index,
            beat,
            containing,
            distance: beatPageDistance(beat, physicalPage),
            order,
          };
          order += 1;
          if (
            !best ||
            (candidate.containing && !best.containing) ||
            (candidate.containing === best.containing &&
              (candidate.distance < best.distance ||
                (candidate.distance === best.distance &&
                  candidate.order < best.order)))
          )
            best = candidate;
        }
      }
      if (best) selected = best;
    }
    if (!selected) return null;
    const { cluster, index, beat } = selected;
    return {
      cluster,
      clusterIndex: index + 1,
      clusterTotal: plan.clusters.length,
      beat,
      beatIndex: beat.beatIndex,
      beatTotal: beat.beatTotal,
      unitId: unit?.id ?? beat.unitId ?? null,
      isChapterStart: index === 0 && beat.beatIndex === 1,
    };
  }
  let chosen: CompanionBeatPlan | null = null;
  if (unit) {
    chosen =
      plan.unitBeats.find((beat) => beatMatchesUnit(beat, unit.id)) ?? null;
  }
  if (!chosen) {
    const containing = plan.unitBeats.find((beat) =>
      beatContainsPage(beat, physicalPage),
    );
    if (containing) chosen = containing;
  }
  if (!chosen) {
    const nearest = [...plan.unitBeats].sort(
      (left, right) =>
        beatPageDistance(left, physicalPage) -
          beatPageDistance(right, physicalPage) ||
        left.beatIndex - right.beatIndex,
    );
    chosen = nearest[0] ?? null;
  }
  if (!chosen) return null;
  return {
    cluster: null,
    clusterIndex: null,
    clusterTotal: plan.clusters.length,
    beat: chosen,
    beatIndex: chosen.beatIndex,
    beatTotal: chosen.beatTotal,
    unitId: unit?.id ?? chosen.unitId ?? null,
    isChapterStart: chosen.beatIndex === 1,
  };
}

const CHAPTER_ROW_COLUMNS =
  'ch.id, ch.chapter_index, ch.title, ch.start_physical_page, ch.end_physical_page, ' +
  'ch.prep_start_physical_page, ch.prep_end_physical_page, ch.section_kind, ch.prep_enabled';

type JumpTargetUnavailableReason =
  | 'page_out_of_range'
  | 'no_chapter'
  | 'non_body'
  | 'prep_disabled'
  | 'needs_ocr'
  | 'not_prepared'
  | 'no_content';

export interface JumpTargetReady {
  readonly kind: 'ready';
  readonly chapter: ChapterRow;
  readonly loaded: LoadedChapter;
  readonly selection: JumpTargetSelection;
  readonly physicalPage: number;
}

interface JumpTargetUnavailable {
  readonly kind: 'unavailable';
  readonly reason: JumpTargetUnavailableReason;
  readonly chapter: ChapterRow | null;
  readonly honestNotice: string;
  readonly redirect: CompanionHonestRedirect | null;
}

type JumpTargetResult = JumpTargetReady | JumpTargetUnavailable;

interface PreparedChapterRow {
  readonly id: string;
  readonly title: string;
  readonly start_physical_page: number;
  readonly end_physical_page: number;
  readonly prep_start_physical_page: number | null;
  readonly prep_end_physical_page: number | null;
}

function nearestPreparedRedirect(
  db: DatabaseSync,
  bookId: string,
  physicalPage: number,
  excludeChapterId: string | null,
): CompanionHonestRedirect | null {
  const rows = db
    .prepare(
      `SELECT ch.id, ch.title, ch.start_physical_page, ch.end_physical_page,
         ch.prep_start_physical_page, ch.prep_end_physical_page
       FROM book_chapters ch
       JOIN chapter_prep_states ps
         ON ps.chapter_id = ch.id AND ps.book_id = ch.book_id
       WHERE ch.book_id = ?
         AND ch.section_kind = 'content'
         AND ch.prep_enabled = 1
         AND ps.status IN ('ready', 'partial_available')
         AND ( ? IS NULL OR ch.id != ? )
       ORDER BY ch.chapter_index ASC, ch.rowid ASC`,
    )
    .all(
      bookId,
      excludeChapterId,
      excludeChapterId,
    ) as unknown as PreparedChapterRow[];
  let best: {
    readonly row: PreparedChapterRow;
    readonly page: number;
    readonly distance: number;
  } | null = null;
  for (const row of rows) {
    const start = Number(
      row.prep_start_physical_page ?? row.start_physical_page,
    );
    const end = Number(row.prep_end_physical_page ?? row.end_physical_page);
    const page =
      physicalPage < start ? start : physicalPage > end ? end : physicalPage;
    const distance = Math.abs(page - physicalPage);
    if (!best || distance < best.distance) best = { row, page, distance };
  }
  if (!best) return null;
  return {
    chapterId: best.row.id,
    chapterTitle: best.row.title,
    physicalPage: best.page,
    action: 'jump',
  };
}

const SECTION_LABELS: Readonly<Record<string, string>> = {
  front_matter: '前置辅文',
  back_matter: '后置辅文',
  toc: '目录',
};

function buildHonestNotice(
  reason: JumpTargetUnavailableReason,
  chapter: ChapterRow | null,
  physicalPage: number,
  redirect: CompanionHonestRedirect | null,
): string {
  const suggestionJump =
    redirect && redirect.action === 'jump' && redirect.physicalPage !== null
      ? `可以先从最近已备课的正文《${redirect.chapterTitle ?? '章节'}》第 ${redirect.physicalPage} 页开始伴读。`
      : '';
  const suggestionPrepare =
    redirect && redirect.action === 'prepare'
      ? '你可以先为这一章开启备课，完成后再回来从这一页开始。'
      : '';
  const title = chapter?.title ?? '当前章节';
  switch (reason) {
    case 'page_out_of_range':
      return `第 ${physicalPage} 页超出了本书的页码范围，无法从这一页开始伴读。${suggestionJump}`;
    case 'no_chapter':
      return `第 ${physicalPage} 页不在这本书的任何章节范围内，无法从这一页开始伴读。${suggestionJump}`;
    case 'non_body': {
      const label = SECTION_LABELS[chapter?.section_kind ?? ''] ?? '辅文';
      return `第 ${physicalPage} 页属于《${title}》的${label}，不在正文伴读范围内，这里不会凭空编造讲解。${suggestionJump || '请翻到正文页后再从当前页开始伴读。'}`;
    }
    case 'prep_disabled':
      return `《${title}》未开启备课，不在伴读范围内。${suggestionJump || '请先在章节设置里为正文开启备课。'}`;
    case 'needs_ocr':
      return `第 ${physicalPage} 页所在的《${title}》需要先完成文字识别，才能备课并开始伴读。${suggestionJump || suggestionPrepare}`;
    case 'not_prepared':
      return `《${title}》还没有完成备课，暂时无法从第 ${physicalPage} 页开始伴读。${suggestionJump || suggestionPrepare || '请先完成本章备课后再来。'}`;
    case 'no_content':
      return `《${title}》目前没有可用的正文分段可供伴读，无法从第 ${physicalPage} 页开始。${suggestionJump || suggestionPrepare}`;
  }
}

export function locateJumpTarget(
  db: DatabaseSync,
  bookId: string,
  book: { readonly page_count: number },
  physicalPage: number,
): JumpTargetResult {
  if (
    !Number.isSafeInteger(physicalPage) ||
    physicalPage < 1 ||
    physicalPage > Number(book.page_count ?? 0)
  ) {
    return {
      kind: 'unavailable',
      reason: 'page_out_of_range',
      chapter: null,
      honestNotice: buildHonestNotice(
        'page_out_of_range',
        null,
        physicalPage,
        null,
      ),
      redirect: nearestPreparedRedirect(db, bookId, physicalPage, null),
    };
  }
  const chapter =
    (db
      .prepare(
        `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
         WHERE ch.book_id = ?
           AND ch.start_physical_page <= ?
           AND ch.end_physical_page >= ?
         ORDER BY ch.level DESC, ch.chapter_index ASC, ch.rowid ASC
         LIMIT 1`,
      )
      .get(bookId, physicalPage, physicalPage) as ChapterRow | undefined) ??
    null;
  if (!chapter) {
    const redirect = nearestPreparedRedirect(db, bookId, physicalPage, null);
    return {
      kind: 'unavailable',
      reason: 'no_chapter',
      chapter: null,
      honestNotice: buildHonestNotice(
        'no_chapter',
        null,
        physicalPage,
        redirect,
      ),
      redirect,
    };
  }
  const unavailableOffChapter = (
    reason: JumpTargetUnavailableReason,
    redirect: CompanionHonestRedirect | null,
  ): JumpTargetUnavailable => ({
    kind: 'unavailable',
    reason,
    chapter,
    honestNotice: buildHonestNotice(reason, chapter, physicalPage, redirect),
    redirect,
  });
  if (chapter.section_kind !== 'content')
    return unavailableOffChapter(
      'non_body',
      nearestPreparedRedirect(db, bookId, physicalPage, null),
    );
  if (chapter.prep_enabled !== 1)
    return unavailableOffChapter(
      'prep_disabled',
      nearestPreparedRedirect(db, bookId, physicalPage, null),
    );
  const prepState = db
    .prepare(
      'SELECT status FROM chapter_prep_states WHERE chapter_id = ? AND book_id = ?',
    )
    .get(chapter.id, bookId) as { status?: string } | undefined;
  const status = prepState?.status ?? 'not_started';
  if (status === 'needs_ocr')
    return unavailableOffChapter(
      'needs_ocr',
      nearestPreparedRedirect(db, bookId, physicalPage, null),
    );
  if (status !== 'ready' && status !== 'partial_available') {
    const redirect: CompanionHonestRedirect = {
      chapterId: chapter.id,
      chapterTitle: chapter.title,
      physicalPage: null,
      action: 'prepare',
    };
    return unavailableOffChapter('not_prepared', redirect);
  }
  const loaded = createPlanLoader(db, bookId)(chapter.id);
  if (!loaded || !hasPlayableContent(loaded)) {
    return unavailableOffChapter(
      'no_content',
      nearestPreparedRedirect(db, bookId, physicalPage, null),
    );
  }
  const units = (
    db
      .prepare(
        `SELECT id, unit_index, start_physical_page, end_physical_page
         FROM reading_units WHERE book_id = ? AND chapter_id = ?
         ORDER BY unit_index ASC, id ASC`,
      )
      .all(bookId, chapter.id) as unknown as Array<{
      id: string;
      unit_index: number;
      start_physical_page: number;
      end_physical_page: number;
    }>
  ).map((row) => ({
    id: row.id,
    unitIndex: Number(row.unit_index),
    startPhysicalPage: Number(row.start_physical_page),
    endPhysicalPage: Number(row.end_physical_page),
  }));
  const selection = selectJumpTargetFromPlan({
    plan: loaded.plan,
    units,
    physicalPage,
  });
  if (!selection) {
    return unavailableOffChapter(
      'no_content',
      nearestPreparedRedirect(db, bookId, physicalPage, null),
    );
  }
  return {
    kind: 'ready',
    chapter,
    loaded,
    selection,
    physicalPage,
  };
}

export function jumpInTargetInfo(
  target: JumpTargetReady,
): CompanionJumpInTarget {
  const { chapter, selection, physicalPage } = target;
  const { beat, cluster } = selection;
  return {
    physicalPage,
    chapterId: chapter.id,
    chapterTitle: chapter.title,
    clusterId: cluster?.clusterId ?? null,
    clusterClaim: cluster?.claim ?? null,
    clusterIndex: selection.clusterIndex,
    clusterTotal: selection.clusterTotal,
    unitId: selection.unitId,
    beatIndex: selection.beatIndex,
    beatTotal: selection.beatTotal,
    startPhysicalPage: beat.startPhysicalPage,
    endPhysicalPage: beat.endPhysicalPage,
  };
}

function buildJumpInOrientation(target: JumpTargetReady): string {
  const { chapter, selection, physicalPage } = target;
  const { cluster } = selection;
  if (cluster) {
    const position =
      selection.clusterIndex !== null && selection.clusterTotal > 0
        ? `论点 ${selection.clusterIndex}/${selection.clusterTotal} · 第 ${selection.beatIndex}/${selection.beatTotal} 段`
        : `第 ${selection.beatIndex}/${selection.beatTotal} 段`;
    return (
      `这里是《${chapter.title}》第 ${physicalPage} 页，我们从「${cluster.claim}」切入（${position}）。` +
      `先不管前面没读的部分，只看这一小段，一起把这一论点的关键转折拆开。`
    );
  }
  return (
    `这里是《${chapter.title}》第 ${physicalPage} 页，我们从原文第 ${selection.beatIndex}/${selection.beatTotal} 段切入。` +
    `先不管前面没读的部分，只看这一小段，一起把它的关键转折拆开。`
  );
}

function readingTaskText(
  target: JumpTargetReady,
  clusterIndex: number | null,
  clusterTotal: number,
): string {
  const { beat } = target.selection;
  const pages =
    beat.startPhysicalPage === beat.endPhysicalPage
      ? `PDF 第 ${beat.startPhysicalPage} 页`
      : `PDF 第 ${beat.startPhysicalPage}–${beat.endPhysicalPage} 页`;
  const progress =
    clusterIndex !== null && clusterTotal > 0
      ? `论点 ${clusterIndex}/${clusterTotal} · 第 ${beat.beatIndex}/${beat.beatTotal} 段`
      : `第 ${beat.beatIndex}/${beat.beatTotal} 段`;
  return `现在读这一小段（${progress}）：${pages}。读完后点「我读完了」；如果暂时读不下去，也可以点「跳过」。`;
}

export function buildDeterministicJumpInView(input: {
  readonly target: JumpTargetReady;
  readonly intensity: CompanionIntensity;
  readonly trackMode?: CompanionTrackMode;
  readonly prerequisites: readonly CompanionPrerequisiteSummary[];
  readonly jumpCards: readonly JumpCard[];
  readonly prefix?: string;
}): {
  readonly phase: 'jump_in_intro' | 'beat_reading';
  readonly clusterId: string | null;
  readonly unitId: string | null;
  readonly content: string;
  readonly structuredPayload: CompanionMessageStructuredPayload;
} {
  const { target, intensity, trackMode = 'read_guided' } = input;
  const { prerequisites, jumpCards, prefix } = input;
  const { selection } = target;
  const info = jumpInTargetInfo(target);
  const orientation = buildJumpInOrientation(target);
  const withPrefix = (text: string) => (prefix ? `${prefix}\n\n${text}` : text);
  if (intensity === 'light' && trackMode !== 'coach_explain') {
    const { beat, clusterIndex, clusterTotal } = selection;
    const taskText = readingTaskText(target, clusterIndex, clusterTotal);
    return {
      phase: 'beat_reading',
      clusterId: selection.cluster?.clusterId ?? null,
      unitId: selection.unitId,
      content: withPrefix(`${orientation}\n\n${taskText}`),
      structuredPayload: {
        jumpIn: info,
        ...(prerequisites.length > 0 ? { prerequisites } : {}),
        ...(jumpCards.length > 0 ? { jumpCards } : {}),
        readingTask: {
          startAnchor: beat.startAnchor,
          endAnchor: beat.endAnchor,
          startPhysicalPage: beat.startPhysicalPage,
          endPhysicalPage: beat.endPhysicalPage,
          clusterIndex,
          clusterTotal,
          beatIndex: beat.beatIndex,
          beatTotal: beat.beatTotal,
          clusterId: selection.cluster?.clusterId ?? null,
          unitId: beat.unitId,
        },
      },
    };
  }
  return {
    phase: 'jump_in_intro',
    clusterId: selection.cluster?.clusterId ?? null,
    unitId: selection.unitId,
    content: withPrefix(orientation),
    structuredPayload: {
      jumpIn: info,
      ...(prerequisites.length > 0 ? { prerequisites } : {}),
      ...(jumpCards.length > 0 ? { jumpCards } : {}),
    },
  };
}
