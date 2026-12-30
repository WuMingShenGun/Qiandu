import {
  buildBookReadHashUrl,
  type CompanionCursorPhase,
  type CompanionMessageStructuredPayload,
  type CompanionModelMeta,
  type CompanionSelectionQuote,
  type CompanionStreamEvent,
  type CompanionTurnAction,
  type JumpCard,
  type QuoteAnchor,
  type ReasoningLevel,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  createHybridRetrievalService,
  type BookHit,
  type HybridRetrievalService,
  type NoteHit,
} from '../retrieval/hybrid-retrieval.ts';
import {
  createPendingConfirmDraftLoader,
  looksLikeHintRequest,
} from './companion-assessment.ts';
import { buildCompanionInterjectionPrompt } from './companion-prompts.ts';
import {
  buildThreadResponse,
  computeCursor,
  createPlanLoader,
  effectiveTrackMode,
  insertMessageRow,
  listMessageRows,
  maxMessageSeq,
  stateFromThread,
  toMessage,
  type BookRow,
  type CursorState,
  type DraftMessage,
  type LoadedChapter,
  type ThreadRow,
  type TurnResult,
} from './companion-store.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

interface InterjectionTurnInput {
  readonly requestId: string;
  readonly action: CompanionTurnAction;
  readonly text: string;
  readonly selectionQuote: CompanionSelectionQuote | null;
  readonly noteId: string | null;
  readonly modelId: string | undefined;
  readonly reasoningLevel: ReasoningLevel | undefined;
}

interface NoteSnapshotRow {
  readonly id: string;
  readonly body: string;
  readonly quote: string | null;
  readonly physical_page: number | null;
  readonly printed_page: string | null;
  readonly anchor_kind: string;
  readonly anchor_status: string;
  readonly chapter_id: string | null;
  readonly updated_at: string;
}

interface ExplicitNoteRow extends NoteSnapshotRow {
  readonly category: string | null;
}

type InterjectionEvidence =
  | { readonly kind: 'book'; readonly hit: BookHit }
  | {
      readonly kind: 'note';
      readonly hit: NoteHit;
      readonly version: string;
    };

// Path A: unambiguous interjection openers at the start of a short question.
// The cue already marks the message as an off-script question, so broad
// declarative words such as 「因为」「我自己的话」「如果…就」 must not veto
// genuine lead-cued questions.
const INTERJECTION_LEAD =
  /^(?:顺便问一下|顺便请教|插一句|插个嘴|打断一下|先插话问一下|请问一下|我想问一下|请问)[，,：:\s]?/;
const INTERJECTION_QUESTION_CUE = /[?？]|吗|呢|什么|怎么|为何|为什么|啥/;
// Path B: un-cued free-text questions need an explicit interrogative pattern
// so tentative answers and self-explanations stay on the mainline. Single
// characters such as 哪/几 are intentionally expanded into question-word forms
// so declaratives like 「哪怕」「几乎」 never trigger an interjection.
const STRONG_QUESTION_TERMS = [
  '是什么意思',
  '什么意思',
  '怎么理解',
  '怎么解释',
  '怎么回事',
  '为什么',
  '为何',
  '是什么',
  '什么是',
  '有什么区别',
  '区别是什么',
  '哪里',
  '哪一页',
  '哪页',
  '哪段',
  '啥意思',
  '啥是',
] as const;
const DEFINITION_TERMS = ['含义', '定义', '出处', '来源'] as const;
const GENERAL_INTERROGATIVE_TERMS = [
  '怎么',
  '如何',
  '是否',
  '是不是',
  '能否',
  '能不能',
  '可不可以',
  '什么',
  '谁',
  '多少',
  '哪里',
  '哪儿',
  '哪个',
  '哪些',
  '哪一',
  '哪页',
  '哪段',
  '哪句',
  '哪本',
  '哪章',
  '几个',
  '几次',
  '几种',
  '几页',
  '几条',
  '几点',
  '咋',
] as const;
const escapeRegExp = (term: string) =>
  term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const patternFromTerms = (terms: readonly string[]) =>
  new RegExp(terms.map(escapeRegExp).join('|'));
