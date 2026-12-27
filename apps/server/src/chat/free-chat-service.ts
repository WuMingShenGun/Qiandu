import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildBookReadHashUrl,
  parseStructuredModelOutput,
  type ChatStreamEvent,
  type ChatThreadRecord,
  type JumpCard,
  type ReasoningLevel,
  type SendChatMessageRequest,
  type WebSourceCitation,
} from '@qiandu/shared';
import { createCognitiveAiGate } from '../cognitive/cognitive-ai-gate.ts';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import type {
  HybridRetrievalService,
  BookHit,
  NoteHit,
} from '../retrieval/hybrid-retrieval.ts';
import { rewriteLocalSearchQuery } from '../retrieval/search-query-rewriter.ts';
import type { WebSearchService } from '../retrieval/web-search.ts';

interface Sources {
  bookIds: string[];
  noteIds: string[];
  noteBookIds: string[];
}

interface HistoryRow {
  role: 'user' | 'assistant' | 'system';
  content: string;
  model_meta_json: string | null;
  request_id: string | null;
}

interface SessionModelFallback {
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

type WebSearchResultItem = Pick<
  WebSourceCitation,
  'title' | 'url' | 'snippet' | 'providerName'
>;

const MAX_WEB_QUERY_CHARS = 128;
const MAX_WEB_QUERIES = 2;
const WEB_SEARCH_RESULT_LIMIT = 4;

function truncateCodePoints(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

function sanitizeWebQuery(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return truncateCodePoints(collapsed, MAX_WEB_QUERY_CHARS).trim();
}

function validateWebSearchQueries(value: unknown):
  | { readonly ok: true; readonly value: readonly string[] }
  | {
      readonly ok: false;
      readonly errors: readonly {
        readonly path: string;
        readonly message: string;
      }[];
    } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      errors: [{ path: '$', message: 'Expected a JSON object.' }],
    };
  }
  const rawQueries = (value as { queries?: unknown }).queries;
  if (!Array.isArray(rawQueries)) {
    return {
      ok: false,
      errors: [{ path: '$.queries', message: 'Expected queries array.' }],
    };
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of rawQueries) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeWebQuery(item);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
    if (unique.length >= MAX_WEB_QUERIES) break;
  }
  if (unique.length === 0) {
    return {
      ok: false,
      errors: [
        {
          path: '$.queries',
          message: 'Expected 1 to 2 non-empty search queries.',
        },
      ],
    };
  }
  return { ok: true, value: unique };
}

function normalizeWebResultUrl(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  parsed.hash = '';
  parsed.searchParams.sort();
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.href;
}

