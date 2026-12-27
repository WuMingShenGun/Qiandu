import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  QUIZ_LENSES,
  QUIZ_SCOPES,
  QUIZ_SYNC_RATINGS,
  buildBookReadHashUrl,
  canonicalizeAnchorText,
  type CreateQuizSessionRequest,
  type FollowupQuizItemRequest,
  type GatewayStreamEvent,
  type GradeQuizItemRequest,
  type JumpCard,
  type NoteAnchor,
  type NoteRecord,
  type QuoteAnchor,
  type QuizFollowupMessage,
  type QuizFollowupStreamEvent,
  type QuizGradeStreamEvent,
  type QuizGroundedVerdict,
  type QuizItemView,
  type QuizLens,
  type QuizReasoningVerdict,
  type QuizScope,
  type QuizSessionDetailResponse,
  type QuizSessionListResponse,
  type QuizSessionStatus,
  type QuizSessionSummary,
  type QuizStance,
  type QuizSyncRating,
  type SaveQuizItemNoteResponse,
  type SyncQuizItemFsrsRequest,
  type SyncQuizItemFsrsResponse,
  type SyncQuizItemFsrsResultItem,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  loadChapterPages,
  type ChapterPage,
} from '../library/chapter-pages.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { NoteService } from '../notes/note-service.ts';
import { extractCanonicalTerms } from './canonical-terms.ts';
import { createJudgmentService } from './checkpoint-service.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { createAnchorResolver } from './prep-anchor-resolver.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sampleQuizTargets } from './quiz-target-sampler.ts';
import { sessionError } from './reading-progress-service.ts';
import {
  QUIZ_VERDICT_FENCE,
  buildQuizFollowupPrompt,
  buildQuizGeneratePrompt,
  buildQuizGradePrompt,
  parseQuizGenerateOutput,
  parseQuizGradeOutput,
} from './wave3-prompts.ts';

const LENS_SET: ReadonlySet<string> = new Set(QUIZ_LENSES);
const SCOPE_SET: ReadonlySet<string> = new Set(QUIZ_SCOPES);
const SYNC_RATING_SET: ReadonlySet<string> = new Set(QUIZ_SYNC_RATINGS);
const VERDICT_FENCE_LINE = `\`\`\`${QUIZ_VERDICT_FENCE}`;
const DEFAULT_ERROR_MAX_LEN = 240;

interface StoredStem {
  readonly title: string;
  readonly prompt: string;
  readonly requiresStanceChoice: boolean;
  readonly hiddenTruthStance: QuizStance | null;
  readonly trapExplanation: string | null;
  readonly referencePoints: readonly string[];
  readonly matchedObjectIds?: readonly string[];
  readonly weakObjectIds?: readonly string[];
  readonly followupPrompt?: string | null;
}

interface QuizSessionRow {
  readonly id: string;
  readonly book_id: string;
  readonly scope_kind: QuizScope;
  readonly allowed_chapter_ids_json: string;
  readonly lenses_json: string;
  readonly item_count: number;
  readonly status: QuizSessionStatus;
  readonly error_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly answered_count?: number;
}

interface QuizItemRow {
  readonly id: string;
  readonly quiz_session_id: string;
  readonly book_id: string;
  readonly item_index: number;
  readonly lens: QuizLens;
  readonly target_object_ids_json: string;
  readonly target_cluster_ids_json: string;
  readonly source_note_id: string | null;
  readonly stem_json: string;
  readonly evidence_anchors_json: string;
  readonly user_stance: QuizStance | null;
  readonly answer_text: string | null;
  readonly feedback_md: string | null;
  readonly thought: string | null;
  readonly grounded_verdict: QuizGroundedVerdict | null;
  readonly reasoning_verdict: QuizReasoningVerdict | null;
  readonly jump_cards_json: string;
  readonly followup_messages_json: string;
  readonly fsrs_synced_at: string | null;
  readonly saved_note_id: string | null;
  readonly request_id: string | null;
  readonly created_at: string;
  readonly answered_at: string | null;
}

interface ChapterInfoRow {
  readonly id: string;
  readonly title: string;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
}

interface QuizGradeStreamOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: QuizGradeStreamEvent) => void;
}

interface QuizFollowupStreamOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: QuizFollowupStreamEvent) => void;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof ModelServiceError
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : 'Quiz generation failed.';
  return raw
    .replace(/\b(?:sk|pk|key|token|bearer)[-_a-zA-Z0-9]{12,}\b/gi, '[redacted]')
    .slice(0, DEFAULT_ERROR_MAX_LEN);
}