const STRONG_INTERROGATIVE_PATTERN = patternFromTerms([
  ...STRONG_QUESTION_TERMS,
  ...DEFINITION_TERMS,
]);
const GENERAL_INTERROGATIVE_PATTERN = patternFromTerms(
  GENERAL_INTERROGATIVE_TERMS,
);
// In graded/closing phases, definition/source words only mark a question when
// the sentence carries a question mark or an explicit interrogative structure.
const DEFINITION_TERM_PATTERN = patternFromTerms(DEFINITION_TERMS);
const DEFINITION_QUESTION_PATTERN = patternFromTerms([
  ...STRONG_QUESTION_TERMS,
  ...GENERAL_INTERROGATIVE_TERMS,
  '吗',
  '呢',
]);
const QUESTION_PARTICLE_END = /(?:吗|呢)[?？]?$/;
const SELF_EXPLANATION_OR_GUESS =
  /用我自己的话|换句话说|也就是说|我的理解|我认为|我觉得|我猜|答案是|就是先|就是把|就是删除|就是指/;
const CONDITIONAL_IF_THEN =
  /如果[^。！？?!\n]{1,80}(?:就|那么|则|我会|我先|便)/;
const ANSWER_OR_CLOSING_PHASES: ReadonlySet<CompanionCursorPhase> = new Set([
  'cluster_challenge',
  'cluster_confirm',
  'chapter_closing',
]);

export function looksLikeInterjection(
  text: string,
  phase?: CompanionCursorPhase,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const length = Array.from(trimmed).length;
  if (length > 120) return false;
  if (looksLikeHintRequest(trimmed)) return false;
  // A single sentence only; trailing sentence punctuation is allowed, but
  // anything with an internal terminator is a multi-sentence answer rather
  // than an interjection.
  const body = trimmed.replace(/[?？。！!；;\n]+$/, '');
  if (/[?？。！!；;\n]/.test(body)) return false;
  const endsWithQuestionMark = /[?？][！!]*$/.test(trimmed);
  const strongQuestion = STRONG_INTERROGATIVE_PATTERN.test(trimmed);
  const generalQuestion = GENERAL_INTERROGATIVE_PATTERN.test(trimmed);
  const gradedOrClosing =
    phase !== undefined && ANSWER_OR_CLOSING_PHASES.has(phase);

  if (INTERJECTION_LEAD.test(trimmed)) {
    if (!INTERJECTION_QUESTION_CUE.test(trimmed)) return false;
    if (gradedOrClosing && (length > 60 || !endsWithQuestionMark)) return false;
    return true;
  }

  // A bare trailing question mark is not enough on its own: tentative guesses
  // and question-shaped answers must carry a real interrogative marker.
  if (
    !strongQuestion &&
    !generalQuestion &&
    !QUESTION_PARTICLE_END.test(trimmed)
  )
    return false;
  if (SELF_EXPLANATION_OR_GUESS.test(trimmed)) return false;
  if (CONDITIONAL_IF_THEN.test(trimmed) && !endsWithQuestionMark) return false;
  if (gradedOrClosing) {
    if (length > 60) return false;
    if (
      DEFINITION_TERM_PATTERN.test(trimmed) &&
      !endsWithQuestionMark &&
      !DEFINITION_QUESTION_PATTERN.test(trimmed)
    )
      return false;
    return endsWithQuestionMark || strongQuestion;
  }
  if (length > 80) return false;
  // Bare declarative guesses ending in 呢/吗 are not questions unless they
  // also carry a question mark or an explicit interrogative marker.
  return endsWithQuestionMark || strongQuestion || generalQuestion;
}