function mergeWebResults(
  batches: readonly (readonly WebSearchResultItem[])[],
  limit: number,
): WebSearchResultItem[] {
  const merged: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const maxRows = Math.max(0, ...batches.map((batch) => batch.length));
  for (let row = 0; row < maxRows && merged.length < limit; row += 1) {
    for (const batch of batches) {
      const item = batch[row];
      if (!item) continue;
      const normalized = normalizeWebResultUrl(item.url);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      merged.push(item);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof ModelServiceError && error.statusCode === 499)
    return true;
  return error instanceof Error && error.name === 'AbortError';
}

function isPolicyRevocationError(error: unknown): boolean {
  return (
    error instanceof ModelServiceError &&
    (error.statusCode === 403 ||
      error.category === 'auth' ||
      error.reason === 'ai_off')
  );
}

function isFastTierUnavailable(error: unknown): boolean {
  return (
    error instanceof ModelServiceError &&
    !isPolicyRevocationError(error) &&
    (error.code === 'MODEL_UNAVAILABLE' ||
      error.category === 'model_unavailable')
  );
}

type Evidence = BookHit | (NoteHit & { version: string });

function noteVersion(db: DatabaseSync, noteId: string) {
  return db
    .prepare(
      `SELECT body,quote,anchor_kind,anchor_status,chapter_id,physical_page,printed_page,layer_type,start_offset,end_offset
    FROM notes WHERE id=? AND deleted_at IS NULL`,
    )
    .get(noteId);
}

function lookupCard(
  db: DatabaseSync,
  marker: string,
  hit: Evidence,
): JumpCard | null {
  const chunk = 'text' in hit;
  const row = db
    .prepare(
      `SELECT item.book_id AS bookId,b.title AS bookTitle,item.chapter_id AS chapterId,
    c.title AS chapterTitle,coalesce(item.physical_page,c.start_physical_page,1) AS physicalPage,
    item.printed_page AS printedPage,item.layer_type AS layerType,item.start_offset AS startOffset,item.end_offset AS endOffset,
    ${chunk ? 'item.text' : 'item.body'} AS excerpt,
    ${chunk ? 'NULL' : 'item.quote'} AS quote
    FROM ${chunk ? 'book_chunks' : 'notes'} item JOIN books b ON b.id=item.book_id
    LEFT JOIN book_chapters c ON c.id=item.chapter_id AND c.book_id=item.book_id
    WHERE item.id=? AND item.book_id=? AND b.deleted_at IS NULL
    AND ${chunk ? "b.allow_outbound_content=1 AND b.import_status='readable'" : 'item.deleted_at IS NULL'}`,
    )
    .get(hit.id, hit.bookId) as
    | (Pick<
        JumpCard,
        'bookTitle' | 'chapterId' | 'chapterTitle' | 'printedPage'
      > & {
        physicalPage: number;
        layerType: 'native' | 'ocr';
        startOffset: number;
        endOffset: number;
        excerpt: string;
        quote: string | null;
      })
    | undefined;
  if (!row || row.excerpt !== (chunk ? hit.text : hit.body)) return null;
  if (!chunk) {
    const current = noteVersion(db, hit.id);
    if (
      JSON.stringify(current) !== hit.version ||
      (current?.anchor_kind === 'quote' && current.anchor_status !== 'anchored')
    )
      return null;
  }
  if (
    chunk &&
    (row.physicalPage !== hit.physicalPage ||
      row.startOffset !== hit.startOffset ||
      row.endOffset !== hit.endOffset ||
      row.layerType !== hit.layerType)
  )
    return null;
  const { physicalPage, startOffset, endOffset, layerType } = row;
  return {
    marker,
    id: hit.id,
    bookId: hit.bookId,
    bookTitle: row.bookTitle,
    kind: chunk ? 'book_chunk' : 'note',
    noteId: chunk ? null : hit.id,
    physicalPage,
    printedPage: row.printedPage,
    chapterId: row.chapterId,
    chapterTitle: row.chapterTitle,
    excerpt: (
      row.excerpt ||
      (!chunk && hit.quote !== null && row.quote) ||
      ''
    ).slice(0, 160),
    targetHashUrl: chunk
      ? buildBookReadHashUrl(hit.bookId, physicalPage, undefined, {
          startOffset,
          endOffset,
          layerType,
        })
      : buildBookReadHashUrl(hit.bookId, physicalPage, hit.id),
  };
}

export function createFreeChatService(
  db: DatabaseSync,
  appRoot: string,
  retrieval: HybridRetrievalService,
  web?: WebSearchService,
  promptsDir?: string,
  gateway?: Pick<ModelGatewayService, 'invoke'>,
) {
  const gate = createCognitiveAiGate(db);
  const authorized = (bookId: string) =>
    !!db
      .prepare(
        'SELECT 1 FROM books WHERE id=? AND deleted_at IS NULL AND allow_outbound_content=1',
      )
      .get(bookId);
  const allowNotes = () =>
    db
      .prepare('SELECT allow_ai_read_notes FROM runtime_settings WHERE id=1')
      .get()?.allow_ai_read_notes === 1;
  const visibleNote = (noteId: string) =>
    !!db
      .prepare(
        'SELECT 1 FROM notes n JOIN books b ON b.id=n.book_id WHERE n.id=? AND n.deleted_at IS NULL AND b.deleted_at IS NULL',
      )
      .get(noteId);

  function assertPolicy(requestId: string, sources?: Sources) {
    if (
      db.prepare('SELECT ai_enabled FROM runtime_settings WHERE id=1').get()
        ?.ai_enabled !== 1
    )
      throw new ModelServiceError({
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        reason: 'ai_off',
        requestId,
        message: 'AI 已关闭。',
      });
    if (!sources) return;
    for (const id of sources.bookIds) gate.assertBookAiAllowed(id, requestId);
    if (
      sources.noteIds.length &&
      (!allowNotes() || !sources.noteIds.every(visibleNote))
    )
      throw new ModelServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        category: 'auth',
        reason: 'feature_disabled',
        requestId,
        message: '笔记读取权限或内容已变化，请重新发送。',
      });
  }

  async function generateWebSearchQueries(options: {
    readonly thread: ChatThreadRecord;
    readonly input: SendChatMessageRequest;
    readonly fallbackQuery: string;
    readonly page?: number;
    readonly priorConversation: readonly {
      readonly role: 'user' | 'assistant' | 'system';
      readonly content: string;
    }[];
    readonly historySources: Sources;
    readonly selection?: SessionModelFallback;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly queries: readonly string[];
    readonly sources: Sources;
  }> {
    const {
      thread,
      input,
      fallbackQuery,
      page,
      priorConversation,
      historySources,
      selection,
      signal,
    } = options;
    const fallback = fallbackQuery ? [fallbackQuery] : [];
    if (!gateway || !fallback.length)
      return { queries: fallback, sources: historySources };

    const queryBookIds = new Set<string>(historySources.bookIds);
    const context: Record<string, unknown> = {
      question: truncateCodePoints(input.content.trim(), 1000),
    };
    if (priorConversation.length > 0) {
      context.recentConversation = priorConversation.slice(-6).map((turn) => ({
        role: turn.role,
        content: truncateCodePoints(turn.content, 300),
      }));
    }
    if (thread.bookId && authorized(thread.bookId)) {
      const bookRow = db
        .prepare(
          'SELECT title FROM books WHERE id=? AND deleted_at IS NULL AND allow_outbound_content=1',
        )
        .get(thread.bookId) as { title: string } | undefined;
      if (bookRow) {
        queryBookIds.add(thread.bookId);
        context.bookTitle = truncateCodePoints(bookRow.title, 120);
        const chapterRow = (
          page
            ? db
                .prepare(
                  `SELECT title FROM book_chapters
                   WHERE book_id=? AND start_physical_page<=? AND end_physical_page>=?
                   ORDER BY level DESC, chapter_index DESC LIMIT 1`,
                )
                .get(thread.bookId, page, page)
            : thread.chapterId
              ? db
                  .prepare(
                    'SELECT title FROM book_chapters WHERE id=? AND book_id=?',
                  )
                  .get(thread.chapterId, thread.bookId)
              : undefined
        ) as { title: string } | undefined;
        if (chapterRow?.title) {
          context.chapterTitle = truncateCodePoints(chapterRow.title, 120);
        }
        if (thread.selectionContext?.content) {
          context.selection = truncateCodePoints(
            thread.selectionContext.content,
            400,
          );
        }
      }
    }

    const querySources: Sources = {
      bookIds: [...queryBookIds],
      noteIds: historySources.noteIds,
      noteBookIds: historySources.noteBookIds,
    };
    const assertQueryPolicy = () => assertPolicy(input.requestId, querySources);
    const prompt = loadPromptTemplate(appRoot, 'web-search-query', promptsDir);
    const messages = [
      { role: 'system' as const, content: prompt },
      { role: 'user' as const, content: JSON.stringify(context) },
    ];
    const requestHash = createHash('sha256')
      .update(input.requestId)
      .digest('hex')
      .slice(0, 24);

    let response;
    try {
      response = await gateway.invoke(
        {
          requestId: `wsq:${requestHash}:fast`,
          taskType: 'classify',
          messages,
        },
        { ephemeral: true, signal, onSend: assertQueryPolicy },
      );
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (isPolicyRevocationError(error)) throw error;
      if (!isFastTierUnavailable(error))
        return { queries: fallback, sources: querySources };
      try {
        response = await gateway.invoke(
          {
            requestId: `wsq:${requestHash}:session`,
            taskType: 'chat',
            model: selection?.model,
            providerId: selection?.providerId,
            reasoningLevel: selection?.reasoningLevel,
            messages,
          },
          { ephemeral: true, signal, onSend: assertQueryPolicy },
        );
      } catch (fallbackError) {
        if (isAbortError(fallbackError, signal)) throw fallbackError;
        if (isPolicyRevocationError(fallbackError)) throw fallbackError;
        return { queries: fallback, sources: querySources };
      }
    }

    const parsed = parseStructuredModelOutput(
      response.text,
      validateWebSearchQueries,
    );
    return {
      queries: parsed.ok ? parsed.value : fallback,
      sources: querySources,
    };
  }

  async function prepare(
    thread: ChatThreadRecord,
    input: SendChatMessageRequest,
    signal: AbortSignal,
    options?: {
      readonly onEvent?: (event: ChatStreamEvent) => void;
      readonly selection?: SessionModelFallback;
    },
  ) {
    signal.throwIfAborted();
    assertPolicy(input.requestId);
    const bookId =
      (input.scope ?? thread.scope) === 'book'
        ? (thread.bookId ?? undefined)
        : undefined;
    const page = input.physicalPage ?? thread.selectionContext?.physicalPage;
    const query = truncateCodePoints(
      input.content.trim(),
      MAX_WEB_QUERY_CHARS,
    ).trim();

    const history = db
      .prepare(
        'SELECT role,content,model_meta_json,request_id FROM chat_messages WHERE thread_id=? ORDER BY created_at,rowid',
      )
      .all(thread.id) as unknown as HistoryRow[];
    const historyBookIds = new Set<string>();
    const historyNoteIds = new Set<string>();
    const historyNoteBookIds = new Set<string>();
    const permittedHistory = history.filter((row) => {
      if (row.role === 'user') return true;
      const prior: Sources | undefined =
        row.model_meta_json && JSON.parse(row.model_meta_json).sources;
      if (
        !prior ||
        !prior.bookIds.every(authorized) ||
        (prior.noteIds.length &&
          (!allowNotes() || !prior.noteIds.every(visibleNote)))
      )
        return false;
      prior.bookIds.forEach((id) => historyBookIds.add(id));
      prior.noteIds.forEach((id) => historyNoteIds.add(id));
      prior.noteBookIds?.forEach((id) => historyNoteBookIds.add(id));
      return true;
    });
    const priorConversation = permittedHistory
      .filter(
        (row) => !(row.role === 'user' && row.request_id === input.requestId),
      )
      .map(({ role, content }) => ({ role, content }));
    const historySources: Sources = {
      bookIds: [...historyBookIds],
      noteIds: [...historyNoteIds],
      noteBookIds: [...historyNoteBookIds],
    };

    const retrievalOptions = { bookId, limit: 6, signal };
    const shouldWebSearch = !!(
      input.useWebSearch &&
      web?.hasConfiguredProvider() &&
      query
    );
    const canSearchBooks = !bookId || authorized(bookId);
    const canSearchNotes = !!(input.useNoteSearch && allowNotes());
    const shouldRewriteLocalSearch = !!(
      gateway &&
      query &&
      (canSearchBooks || canSearchNotes)
    );

    const rewriteBookRow =
      shouldRewriteLocalSearch && bookId && authorized(bookId)
        ? (db
            .prepare(
              'SELECT title FROM books WHERE id=? AND deleted_at IS NULL AND allow_outbound_content=1',
            )
            .get(bookId) as { title: string } | undefined)
        : undefined;
    const rewriteChapterTitles = (() => {
      if (!rewriteBookRow || !bookId) return [] as string[];
      const contentRows = db
        .prepare(
          `SELECT title FROM book_chapters
           WHERE book_id=? AND section_kind='content'
           ORDER BY chapter_index LIMIT 80`,
        )
        .all(bookId) as Array<{ title: string }>;
      const rows = contentRows.length
        ? contentRows
        : (db
            .prepare(
              'SELECT title FROM book_chapters WHERE book_id=? ORDER BY chapter_index LIMIT 80',
            )
            .all(bookId) as Array<{ title: string }>);
      return rows.map((row) => row.title);
    })();

    const [rewriteResult, webSearchPlan] = await Promise.all([
      shouldRewriteLocalSearch
        ? rewriteLocalSearchQuery({
            db,
            appRoot,
            promptsDir,
            gateway,
            requestId: input.requestId,
            bookId: rewriteBookRow ? bookId : undefined,
            bookTitle: rewriteBookRow?.title,
            userQuery: input.content.trim(),
            recentTurns: priorConversation.slice(-8).map((turn) => ({
              role: turn.role === 'assistant' ? 'assistant' : 'reader',
              content: turn.content,
            })),
            chapterTitles: rewriteChapterTitles,
            signal,
          })
        : Promise.resolve({
            rewritten: false,
            rewrittenQuery: query,
            ftsTerms: [] as readonly string[],
            correctedHomophones: [] as readonly {
              readonly from: string;
              readonly to: string;
            }[],
          }),
      shouldWebSearch
        ? generateWebSearchQueries({
            thread,
            input,
            fallbackQuery: query,
            page,
            priorConversation,
            historySources,
            selection: options?.selection,
            signal,
          })
        : Promise.resolve<
            | { readonly queries: readonly string[]; readonly sources: Sources }
            | undefined
          >(undefined),
    ]);
    signal.throwIfAborted();
    const localSearchQuery = rewriteResult.rewritten
      ? rewriteResult.rewrittenQuery || query
      : query;
    const localRetrievalOptions = {
      ...retrievalOptions,
      ...(rewriteResult.rewritten
        ? {
            extraLexicalTerms: [query, ...rewriteResult.ftsTerms],
          }
        : {}),
    };
    const [books, notes] = await Promise.all([
      canSearchBooks
        ? retrieval.searchBooks(localSearchQuery, localRetrievalOptions)
        : Array<BookHit>(),
      canSearchNotes
        ? retrieval.searchNotes(localSearchQuery, localRetrievalOptions)
        : [],
    ]);
    signal.throwIfAborted();
    const webSearchQueries = webSearchPlan?.queries;

    let pages: WebSearchResultItem[] = [];
    if (shouldWebSearch && web && webSearchQueries?.length) {
      assertPolicy(input.requestId, webSearchPlan?.sources ?? historySources);
      options?.onEvent?.({ type: 'web_search', queries: webSearchQueries });
      const batches = await Promise.all(
        webSearchQueries.map((item) =>
          web.search(item, WEB_SEARCH_RESULT_LIMIT, signal),
        ),
      );
      signal.throwIfAborted();
      pages = mergeWebResults(batches, WEB_SEARCH_RESULT_LIMIT);
    }

    if (bookId && page && authorized(bookId)) {
      const current = db
        .prepare(
          `SELECT id,book_id AS bookId,chapter_id AS chapterId,physical_page AS physicalPage,
        printed_page AS printedPage,layer_type AS layerType,start_offset AS startOffset,end_offset AS endOffset,text,0 AS rank
        FROM book_chunks WHERE book_id=? AND physical_page=? ORDER BY layer_type,chunk_index LIMIT 2`,
        )
        .all(bookId, page) as unknown as BookHit[];
      books.unshift(...current);
    }
    const bookIds = new Set<string>(historyBookIds);
    const noteIds = new Set<string>(historyNoteIds);
    const noteBookIds = new Set<string>(historyNoteBookIds);
    const evidence = new Map<string, Evidence>();
    const websites = new Map<string, WebSourceCitation>();
    const lines = [loadPromptTemplate(appRoot, 'free-chat', promptsDir)];
    if (thread.selectionContext && thread.bookId && authorized(thread.bookId)) {
      bookIds.add(thread.bookId);
      lines.push(
        `读者带入的选区 ${JSON.stringify(thread.selectionContext.content)}`,
      );
    }
    const chunks = [
      ...new Map(books.map((hit) => [hit.id, hit])).values(),
    ].filter((hit) => authorized(hit.bookId));
    for (const [index, hit] of chunks.entries()) {
      bookIds.add(hit.bookId);
      const marker = `[B${index + 1}]`;
      evidence.set(marker, hit);
      const title = db
        .prepare('SELECT title FROM books WHERE id=?')
        .get(hit.bookId)?.title;
      lines.push(
        `${marker} ${JSON.stringify({ title: String(title).slice(0, 120), page: hit.physicalPage, current: hit.bookId === bookId && hit.physicalPage === page, text: hit.text.slice(0, 1200) })}`,
      );
    }
    if (allowNotes())
      for (const hit of notes) {
        if (!visibleNote(hit.id)) continue;
        const quote = authorized(hit.bookId) ? hit.quote : null;
        if (!quote && !hit.body.trim()) continue;
        const version = noteVersion(db, hit.id);
        if (
          !version ||
          version.body !== hit.body ||
          (quote !== null && version.quote !== quote)
        )
          continue;
        if (quote) bookIds.add(hit.bookId);
        noteIds.add(hit.id);
        noteBookIds.add(hit.bookId);
        const marker = `[N${noteIds.size}]`;
        evidence.set(marker, {
          ...hit,
          quote,
          version: JSON.stringify(version),
        });
        lines.push(
          `${marker} ${JSON.stringify({ body: hit.body.slice(0, 800), quote: quote?.slice(0, 400) })}`,
        );
      }
    for (const result of pages) {
      if (
        !URL.canParse(result.url) ||
        !['http:', 'https:'].includes(new URL(result.url).protocol)
      )
        continue;
      const marker = `[W${websites.size + 1}]`;
      websites.set(marker, { ...result, marker, id: result.url });
      lines.push(
        `${marker} ${JSON.stringify({ title: result.title, snippet: result.snippet })}`,
      );
    }
    const conversation = permittedHistory.map(({ role, content }) => ({
      role,
      content,
    }));
    const sources = {
      bookIds: [...bookIds],
      noteIds: [...noteIds],
      noteBookIds: [...noteBookIds],
    };
    function citations(text: string) {
      const jumpCards: JumpCard[] = [];
      const webSources: WebSourceCitation[] = [];
      for (const marker of new Set(text.match(/\[[BNW][1-9]\d*\]/g))) {
        const hit = evidence.get(marker);
        const card = hit && lookupCard(db, marker, hit);
        if (card) jumpCards.push(card);
        const source = websites.get(marker);
        if (source) webSources.push(source);
      }
      return { jumpCards, webSources };
    }
    return {
      sources,
      webSearchQueries,
      citations,
      messages: [
        { role: 'system' as const, content: lines.join('\n') },
        ...conversation,
      ],
    };
  }
  return { prepare, assertPolicy };
}