function assertCognitiveBook(db: DatabaseSync, bookId: string) {
  const book = db
    .prepare(
      `SELECT id, title, qa_language AS qaLanguage, reading_mode AS readingMode
       FROM books WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        id: string;
        title: string;
        qaLanguage: string;
        readingMode: 'cognitive' | 'reflective';
      }
    | undefined;
  if (!book) sessionError(404, 'Book not found.');
  if (book.readingMode !== 'cognitive') {
    sessionError(409, 'Quiz workshop is only available in cognitive mode.');
  }
  return book;
}

function toSessionSummary(
  row: QuizSessionRow,
  answeredCount: number,
): QuizSessionSummary {
  return {
    id: row.id,
    bookId: row.book_id,
    scopeKind: row.scope_kind,
    allowedChapterIds: parseJson<string[]>(row.allowed_chapter_ids_json, []),
    lenses: parseJson<QuizLens[]>(row.lenses_json, []),
    itemCount: Number(row.item_count),
    answeredCount,
    status: row.status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Projects a DB row into reader-facing QuizItemView.
 * Strictly redacts hiddenTruthStance, trapExplanation, and referencePoints
 * while the item is unanswered (answered_at IS NULL).
 */
function toItemView(row: QuizItemRow): QuizItemView {
  const storedStem = parseJson<StoredStem>(row.stem_json, {
    title: '',
    prompt: '',
    requiresStanceChoice: false,
    hiddenTruthStance: null,
    trapExplanation: null,
    referencePoints: [],
  });
  const isAnswered = row.answered_at !== null;
  return {
    id: row.id,
    quizSessionId: row.quiz_session_id,
    bookId: row.book_id,
    itemIndex: Number(row.item_index),
    lens: row.lens,
    targetObjectIds: parseJson<string[]>(row.target_object_ids_json, []),
    targetClusterIds: parseJson<string[]>(row.target_cluster_ids_json, []),
    sourceNoteId: row.source_note_id,
    stem: {
      title: storedStem.title,
      prompt: storedStem.prompt,
      requiresStanceChoice: storedStem.requiresStanceChoice,
    },
    revealedKey: isAnswered
      ? {
          hiddenTruthStance: storedStem.hiddenTruthStance ?? null,
          trapExplanation: storedStem.trapExplanation ?? null,
          referencePoints: storedStem.referencePoints ?? [],
        }
      : null,
    evidenceAnchors: parseJson<QuoteAnchor[]>(row.evidence_anchors_json, []),
    userStance: row.user_stance,
    answerText: row.answer_text,
    feedbackMd: row.feedback_md,
    thought: row.thought,
    groundedVerdict: row.grounded_verdict,
    reasoningVerdict: row.reasoning_verdict,
    matchedObjectIds: isAnswered ? (storedStem.matchedObjectIds ?? []) : [],
    weakObjectIds: isAnswered ? (storedStem.weakObjectIds ?? []) : [],
    followupPrompt: isAnswered ? (storedStem.followupPrompt ?? null) : null,
    jumpCards: parseJson<JumpCard[]>(row.jump_cards_json, []),
    followupMessages: parseJson<QuizFollowupMessage[]>(
      row.followup_messages_json,
      [],
    ),
    fsrsSyncedAt: row.fsrs_synced_at,
    savedNoteId: row.saved_note_id,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

function loadAllowedChapterInfo(
  db: DatabaseSync,
  bookId: string,
  allowedChapterIds: readonly string[],
): ChapterInfoRow[] {
  if (allowedChapterIds.length === 0) return [];
  const placeholders = allowedChapterIds.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT id, title, start_physical_page AS startPhysicalPage,
              end_physical_page AS endPhysicalPage
       FROM book_chapters
       WHERE book_id = ? AND id IN (${placeholders})
       ORDER BY chapter_index ASC`,
    )
    .all(bookId, ...allowedChapterIds) as unknown as ChapterInfoRow[];
}

function loadAllowedPages(
  db: DatabaseSync,
  bookId: string,
  chapters: readonly ChapterInfoRow[],
): ChapterPage[] {
  const byPage = new Map<number, ChapterPage>();
  for (const ch of chapters) {
    const pages = loadChapterPages(
      db,
      bookId,
      ch.startPhysicalPage,
      ch.endPhysicalPage,
    );
    for (const page of pages) {
      if (!byPage.has(page.physicalPage)) {
        byPage.set(page.physicalPage, {
          ...page,
          canonicalText: canonicalizeAnchorText(page.canonicalText),
        });
      }
    }
  }
  return [...byPage.values()].sort((a, b) => a.physicalPage - b.physicalPage);
}

function verifyAnchorsInFence(
  candidates: readonly { physicalPage: number; quote: string }[],
  allowedPages: readonly ChapterPage[],
): QuoteAnchor[] {
  const allowedPageNums = new Set(allowedPages.map((p) => p.physicalPage));
  const resolve = createAnchorResolver(allowedPages);
  const sources = new Map(
    allowedPages.map((p) => [p.physicalPage, p.canonicalText]),
  );
  const verified: QuoteAnchor[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!allowedPageNums.has(candidate.physicalPage)) continue;
    const source = sources.get(candidate.physicalPage);
    const quote = canonicalizeAnchorText(candidate.quote);
    if (!source || !quote || !source.includes(quote)) continue;
    const resolved = resolve({ physicalPage: candidate.physicalPage, quote });
    if (!resolved) continue;
    const key = `${resolved.physicalPage}:${resolved.startOffset}:${resolved.endOffset}`;
    if (seen.has(key)) continue;
    seen.add(key);
    verified.push(resolved);
  }
  return verified;
}

function buildJumpCardsFromAnchors(
  bookId: string,
  bookTitle: string,
  chapters: readonly ChapterInfoRow[],
  anchors: readonly QuoteAnchor[],
): JumpCard[] {
  return anchors.map((anchor, idx) => {
    const ch = chapters.find(
      (c) =>
        anchor.physicalPage >= c.startPhysicalPage &&
        anchor.physicalPage <= c.endPhysicalPage,
    );
    return {
      id: `quiz-jc-${anchor.physicalPage}-${anchor.startOffset}-${idx}`,
      marker: `Q${idx + 1}`,
      kind: 'book_chunk',
      bookId,
      bookTitle,
      chapterId: ch?.id ?? null,
      chapterTitle: ch?.title ?? null,
      physicalPage: anchor.physicalPage,
      printedPage: anchor.printedPage,
      noteId: null,
      excerpt: anchor.quote.slice(0, 160),
      targetHashUrl: buildBookReadHashUrl(
        bookId,
        anchor.physicalPage,
        undefined,
        {
          startOffset: anchor.startOffset,
          endOffset: anchor.endOffset,
          layerType: anchor.layerType,
        },
      ),
    };
  });
}