function clip(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

function loadNoteSnapshot(
  runtime: PrepRuntime,
  bookId: string,
  noteId: string,
): ExplicitNoteRow | null {
  const row = runtime.db
    .prepare(
      `SELECT n.id, n.category, n.body, n.quote, n.physical_page, n.printed_page,
         n.anchor_kind, n.anchor_status, n.chapter_id, n.updated_at
       FROM notes n JOIN books b ON b.id=n.book_id
       WHERE n.id=? AND n.book_id=? AND n.deleted_at IS NULL
         AND b.deleted_at IS NULL`,
    )
    .get(noteId, bookId) as ExplicitNoteRow | undefined;
  return row ?? null;
}

function noteVersion(row: NoteSnapshotRow): string {
  return JSON.stringify({
    id: row.id,
    body: row.body,
    quote: row.quote,
    physical_page: row.physical_page,
    printed_page: row.printed_page,
    anchor_kind: row.anchor_kind,
    anchor_status: row.anchor_status,
    chapter_id: row.chapter_id,
    updated_at: row.updated_at,
  });
}

function buildMainlineSummary(
  state: CursorState,
  loaded: LoadedChapter | null,
  rows: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
  }[],
): string {
  const cluster = state.clusterId
    ? loaded?.plan.clusters.find((entry) => entry.clusterId === state.clusterId)
    : null;
  const claim = cluster?.claim ? `当前论点「${clip(cluster.claim, 120)}」` : '';
  const lastAssistant = [...rows]
    .reverse()
    .find(
      (row) =>
        row.role === 'assistant' &&
        row.kind !== 'interjection_a' &&
        row.kind !== 'interjection_q' &&
        row.content.trim(),
    );
  const tail = lastAssistant
    ? `上一条主线提示：${clip(lastAssistant.content.trim(), 220)}`
    : '';
  const phaseText = (() => {
    switch (state.phase) {
      case 'jump_in_intro':
        return `正在做空降定位开场${claim ? `（${claim}）` : ''}`;
      case 'beat_predict':
        return `正在做读前直觉预测${claim ? `（${claim}）` : ''}`;
      case 'beat_reading':
        return `正在阅读当前这一小段${claim ? `（${claim}）` : ''}`;
      case 'beat_debrief':
        return `正在做预测对撞揭底${claim ? `（${claim}）` : ''}`;
      case 'cluster_challenge':
        return `正在做论点收尾过招${claim ? `（${claim}）` : ''}`;
      case 'cluster_confirm':
        return `当前论点判定已准备好，等待确认${claim ? `（${claim}）` : ''}`;
      case 'chapter_closing':
        return '正在做本章收尾沉淀';
      case 'chapter_done':
        return '本章已收束完成';
      default:
        return '正在做章节开场';
    }
  })();
  return [phaseText, tail].filter(Boolean).join('。').slice(0, 600);
}