/**
 * Stream-safe filter for ```qiandu-quiz-verdict fenced blocks so raw JSON
 * verdicts never reach text_delta SSE events.
 */
function createQuizFenceStreamFilter() {
  let buffer = '';
  let suppressing = false;
  return {
    push(chunk: string): string {
      if (suppressing) return '';
      buffer += chunk;
      let out = '';
      while (buffer.length > 0 && !suppressing) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) {
          const trimmed = buffer.trimStart();
          if (
            trimmed.startsWith('`') &&
            (VERDICT_FENCE_LINE.startsWith(trimmed) ||
              trimmed.startsWith(VERDICT_FENCE_LINE))
          ) {
            break;
          }
          if (trimmed.length === 0) break;
          out += buffer;
          buffer = '';
          break;
        }
        const line = buffer.slice(0, nl);
        const trimmed = line.trim();
        if (
          trimmed.toLowerCase().startsWith(VERDICT_FENCE_LINE) ||
          trimmed.toLowerCase().startsWith('```qiandu-')
        ) {
          suppressing = true;
          buffer = '';
          break;
        }
        out += `${line}\n`;
        buffer = buffer.slice(nl + 1);
      }
      return out;
    },
    flush(): string {
      if (suppressing || buffer.length === 0) {
        buffer = '';
        return '';
      }
      const trimmed = buffer.trim();
      if (
        trimmed.toLowerCase().startsWith(VERDICT_FENCE_LINE) ||
        trimmed.toLowerCase().startsWith('```qiandu-')
      ) {
        buffer = '';
        return '';
      }
      const rest = buffer;
      buffer = '';
      return rest;
    },
  };
}