function verifyBookCard(
  runtime: PrepRuntime,
  bookId: string,
  marker: string,
  hit: BookHit,
): JumpCard | null {
  const row = runtime.db
    .prepare(
      `SELECT c.id, c.book_id AS bookId, c.chapter_id AS chapterId,
         ch.title AS chapterTitle, c.physical_page AS physicalPage,
         c.printed_page AS printedPage, c.layer_type AS layerType,
         c.start_offset AS startOffset, c.end_offset AS endOffset,
         c.text AS excerpt, b.title AS bookTitle,
         b.allow_outbound_content AS allowOutbound,
         b.import_status AS importStatus, b.deleted_at AS deletedAt
       FROM book_chunks c
       JOIN books b ON b.id=c.book_id
       LEFT JOIN book_chapters ch
         ON ch.id=c.chapter_id AND ch.book_id=c.book_id
       WHERE c.id=? AND c.book_id=?`,
    )
    .get(hit.id, hit.bookId) as
    | {
        readonly id: string;
        readonly bookId: string;
        readonly chapterId: string | null;
        readonly chapterTitle: string | null;
        readonly physicalPage: number;
        readonly printedPage: string | null;
        readonly layerType: string;
        readonly startOffset: number;
        readonly endOffset: number;
        readonly excerpt: string;
        readonly bookTitle: string;
        readonly allowOutbound: number;
        readonly importStatus: string;
        readonly deletedAt: string | null;
      }
    | undefined;
  if (!row) return null;
  if (
    row.deletedAt !== null ||
    row.allowOutbound !== 1 ||
    row.importStatus !== 'readable'
  )
    return null;
  if (hit.bookId !== bookId || row.bookId !== bookId) return null;
  if (
    row.excerpt !== hit.text ||
    row.physicalPage !== hit.physicalPage ||
    row.startOffset !== hit.startOffset ||
    row.endOffset !== hit.endOffset ||
    row.layerType !== hit.layerType
  )
    return null;
  const layerType = row.layerType === 'ocr' ? 'ocr' : 'native';
  return {
    id: hit.id,
    marker,
    kind: 'book_chunk',
    bookId: hit.bookId,
    bookTitle: row.bookTitle,
    chapterId: row.chapterId,
    chapterTitle: row.chapterTitle,
    physicalPage: row.physicalPage,
    printedPage: row.printedPage,
    noteId: null,
    excerpt: row.excerpt.slice(0, 160),
    targetHashUrl: buildBookReadHashUrl(
      hit.bookId,
      row.physicalPage,
      undefined,
      {
        startOffset: row.startOffset,
        endOffset: row.endOffset,
        layerType,
      },
    ),
  };
}

function verifyNoteCard(
  runtime: PrepRuntime,
  bookId: string,
  marker: string,
  hit: NoteHit,
  version: string,
): JumpCard | null {
  const row = runtime.db
    .prepare(
      `SELECT n.id, n.body, n.quote, n.physical_page AS physicalPage,
         n.printed_page AS printedPage, n.anchor_kind AS anchorKind,
         n.anchor_status AS anchorStatus, n.chapter_id AS chapterId,
         n.updated_at AS updatedAt, ch.title AS chapterTitle,
         ch.start_physical_page AS chapterStartPage,
         b.title AS bookTitle, b.allow_outbound_content AS allowOutbound,
         b.deleted_at AS deletedAt
       FROM notes n
       JOIN books b ON b.id=n.book_id
       LEFT JOIN book_chapters ch ON ch.id=n.chapter_id AND ch.book_id=n.book_id
       WHERE n.id=? AND n.book_id=? AND n.deleted_at IS NULL`,
    )
    .get(hit.id, hit.bookId) as
    | {
        readonly id: string;
        readonly body: string;
        readonly quote: string | null;
        readonly physicalPage: number | null;
        readonly printedPage: string | null;
        readonly anchorKind: string;
        readonly anchorStatus: string;
        readonly chapterId: string | null;
        readonly updatedAt: string;
        readonly chapterTitle: string | null;
        readonly chapterStartPage: number | null;
        readonly bookTitle: string;
        readonly allowOutbound: number;
        readonly deletedAt: string | null;
      }
    | undefined;
  if (!row) return null;
  if (row.deletedAt !== null || row.allowOutbound !== 1) return null;
  if (row.body !== hit.body || row.quote !== hit.quote) return null;
  const currentVersion = noteVersion({
    id: row.id,
    body: row.body,
    quote: row.quote,
    physical_page: row.physicalPage,
    printed_page: row.printedPage,
    anchor_kind: row.anchorKind,
    anchor_status: row.anchorStatus,
    chapter_id: row.chapterId,
    updated_at: row.updatedAt,
  });
  if (currentVersion !== version) return null;
  if (row.anchorKind === 'quote' && row.anchorStatus !== 'anchored')
    return null;
  // Chapter-anchored notes have no page of their own; fall back to the
  // DB-verified chapter start page, matching free-chat's lookupCard.
  const physicalPage = row.physicalPage ?? row.chapterStartPage;
  if (physicalPage === null || physicalPage === undefined) return null;
  if (hit.bookId !== bookId) return null;
  return {
    id: hit.id,
    marker,
    kind: 'note',
    bookId: hit.bookId,
    bookTitle: row.bookTitle,
    chapterId: row.chapterId,
    chapterTitle: row.chapterTitle,
    physicalPage,
    printedPage: row.printedPage,
    noteId: hit.id,
    excerpt: (row.body || row.quote || '').slice(0, 160),
    targetHashUrl: buildBookReadHashUrl(hit.bookId, physicalPage, hit.id),
  };
}