function stripAnyVerdictFence(text: string): string {
  const idx = text.search(/```[ \t]*qiandu-/i);
  return (idx >= 0 ? text.slice(0, idx) : text).trim();
}

function mapGroundedToSyncRating(
  verdict: QuizGroundedVerdict | null,
): QuizSyncRating {
  if (verdict === 'missed') return 'again';
  if (verdict === 'strong') return 'good';
  return 'hard';
}

function mapGroundedToPointVerdict(
  verdict: QuizGroundedVerdict | null,
): 'hit' | 'partial' | 'missed' {
  if (verdict === 'strong') return 'hit';
  if (verdict === 'missed') return 'missed';
  return 'partial';
}

export function createQuizService(
  runtime: PrepRuntime,
  noteService: NoteService | null,
) {
  const { db, clock, gateway, appRoot, promptsDir } = runtime;
  const { timing, scheduler } = createJudgmentService(runtime);

  function loadSessionRow(bookId: string, sessionId: string): QuizSessionRow {
    const row = db
      .prepare(`SELECT * FROM quiz_sessions WHERE id = ? AND book_id = ?`)
      .get(sessionId, bookId) as unknown as QuizSessionRow | undefined;
    if (!row) sessionError(404, 'Quiz session not found.');
    return row;
  }

  function loadItemRow(
    bookId: string,
    sessionId: string,
    itemId: string,
  ): QuizItemRow {
    const row = db
      .prepare(
        `SELECT * FROM quiz_items
         WHERE id = ? AND quiz_session_id = ? AND book_id = ?`,
      )
      .get(itemId, sessionId, bookId) as unknown as QuizItemRow | undefined;
    if (!row) sessionError(404, 'Quiz item not found.');
    return row;
  }

  function loadItemEvidenceAndTerms(
    bookId: string,
    session: QuizSessionRow,
    item: QuizItemRow,
  ) {
    const allowedChapterIds = parseJson<string[]>(
      session.allowed_chapter_ids_json,
      [],
    );
    const chapters = loadAllowedChapterInfo(db, bookId, allowedChapterIds);
    const allowedPages = loadAllowedPages(db, bookId, chapters);
    const targetObjectIds = parseJson<string[]>(
      item.target_object_ids_json,
      [],
    );
    const targetClusterIds = parseJson<string[]>(
      item.target_cluster_ids_json,
      [],
    );
    const storedStem = parseJson<StoredStem>(item.stem_json, {
      title: '',
      prompt: '',
      requiresStanceChoice: false,
      hiddenTruthStance: null,
      trapExplanation: null,
      referencePoints: [],
    });

    const objectRows =
      targetObjectIds.length > 0
        ? (db
            .prepare(
              `SELECT id, statement, anchors_json AS anchorsJson
               FROM knowledge_objects
               WHERE book_id = ? AND id IN (${targetObjectIds.map(() => '?').join(',')})`,
            )
            .all(bookId, ...targetObjectIds) as Array<{
            id: string;
            statement: string;
            anchorsJson: string;
          }>)
        : [];
    const clusterRows =
      targetClusterIds.length > 0
        ? (db
            .prepare(
              `SELECT id, claim FROM argument_clusters
               WHERE book_id = ? AND id IN (${targetClusterIds.map(() => '?').join(',')})`,
            )
            .all(bookId, ...targetClusterIds) as Array<{
            id: string;
            claim: string;
          }>)
        : [];

    const allowNotesRow = db
      .prepare(
        'SELECT allow_ai_read_notes AS allow FROM runtime_settings WHERE id = 1',
      )
      .get() as { allow: number } | undefined;
    const allowAiReadNotes = allowNotesRow?.allow === 1;
    const sourceNote =
      allowAiReadNotes && item.source_note_id
        ? ((db
            .prepare(
              `SELECT id, category, quote, body
               FROM notes WHERE id = ? AND book_id = ? AND deleted_at IS NULL`,
            )
            .get(item.source_note_id, bookId) as
            | {
                id: string;
                category: string;
                quote: string | null;
                body: string;
              }
            | undefined) ?? null)
        : null;

    const evidenceAnchors = parseJson<QuoteAnchor[]>(
      item.evidence_anchors_json,
      [],
    );
    const excerptPages = new Set<number>(
      evidenceAnchors.map((a) => a.physicalPage),
    );
    for (const obj of objectRows) {
      for (const anchor of parseJson<QuoteAnchor[]>(obj.anchorsJson, [])) {
        excerptPages.add(anchor.physicalPage);
      }
    }
    const excerpts = allowedPages
      .filter((page) => excerptPages.has(page.physicalPage))
      .map((page) => ({
        physicalPage: page.physicalPage,
        printedPage: page.printedPage,
        text: page.canonicalText.slice(0, 2000),
      }));

    const canonicalTerms = extractCanonicalTerms({
      answerPoints: storedStem.referencePoints,
      objectStatements: objectRows.map((o) => o.statement),
      clusterClaims: clusterRows.map((c) => c.claim),
    });

    return {
      allowedChapterIds,
      chapters,
      allowedPages,
      targetObjectIds,
      targetClusterIds,
      storedStem,
      canonicalTerms,
      evidencePack: {
        objects: objectRows.map((o) => ({
          objectId: o.id,
          statement: o.statement,
        })),
        clusters: clusterRows.map((c) => ({
          clusterId: c.id,
          claim: c.claim,
        })),
        sourceNote,
        excerpts,
      },
    };
  }

  function listSessions(bookId: string): QuizSessionListResponse {
    assertCognitiveBook(db, bookId);
    const rows = db
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM quiz_items i
                 WHERE i.quiz_session_id = s.id AND i.answered_at IS NOT NULL) AS answered_count
         FROM quiz_sessions s
         WHERE s.book_id = ?
         ORDER BY s.created_at DESC, s.rowid DESC`,
      )
      .all(bookId) as unknown as QuizSessionRow[];
    return {
      sessions: rows.map((row) =>
        toSessionSummary(row, Number(row.answered_count ?? 0)),
      ),
    };
  }

  function getSession(
    bookId: string,
    sessionId: string,
  ): QuizSessionDetailResponse {
    assertCognitiveBook(db, bookId);
    const sessionRow = loadSessionRow(bookId, sessionId);
    const itemRows = db
      .prepare(
        `SELECT * FROM quiz_items
         WHERE book_id = ? AND quiz_session_id = ?
         ORDER BY item_index ASC, rowid ASC`,
      )
      .all(bookId, sessionId) as unknown as QuizItemRow[];
    const answeredCount = itemRows.filter((i) => i.answered_at !== null).length;
    return {
      session: toSessionSummary(sessionRow, answeredCount),
      items: itemRows.map(toItemView),
    };
  }

  async function createSession(
    bookId: string,
    input: CreateQuizSessionRequest,
  ): Promise<QuizSessionDetailResponse> {
    assertCognitiveBook(db, bookId);
    if (!SCOPE_SET.has(input.scopeKind)) {
      sessionError(400, 'Invalid scopeKind.');
    }
    if (
      !Number.isInteger(input.itemCount) ||
      input.itemCount < 1 ||
      input.itemCount > 15
    ) {
      sessionError(400, 'itemCount must be an integer between 1 and 15.');
    }
    if (
      !Array.isArray(input.lenses) ||
      input.lenses.length === 0 ||
      !input.lenses.every((lens) => LENS_SET.has(lens))
    ) {
      sessionError(
        400,
        'lenses must be a non-empty array of valid quiz lenses.',
      );
    }

    const requestId =
      input.requestId ?? `quiz_gen_${randomBytes(6).toString('hex')}`;
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);

    const nowIso = clock.toIsoString();
    const sampled = sampleQuizTargets(db, {
      bookId,
      scopeKind: input.scopeKind,
      selectedChapterIds: input.selectedChapterIds,
      includeUnread: input.includeUnread ?? false,
      lenses: input.lenses,
      itemCount: input.itemCount,
      nowIso,
    });

    const sessionId = `qs_${randomBytes(8).toString('hex')}`;
    const effectiveLenses = [
      ...new Set(sampled.items.map((slot) => slot.lens)),
    ];

    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO quiz_sessions (
           id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json,
           item_count, status, error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'generating', NULL, ?, ?)`,
      ).run(
        sessionId,
        bookId,
        input.scopeKind,
        JSON.stringify(sampled.allowedChapterIds),
        JSON.stringify(effectiveLenses),
        sampled.items.length,
        nowIso,
        nowIso,
      );
    });

    try {
      const prompt = buildQuizGeneratePrompt(
        appRoot,
        {
          bookTitle: sampled.bookTitle,
          qaLanguage: sampled.qaLanguage,
          cognitiveArchetype: sampled.cognitiveArchetype,
          allowedChapters: sampled.allowedChapters.map((ch) => ({
            chapterId: ch.chapterId,
            title: ch.title,
            startPhysicalPage: ch.startPhysicalPage,
            endPhysicalPage: ch.endPhysicalPage,
          })),
          evidencePack: sampled.evidencePack,
          items: sampled.items.map((slot) => ({
            itemIndex: slot.itemIndex,
            lens: slot.lens,
            targetObjectIds: slot.targetObjectIds,
            targetClusterIds: slot.targetClusterIds,
            ...(slot.sourceNote ? { sourceNote: slot.sourceNote } : {}),
          })),
        },
        promptsDir,
      );

      const response = await gateway.invoke({
        bookId,
        taskType: 'learn',
        requestId,
        model: input.model,
        providerId: input.providerId,
        reasoningLevel: input.reasoningLevel,
        messages: [{ role: 'user', content: prompt }],
      });

      const parsed = parseQuizGenerateOutput(response.text);
      if (!parsed.ok || parsed.value.items.length === 0) {
        throw new ModelServiceError({
          statusCode: 422,
          code: 'QUALITY_GATE_FAILED',
          category: 'task_failed',
          retryable: true,
          requestId,
          message: parsed.ok
            ? 'Quiz generation returned zero items.'
            : `Quiz generation output invalid: ${parsed.error}`,
        });
      }

      const allowedChapterInfo = loadAllowedChapterInfo(
        db,
        bookId,
        sampled.allowedChapterIds,
      );
      const allowedPages = loadAllowedPages(db, bookId, allowedChapterInfo);
      const finishedAt = clock.toIsoString();

      const generatedByIndex = new Map(
        parsed.value.items.map((item) => [item.itemIndex, item]),
      );

      withImmediateTransaction(db, () => {
        const insertItem = db.prepare(
          `INSERT INTO quiz_items (
             id, quiz_session_id, book_id, item_index, lens,
             target_object_ids_json, target_cluster_ids_json, source_note_id,
             stem_json, evidence_anchors_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        for (let i = 0; i < sampled.items.length; i++) {
          const slot = sampled.items[i]!;
          const gen =
            generatedByIndex.get(slot.itemIndex) ?? parsed.value.items[i];
          if (!gen) continue;

          const verifiedAnchors = verifyAnchorsInFence(
            gen.evidenceAnchors,
            allowedPages,
          );
          const stem: StoredStem = {
            title: gen.title,
            prompt: gen.prompt,
            requiresStanceChoice:
              slot.lens === 'fallacy_trap' ? true : gen.requiresStanceChoice,
            hiddenTruthStance: gen.hiddenTruthStance,
            trapExplanation: gen.trapExplanation,
            referencePoints: gen.referencePoints,
          };

          insertItem.run(
            `qi_${randomBytes(8).toString('hex')}`,
            sessionId,
            bookId,
            slot.itemIndex,
            slot.lens,
            JSON.stringify(slot.targetObjectIds),
            JSON.stringify(slot.targetClusterIds),
            slot.sourceNoteId,
            JSON.stringify(stem),
            JSON.stringify(verifiedAnchors),
            finishedAt,
          );
        }

        db.prepare(
          `UPDATE quiz_sessions SET status = 'active', error_message = NULL, updated_at = ?
           WHERE id = ? AND book_id = ?`,
        ).run(finishedAt, sessionId, bookId);
      });

      return getSession(bookId, sessionId);
    } catch (error) {
      const failedAt = clock.toIsoString();
      const message = sanitizeErrorMessage(error);
      db.prepare(
        `UPDATE quiz_sessions SET status = 'failed', error_message = ?, updated_at = ?
         WHERE id = ? AND book_id = ?`,
      ).run(message, failedAt, sessionId, bookId);
      throw error;
    }
  }

  async function gradeItem(
    bookId: string,
    sessionId: string,
    itemId: string,
    input: GradeQuizItemRequest,
    options?: QuizGradeStreamOptions,
  ): Promise<{ item: QuizItemView; sessionStatus: QuizSessionStatus }> {
    const book = assertCognitiveBook(db, bookId);
    if (!input.requestId || !input.requestId.trim()) {
      sessionError(400, 'requestId is required.');
    }
    if (typeof input.answerText !== 'string' || !input.answerText.trim()) {
      sessionError(400, 'answerText is required.');
    }

    const session = loadSessionRow(bookId, sessionId);
    const item = loadItemRow(bookId, sessionId, itemId);

    // requestId idempotency
    if (item.answered_at !== null) {
      if (item.request_id === input.requestId) {
        return {
          item: toItemView(item),
          sessionStatus: session.status,
        };
      }
      sessionError(409, 'Quiz item has already been graded.');
    }

    if (item.lens === 'fallacy_trap') {
      if (input.userStance !== 'valid' && input.userStance !== 'flawed') {
        sessionError(
          400,
          'userStance ("valid" or "flawed") is required for fallacy_trap items.',
        );
      }
    }

    createCognitiveAiGate(db).assertBookAiAllowed(bookId, input.requestId);

    const ctx = loadItemEvidenceAndTerms(bookId, session, item);
    const prompt = buildQuizGradePrompt(
      appRoot,
      {
        qaLanguage: book.qaLanguage,
        allowedChapters: ctx.chapters.map((ch) => ({
          chapterId: ch.id,
          title: ch.title,
          startPhysicalPage: ch.startPhysicalPage,
          endPhysicalPage: ch.endPhysicalPage,
        })),
        canonicalTerms: ctx.canonicalTerms,
        item: {
          lens: item.lens,
          title: ctx.storedStem.title,
          prompt: ctx.storedStem.prompt,
          requiresStanceChoice: ctx.storedStem.requiresStanceChoice,
          hiddenTruthStance: ctx.storedStem.hiddenTruthStance,
          trapExplanation: ctx.storedStem.trapExplanation,
          referencePoints: ctx.storedStem.referencePoints,
          targetObjectIds: ctx.targetObjectIds,
          evidencePack: ctx.evidencePack,
        },
        submission: {
          userStance: input.userStance ?? null,
          answerText: input.answerText.trim(),
        },
      },
      promptsDir,
    );

    const filter = createQuizFenceStreamFilter();
    let streamedThought = '';
    let sawTextDelta = false;
    const emit = (event: QuizGradeStreamEvent) => {
      if (options?.signal?.aborted) return;
      options?.onEvent?.(event);
    };

    const response = await gateway.invoke(
      {
        bookId,
        taskType: 'learn',
        requestId: input.requestId,
        model: input.model,
        providerId: input.providerId,
        reasoningLevel: input.reasoningLevel,
        messages: [{ role: 'user', content: prompt }],
      },
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onEvent
          ? {
              onEvent: (event: GatewayStreamEvent) => {
                if (event.type === 'thought_delta') {
                  streamedThought += event.text;
                  emit({ type: 'thought_delta', text: event.text });
                } else if (event.type === 'text_delta') {
                  sawTextDelta = true;
                  const visible = filter.push(event.text);
                  if (visible) emit({ type: 'text_delta', text: visible });
                }
              },
            }
          : {}),
      },
    );

    options?.signal?.throwIfAborted();
    if (options?.onEvent) {
      if (!sawTextDelta && response.text) {
        const visible = filter.push(response.text);
        if (visible) emit({ type: 'text_delta', text: visible });
      }
      const trailing = filter.flush();
      if (trailing) emit({ type: 'text_delta', text: trailing });
      if (!streamedThought && response.thought) {
        emit({ type: 'thought_delta', text: response.thought });
      }
    }

    const parsed = parseQuizGradeOutput(response.text);
    if (!parsed.ok) {
      throw new ModelServiceError({
        statusCode: 422,
        code: 'QUALITY_GATE_FAILED',
        category: 'task_failed',
        retryable: true,
        requestId: input.requestId,
        message: `Quiz grade verdict invalid: ${parsed.error}`,
      });
    }

    const targetSet = new Set(ctx.targetObjectIds);
    const matchedObjectIds = parsed.verdict.matchedObjectIds.filter((id) =>
      targetSet.has(id),
    );
    const weakObjectIds = parsed.verdict.weakObjectIds.filter((id) =>
      targetSet.has(id),
    );
    const verifiedAnchors = verifyAnchorsInFence(
      parsed.verdict.evidenceAnchors,
      ctx.allowedPages,
    );
    const jumpCards = buildJumpCardsFromAnchors(
      bookId,
      book.title,
      ctx.chapters,
      verifiedAnchors,
    );

    const thought = response.thought || streamedThought || null;
    const feedbackMd = parsed.feedbackMd;
    const answeredAt = clock.toIsoString();
    const updatedStem: StoredStem = {
      ...ctx.storedStem,
      matchedObjectIds,
      weakObjectIds,
      followupPrompt: parsed.verdict.followupPrompt,
    };

    // Sandbox invariant: ZERO writes to review_items or review_logs!
    const outcome = withImmediateTransaction(db, () => {
      const current = loadItemRow(bookId, sessionId, itemId);
      if (current.answered_at !== null) {
        if (current.request_id === input.requestId) {
          const curSession = loadSessionRow(bookId, sessionId);
          return {
            item: toItemView(current),
            sessionStatus: curSession.status,
          };
        }
        sessionError(409, 'Quiz item has already been graded.');
      }

      db.prepare(
        `UPDATE quiz_items
         SET user_stance = ?,
             answer_text = ?,
             feedback_md = ?,
             thought = ?,
             grounded_verdict = ?,
             reasoning_verdict = ?,
             jump_cards_json = ?,
             stem_json = ?,
             request_id = ?,
             answered_at = ?
         WHERE id = ? AND quiz_session_id = ? AND book_id = ?`,
      ).run(
        input.userStance ?? null,
        input.answerText.trim(),
        feedbackMd,
        thought,
        parsed.verdict.groundedVerdict,
        parsed.verdict.reasoningVerdict,
        JSON.stringify(jumpCards),
        JSON.stringify(updatedStem),
        input.requestId,
        answeredAt,
        itemId,
        sessionId,
        bookId,
      );

      const unanswered = db
        .prepare(
          `SELECT COUNT(*) AS n FROM quiz_items
           WHERE quiz_session_id = ? AND book_id = ? AND answered_at IS NULL`,
        )
        .get(sessionId, bookId) as { n: number };
      const nextStatus: QuizSessionStatus =
        Number(unanswered.n) === 0 ? 'completed' : 'active';
      db.prepare(
        `UPDATE quiz_sessions SET status = ?, updated_at = ?
         WHERE id = ? AND book_id = ?`,
      ).run(nextStatus, answeredAt, sessionId, bookId);

      const saved = loadItemRow(bookId, sessionId, itemId);
      return {
        item: toItemView(saved),
        sessionStatus: nextStatus,
      };
    });

    return outcome;
  }

  async function followupItem(
    bookId: string,
    sessionId: string,
    itemId: string,
    input: FollowupQuizItemRequest,
    options?: QuizFollowupStreamOptions,
  ): Promise<{ item: QuizItemView; message: QuizFollowupMessage }> {
    const book = assertCognitiveBook(db, bookId);
    if (typeof input.message !== 'string' || !input.message.trim()) {
      sessionError(400, 'message is required.');
    }

    const session = loadSessionRow(bookId, sessionId);
    const item = loadItemRow(bookId, sessionId, itemId);
    if (item.answered_at === null) {
      sessionError(409, 'Quiz item must be graded before follow-up.');
    }

    const requestId =
      input.requestId ?? `quiz_fu_${randomBytes(6).toString('hex')}`;
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);

    const ctx = loadItemEvidenceAndTerms(bookId, session, item);
    const history = parseJson<QuizFollowupMessage[]>(
      item.followup_messages_json,
      [],
    );

    const prompt = buildQuizFollowupPrompt(
      appRoot,
      {
        qaLanguage: book.qaLanguage,
        allowedChapters: ctx.chapters.map((ch) => ({
          chapterId: ch.id,
          title: ch.title,
          startPhysicalPage: ch.startPhysicalPage,
          endPhysicalPage: ch.endPhysicalPage,
        })),
        canonicalTerms: ctx.canonicalTerms,
        item: {
          lens: item.lens,
          title: ctx.storedStem.title,
          prompt: ctx.storedStem.prompt,
          referencePoints: ctx.storedStem.referencePoints,
          evidencePack: ctx.evidencePack,
        },
        finalizedVerdict: {
          groundedVerdict: item.grounded_verdict,
          reasoningVerdict: item.reasoning_verdict,
          matchedObjectIds: ctx.storedStem.matchedObjectIds ?? [],
          weakObjectIds: ctx.storedStem.weakObjectIds ?? [],
        },
        conversationHistory: history.map((m) => ({
          role: m.role,
          content: m.content,
        })),
        userMessage: input.message.trim(),
      },
      promptsDir,
    );

    const filter = createQuizFenceStreamFilter();
    let sawTextDelta = false;
    let sawThoughtDelta = false;
    const emit = (event: QuizFollowupStreamEvent) => {
      if (options?.signal?.aborted) return;
      options?.onEvent?.(event);
    };

    const response = await gateway.invoke(
      {
        bookId,
        taskType: 'learn',
        requestId,
        model: input.model,
        providerId: input.providerId,
        reasoningLevel: input.reasoningLevel,
        messages: [{ role: 'user', content: prompt }],
      },
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onEvent
          ? {
              onEvent: (event: GatewayStreamEvent) => {
                if (event.type === 'thought_delta') {
                  sawThoughtDelta = true;
                  emit({ type: 'thought_delta', text: event.text });
                } else if (event.type === 'text_delta') {
                  sawTextDelta = true;
                  const visible = filter.push(event.text);
                  if (visible) emit({ type: 'text_delta', text: visible });
                }
              },
            }
          : {}),
      },
    );

    options?.signal?.throwIfAborted();
    if (options?.onEvent) {
      if (!sawThoughtDelta && response.thought) {
        emit({ type: 'thought_delta', text: response.thought });
      }
      if (!sawTextDelta && response.text) {
        const visible = filter.push(response.text);
        if (visible) emit({ type: 'text_delta', text: visible });
      }
      const trailing = filter.flush();
      if (trailing) emit({ type: 'text_delta', text: trailing });
    }

    const assistantText = stripAnyVerdictFence(response.text);
    const nowIso = clock.toIsoString();
    const userMessage: QuizFollowupMessage = {
      role: 'reader',
      content: input.message.trim(),
      createdAt: nowIso,
    };
    const assistantMessage: QuizFollowupMessage = {
      role: 'assistant',
      content: assistantText,
      createdAt: nowIso,
    };

    // Never mutates grounded_verdict, reasoning_verdict, stem_json, or review_items!
    const updatedItem = withImmediateTransaction(db, () => {
      const current = loadItemRow(bookId, sessionId, itemId);
      const currentHistory = parseJson<QuizFollowupMessage[]>(
        current.followup_messages_json,
        [],
      );
      const nextHistory = [...currentHistory, userMessage, assistantMessage];
      db.prepare(
        `UPDATE quiz_items SET followup_messages_json = ?
         WHERE id = ? AND quiz_session_id = ? AND book_id = ?`,
      ).run(JSON.stringify(nextHistory), itemId, sessionId, bookId);
      return toItemView(loadItemRow(bookId, sessionId, itemId));
    });

    return { item: updatedItem, message: assistantMessage };
  }

  function syncItemFsrs(
    bookId: string,
    sessionId: string,
    itemId: string,
    input: SyncQuizItemFsrsRequest,
  ): SyncQuizItemFsrsResponse {
    assertCognitiveBook(db, bookId);
    loadSessionRow(bookId, sessionId);

    return withImmediateTransaction(db, () => {
      const item = loadItemRow(bookId, sessionId, itemId);
      if (item.answered_at === null) {
        sessionError(409, 'Quiz item must be graded before syncing to FSRS.');
      }
      if (item.fsrs_synced_at !== null) {
        return {
          itemId,
          alreadySynced: true,
          fsrsSyncedAt: item.fsrs_synced_at,
          syncedObjectIds: [],
          results: [],
        };
      }

      const targetObjectIds = parseJson<string[]>(
        item.target_object_ids_json,
        [],
      );
      const targetSet = new Set(targetObjectIds);
      const storedStem = parseJson<StoredStem>(item.stem_json, {
        title: '',
        prompt: '',
        requiresStanceChoice: false,
        hiddenTruthStance: null,
        trapExplanation: null,
        referencePoints: [],
      });
      const defaultIds =
        storedStem.weakObjectIds && storedStem.weakObjectIds.length > 0
          ? storedStem.weakObjectIds.filter((id) => targetSet.has(id))
          : targetObjectIds;

      const selectedIds = input.objectIds
        ? [...new Set(input.objectIds)]
        : [...new Set(defaultIds)];
      if (selectedIds.length === 0) {
        sessionError(
          400,
          'No target knowledge objects selected for FSRS sync.',
        );
      }
      for (const oid of selectedIds) {
        if (!targetSet.has(oid)) {
          sessionError(422, `Object ${oid} is not a target of this quiz item.`);
        }
      }

      const defaultRating =
        input.rating ?? mapGroundedToSyncRating(item.grounded_verdict);
      if (!SYNC_RATING_SET.has(defaultRating)) {
        sessionError(400, 'Invalid rating.');
      }

      const { nowIso, localDay, tzOffset, targetRetention } = timing({
        localDay: input.localDay,
        tzOffset: input.tzOffset,
      });

      const points = selectedIds.map((objectId) => {
        const rating = input.ratingsByObjectId?.[objectId] ?? defaultRating;
        if (!SYNC_RATING_SET.has(rating)) {
          sessionError(400, `Invalid rating for object ${objectId}.`);
        }
        return {
          objectId,
          verdict: mapGroundedToPointVerdict(item.grounded_verdict),
          suggestedRating: rating,
          adjustmentAction: 'accept' as const,
        };
      });

      const eventId = `le_quiz_${randomUUID()}`;
      db.prepare(
        `INSERT INTO learning_events (
           id, book_id, object_ids_json, event_type, trigger_reason,
           question_snapshot_json, answer_text, state_write, confirmed_at,
           started_at, submitted_at, local_day, tz_offset, created_at
         ) VALUES (?, ?, ?, 'review', 'manual', '{}', ?, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        bookId,
        JSON.stringify(selectedIds),
        item.answer_text ?? '',
        nowIso,
        item.created_at,
        item.answered_at,
        localDay,
        tzOffset,
        nowIso,
      );

      const scheduled = scheduler.writeInTx({
        bookId,
        eventId,
        localDay,
        nowIso,
        targetRetention,
        points,
      });

      db.prepare(
        `UPDATE quiz_items SET fsrs_synced_at = ?
         WHERE id = ? AND quiz_session_id = ? AND book_id = ?`,
      ).run(nowIso, itemId, sessionId, bookId);

      const results: SyncQuizItemFsrsResultItem[] = scheduled.results
        .filter(
          (
            r,
          ): r is typeof r & {
            finalRating: QuizSyncRating;
          } => r.finalRating !== null,
        )
        .map((r) => ({
          objectId: r.objectId,
          finalRating: r.finalRating,
          dueAt: r.dueAt,
        }));

      return {
        itemId,
        alreadySynced: false,
        fsrsSyncedAt: nowIso,
        syncedObjectIds: selectedIds,
        results,
      };
    });
  }

  function saveItemNote(
    bookId: string,
    sessionId: string,
    itemId: string,
  ): SaveQuizItemNoteResponse {
    assertCognitiveBook(db, bookId);
    const session = loadSessionRow(bookId, sessionId);
    if (!noteService) {
      sessionError(409, 'Note service is unavailable.');
    }

    const existingNoteId = withImmediateTransaction(db, () => {
      const item = loadItemRow(bookId, sessionId, itemId);
      if (item.answered_at === null) {
        sessionError(409, 'Quiz item must be graded before saving as note.');
      }

      if (item.saved_note_id) {
        const exists = db
          .prepare(
            `SELECT id FROM notes WHERE id = ? AND book_id = ? AND deleted_at IS NULL`,
          )
          .get(item.saved_note_id, bookId) as { id: string } | undefined;
        if (exists) {
          return item.saved_note_id;
        }
      }
      return null;
    });

    if (existingNoteId) {
      const note: NoteRecord = noteService.getNote(existingNoteId);
      return {
        itemId,
        alreadySaved: true,
        note,
      };
    }

    return withImmediateTransaction(db, () => {
      const item = loadItemRow(bookId, sessionId, itemId);
      if (item.answered_at === null) {
        sessionError(409, 'Quiz item must be graded before saving as note.');
      }

      const stem = parseJson<StoredStem>(item.stem_json, {
        title: '',
        prompt: '',
        requiresStanceChoice: false,
        hiddenTruthStance: null,
        trapExplanation: null,
        referencePoints: [],
      });
      const anchors = parseJson<QuoteAnchor[]>(item.evidence_anchors_json, []);
      const allowedChapterIds = parseJson<string[]>(
        session.allowed_chapter_ids_json,
        [],
      );
      const chapters = loadAllowedChapterInfo(db, bookId, allowedChapterIds);
      const firstAnchor = anchors[0];
      const matchedChapter = firstAnchor
        ? chapters.find(
            (ch) =>
              firstAnchor.physicalPage >= ch.startPhysicalPage &&
              firstAnchor.physicalPage <= ch.endPhysicalPage,
          )
        : undefined;
      const noteAnchor: NoteAnchor = matchedChapter
        ? { kind: 'chapter', chapterId: matchedChapter.id }
        : { kind: 'book' };

      const parts = [
        `【深度测验 · ${item.lens}】${stem.title}`,
        '',
        `题目：${stem.prompt}`,
        item.user_stance ? `我的立场判断：${item.user_stance}` : null,
        `我的作答：${item.answer_text ?? ''}`,
        item.feedback_md ? `核心点评：\n${item.feedback_md}` : null,
      ].filter((line): line is string => line !== null);

      const note = noteService.saveInsightInTx(
        bookId,
        parts.join('\n'),
        noteAnchor,
      );

      db.prepare(
        `UPDATE quiz_items SET saved_note_id = ?
         WHERE id = ? AND quiz_session_id = ? AND book_id = ?`,
      ).run(note.id, itemId, sessionId, bookId);

      return {
        itemId,
        alreadySaved: false,
        note,
      };
    });
  }

  return {
    listSessions,
    getSession,
    createSession,
    gradeItem,
    followupItem,
    syncItemFsrs,
    saveItemNote,
  };
}