function resolveJumpCards(
  runtime: PrepRuntime,
  bookId: string,
  text: string,
  evidence: ReadonlyMap<string, InterjectionEvidence>,
): JumpCard[] {
  const cards: JumpCard[] = [];
  const seen = new Set<string>();
  for (const marker of new Set(text.match(/\[[BN][1-9]\d*\]/g) ?? [])) {
    const entry = evidence.get(marker);
    if (!entry) continue;
    const card =
      entry.kind === 'book'
        ? verifyBookCard(runtime, bookId, marker, entry.hit)
        : verifyNoteCard(runtime, bookId, marker, entry.hit, entry.version);
    if (!card || seen.has(card.id)) continue;
    seen.add(card.id);
    cards.push(card);
  }
  return cards;
}

function anchorFromSnapshot(
  value: CompanionSelectionQuote['anchor'] | null | undefined,
): QuoteAnchor | null {
  if (!value || value.kind !== 'quote') return null;
  return value;
}

export async function executeInterjectionTurn(
  runtime: PrepRuntime,
  book: BookRow,
  thread: ThreadRow,
  input: InterjectionTurnInput,
  fingerprint: string | null,
  signal: AbortSignal,
  emit: (event: CompanionStreamEvent) => void,
  deps: { readonly retrieval?: HybridRetrievalService } = {},
): Promise<TurnResult> {
  const { db, clock } = runtime;
  const bookId = book.id;
  const threadId = thread.id;
  const state = stateFromThread(thread);
  const loadPlan = createPlanLoader(db, bookId);
  const loaded = loadPlan(thread.cursor_chapter_id);
  const existingRows = listMessageRows(db, threadId);
  const throwIfAborted = () => {
    if (!signal.aborted) return;
    throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  };
  throwIfAborted();

  const selectionQuote = input.selectionQuote;
  const anchor = anchorFromSnapshot(selectionQuote?.anchor);
  const normalizedSelection = selectionQuote
    ? {
        content: selectionQuote.content.trim(),
        physicalPage: selectionQuote.physicalPage,
        ...(anchor ? { anchor } : {}),
      }
    : null;
  const explicitNote = input.noteId
    ? loadNoteSnapshot(runtime, bookId, input.noteId)
    : null;
  if (input.noteId && !explicitNote) sessionError(404, '批注不存在。');

  let userContent = input.text.trim();
  if (!userContent) {
    if (normalizedSelection)
      userContent = `关于这段原文：「${clip(normalizedSelection.content, 300)}」`;
    else if (explicitNote)
      userContent = `我想聊聊这条批注：${clip(
        explicitNote.body || explicitNote.quote || '',
        600,
      )}`;
    else sessionError(400, '插话内容不能为空。');
  }

  const retrieval = deps.retrieval ?? createHybridRetrievalService(db, clock);
  const query = clip(
    [
      userContent,
      normalizedSelection?.content ?? '',
      explicitNote?.body ?? '',
      explicitNote?.quote ?? '',
    ]
      .filter(Boolean)
      .join(' '),
    400,
  );
  const isCurrent = () => !signal.aborted;
  const [bookHits, noteHits] = await Promise.all([
    retrieval.searchBooks(query, {
      bookId,
      limit: 6,
      signal,
      isCurrent,
    }),
    retrieval.searchNotes(query, {
      bookId,
      limit: 4,
      signal,
      isCurrent,
    }),
  ]);
  throwIfAborted();

  const evidence = new Map<string, InterjectionEvidence>();
  const evidenceLines: string[] = [];
  const bookRow = db
    .prepare('SELECT title FROM books WHERE id=? AND deleted_at IS NULL')
    .get(bookId) as { title: string } | undefined;
  const chapterTitleOf = (chapterId: string | null) =>
    chapterId
      ? ((
          db
            .prepare('SELECT title FROM book_chapters WHERE id=? AND book_id=?')
            .get(chapterId, bookId) as { title: string } | undefined
        )?.title ?? null)
      : null;
  let bookIndex = 0;
  for (const hit of bookHits) {
    if (!hit || hit.bookId !== bookId) continue;
    const marker = `[B${++bookIndex}]`;
    evidence.set(marker, { kind: 'book', hit });
    evidenceLines.push(
      `${marker} ${JSON.stringify({
        bookTitle: bookRow?.title ?? book.title,
        chapterTitle: chapterTitleOf(hit.chapterId),
        physicalPage: hit.physicalPage,
        printedPage: hit.printedPage,
        text: hit.text.slice(0, 1200),
      })}`,
    );
  }
  const noteIds = new Set<string>();
  let noteIndex = 0;
  const pushNoteEvidence = (hit: NoteHit, snapshot: ExplicitNoteRow) => {
    if (noteIds.has(snapshot.id)) return;
    if (!snapshot.body.trim() && !snapshot.quote) return;
    noteIds.add(snapshot.id);
    const marker = `[N${++noteIndex}]`;
    evidence.set(marker, {
      kind: 'note',
      hit: { ...hit, body: snapshot.body, quote: snapshot.quote },
      version: noteVersion(snapshot),
    });
    evidenceLines.push(
      `${marker} ${JSON.stringify({
        category: snapshot.category,
        body: snapshot.body.slice(0, 800),
        quote: snapshot.quote ? snapshot.quote.slice(0, 400) : null,
        physicalPage: snapshot.physical_page,
      })}`,
    );
  };
  if (explicitNote) {
    pushNoteEvidence(
      {
        rank: 0,
        id: explicitNote.id,
        bookId,
        chapterId: explicitNote.chapter_id,
        physicalPage: explicitNote.physical_page,
        printedPage: explicitNote.printed_page,
        body: explicitNote.body,
        quote: explicitNote.quote,
      },
      explicitNote,
    );
  }
  for (const hit of noteHits) {
    if (noteIds.has(hit.id)) continue;
    const snapshot = loadNoteSnapshot(runtime, bookId, hit.id);
    if (!snapshot) continue;
    if (snapshot.body !== hit.body || snapshot.quote !== hit.quote) continue;
    pushNoteEvidence(hit, snapshot);
  }

  const mainlineSummary = buildMainlineSummary(state, loaded, existingRows);
  const promptInput = {
    bookTitle: book.title,
    qaLanguage: book.qa_language,
    cognitiveArchetype: book.cognitive_archetype,
    cursorPhase: state.phase,
    trackMode: effectiveTrackMode(state),
    intensity: state.intensity,
    chapter: loaded
      ? { chapterId: loaded.chapter.id, title: loaded.chapter.title }
      : null,
    mainlineSummary,
    selectionQuote: normalizedSelection,
    readerNote: explicitNote
      ? {
          category: explicitNote.category,
          body: explicitNote.body,
          quote: explicitNote.quote,
          physicalPage: explicitNote.physical_page,
        }
      : null,
    readerMessage: input.text.trim() || userContent,
    evidenceText: evidenceLines.join('\n'),
    recentMessages: existingRows.slice(-6).map((row) => ({
      role: row.role,
      kind: row.kind,
      content: row.content.slice(0, 400),
    })),
  };

  const { gateway, appRoot, promptsDir } = runtime;
  gateway.assertRequestAvailable(input.requestId);
  gateway.validateModelSelection({
    requestId: input.requestId,
    taskType: 'chat',
    model: input.modelId,
    reasoningLevel: input.reasoningLevel,
  });
  const prompt = buildCompanionInterjectionPrompt(
    appRoot,
    promptInput,
    promptsDir,
  );
  createCognitiveAiGate(db).assertBookAiAllowed(bookId, input.requestId);
  let streamedText = '';
  let streamedThought = '';
  const response = await gateway.invoke(
    {
      bookId,
      taskType: 'chat',
      model: input.modelId,
      reasoningLevel: input.reasoningLevel,
      requestId: input.requestId,
      messages: [{ role: 'user', content: prompt }],
    },
    {
      conversationId: threadId,
      ephemeral: true,
      signal,
      onEvent(event) {
        if (signal.aborted) return;
        if (event.type === 'thought_delta') {
          streamedThought += event.text;
          emit({ type: 'thought_delta', text: event.text });
        } else if (event.type === 'text_delta') {
          streamedText += event.text;
          emit({ type: 'text_delta', text: event.text });
        }
      },
    },
  );
  throwIfAborted();
  const content = (response.text || streamedText).trim();
  if (!content)
    throw new ModelServiceError({
      statusCode: 422,
      code: 'QUALITY_GATE_FAILED',
      category: 'task_failed',
      message: '伴读模型返回了空回复，请重试。',
      retryable: true,
      requestId: input.requestId,
    });
  const thought = response.thought || streamedThought || null;
  const modelMeta: CompanionModelMeta = {
    modelUsed: response.execution.modelId,
    providerName: response.execution.providerName,
    reasoningLevel: response.execution.reasoningLevel ?? null,
  };
  const jumpCards = resolveJumpCards(runtime, bookId, content, evidence);

  const userPayload = {
    action: 'interjection' as const,
    ...(normalizedSelection ? { selectionQuote: normalizedSelection } : {}),
    ...(input.noteId ? { noteId: input.noteId } : {}),
    ...(fingerprint ? { requestFingerprint: fingerprint } : {}),
  } as CompanionMessageStructuredPayload & {
    readonly requestFingerprint?: string;
  };
  const assistantPayload: CompanionMessageStructuredPayload = { jumpCards };
  const persisted = withImmediateTransaction(db, () => {
    throwIfAborted();
    const freshThread = db
      .prepare('SELECT * FROM companion_threads WHERE id=? AND book_id=?')
      .get(threadId, bookId) as ThreadRow | undefined;
    if (!freshThread) sessionError(404, 'Companion thread not found.');
    const cursor = computeCursor(
      stateFromThread(freshThread),
      loadPlan(freshThread.cursor_chapter_id),
    );
    const now = clock.toIsoString();
    const drafts: DraftMessage[] = [
      {
        role: 'user',
        kind: 'interjection_q',
        content: userContent,
        thought: null,
        structuredPayload: userPayload,
        cursorSnapshot: cursor,
        requestId: input.requestId,
        modelMeta: null,
      },
      {
        role: 'assistant',
        kind: 'interjection_a',
        content,
        thought,
        structuredPayload: assistantPayload,
        cursorSnapshot: cursor,
        requestId: null,
        modelMeta,
      },
    ];
    let seq = maxMessageSeq(db, threadId);
    const records = drafts.map((draft) =>
      toMessage(insertMessageRow(db, threadId, ++seq, draft, now)),
    );
    return { records };
  });
  emit({ type: 'jump_cards', jumpCards });
  return buildThreadResponse(
    db,
    bookId,
    threadId,
    persisted.records,
    loadPlan,
    createPendingConfirmDraftLoader(runtime),
  );
}
