import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildDeterministicReflectiveOpening,
  canonicalizeAnchorText,
  buildCanonicalTextMap,
  type ChatMessageRecord,
  type ChatStreamEvent,
  type ChatThreadRecord,
  type Clock,
  type CreateChatThreadRequest,
  type ModelInvokeRequest,
  type NoteAnchor,
  type PausePointSnapshot,
  type ReasoningLevel,
  type ReflectiveOpeningTrace,
  type ReflectiveSubGenre,
  type SaveInsightResponse,
  type SendChatMessageRequest,
  type SelectionContext,
  type SelectionQueryRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import { createCognitiveAiGate } from '../cognitive/cognitive-ai-gate.ts';
import type { NoteService } from '../notes/note-service.ts';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import { createFreeChatService } from './free-chat-service.ts';
import type { HybridRetrievalService } from '../retrieval/hybrid-retrieval.ts';
import type { WebSearchService } from '../retrieval/web-search.ts';

interface ChatRow {
  id: string;
  kind: 'free_chat' | 'selection_query' | 'reflective_dialogue';
  book_id: string | null;
  chapter_id: string | null;
  title: string;
  scope: 'book' | 'library';
  model_id: string | null;
  reasoning_level: ReasoningLevel | 'minimum' | null;
  locked: number;
  opening_trace_json: string | null;
  selection_context_json: string | null;
  created_at: string;
  updated_at: string;
}
interface MessageRow {
  id: string;
  thread_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thought: string | null;
  citations_json: string;
  jump_cards_json: string;
  web_sources_json: string;
  model_meta_json: string | null;
  request_id: string | null;
  created_at: string;
  rowId?: number;
}
interface TraceNoteRow {
  id: string;
  body: string;
  quote: string | null;
  anchor_kind: 'quote' | 'chapter' | 'book';
  chapter_id: string | null;
  chapter_title: string | null;
  physical_page: number | null;
  printed_page: string | null;
  layer_type: 'native' | 'ocr' | null;
  start_offset: number | null;
  end_offset: number | null;
  context_before: string | null;
  context_after: string | null;
  type: 'margin' | 'insight';
}

class ChatServiceError extends ModelServiceError {}

function invalid(message: string): never {
  throw new ChatServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
  });
}

export function normalizeChatRequestId(value: string): string {
  const requestId = value.trim();
  if (!requestId || requestId.length > 200)
    invalid('requestId 必须是 1 至 200 字符的非空文本。');
  return requestId;
}

const listeningGuidance: Record<ReflectiveSubGenre, string> = {
  biography:
    '子体裁为传记。倾听读者如何看待人物的选择、处境及人生经历，不替人物推断动机。',
  memoir:
    '子体裁为回忆录。倾听作者记忆与读者自身经历产生的共鸣，尊重叙述视角，不判定记忆真伪。',
  philosophy:
    '子体裁为哲学经典。倾听读者对概念、歧义和自身经验的理解，允许悬而未决，不讲授标准答案。',
  literature:
    '子体裁为文学散文。倾听读者的感受、意象和联想，不剧透，不替读者总结主题。',
  undecided:
    '子体裁尚不确定。从读者自己的措辞和感受出发，不预设体裁或理解方向。',
};

function toThread(row: ChatRow): ChatThreadRecord {
  return {
    id: row.id,
    kind: row.kind,
    bookId: row.book_id,
    chapterId: row.chapter_id,
    title: row.title,
    scope: row.scope,
    modelId: row.model_id,
    reasoningLevel:
      row.reasoning_level === 'minimum' ? 'minimal' : row.reasoning_level,
    locked: row.locked === 1,
    selectionContext: row.selection_context_json
      ? JSON.parse(row.selection_context_json)
      : null,
    openingTrace: row.opening_trace_json
      ? JSON.parse(row.opening_trace_json)
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeStoredEffort<
  T extends { readonly reasoningLevel?: string | null } | null | undefined,
>(value: T): T {
  return value?.reasoningLevel === 'minimum'
    ? { ...value, reasoningLevel: 'minimal' }
    : value;
}

function toMessage(row: MessageRow): ChatMessageRecord {
  const meta = row.model_meta_json
    ? (JSON.parse(row.model_meta_json) as {
        execution?: ChatMessageRecord['modelMeta'];
        usage?: ChatMessageRecord['usage'];
        requestOptions?: ChatMessageRecord['requestOptions'];
        webSearchQueries?: unknown;
      })
    : null;
  const webSearchQueries =
    Array.isArray(meta?.webSearchQueries) &&
    meta.webSearchQueries.length > 0 &&
    meta.webSearchQueries.every((item) => typeof item === 'string')
      ? (meta.webSearchQueries as readonly string[])
      : undefined;
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    content: row.content,
    thought: row.thought ?? null,
    citations: JSON.parse(row.citations_json),
    jumpCards: JSON.parse(row.jump_cards_json),
    webSources: JSON.parse(row.web_sources_json),
    ...(webSearchQueries ? { webSearchQueries } : {}),
    modelMeta: normalizeStoredEffort(meta?.execution) ?? null,
    usage: meta?.usage ?? null,
    requestId: row.request_id,
    requestOptions: normalizeStoredEffort(meta?.requestOptions),
    createdAt: row.created_at,
  };
}

interface ChatServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly gateway: Pick<
    ModelGatewayService,
    'invoke' | 'validateModelSelection' | 'assertRequestAvailable'
  >;
  readonly notes: NoteService;
  readonly retrieval: HybridRetrievalService;
  readonly webSearch?: WebSearchService;
  readonly appRoot: string;
  readonly promptsDir?: string;
}

export function createChatService(options: ChatServiceOptions) {
  const { db, clock, gateway, notes, appRoot, promptsDir } = options;
  const gate = createCognitiveAiGate(db);
  const freeChat = createFreeChatService(
    db,
    appRoot,
    options.retrieval,
    options.webSearch,
    promptsDir,
    gateway,
  );
  const active = new Map<
    string,
    { readonly controller: AbortController; readonly requestId: string }
  >();
  const inflight = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly promise: Promise<ChatMessageRecord>;
    }
  >();

  const visibleThreads = `SELECT t.* FROM chat_threads t LEFT JOIN books b ON b.id=t.book_id
    WHERE (t.book_id IS NULL OR (b.id IS NOT NULL AND b.deleted_at IS NULL))`;

  function requireThread(threadId: string): ChatRow {
    const row = db.prepare(`${visibleThreads} AND t.id=?`).get(threadId) as
      ChatRow | undefined;
    if (!row)
      throw new ChatServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: 'Chat thread not found.',
      });
    return row;
  }

  function getMessages(threadId: string): ChatMessageRecord[] {
    requireThread(threadId);
    return (
      db
        .prepare(
          'SELECT * FROM chat_messages WHERE thread_id=? ORDER BY created_at ASC,rowid ASC',
        )
        .all(threadId) as unknown as MessageRow[]
    ).map(visibleMessage);
  }

  function visibleMessage(row: MessageRow): ChatMessageRecord {
    const message = toMessage(row);
    return {
      ...message,
      jumpCards: message.jumpCards.filter(
        (card) =>
          !!db
            .prepare('SELECT 1 FROM books WHERE id=? AND deleted_at IS NULL')
            .get(card.bookId),
      ),
    };
  }

  function insertThreadInTx(input: {
    readonly kind: ChatRow['kind'];
    readonly bookId?: string | null;
    readonly chapterId?: string | null;
    readonly title?: string;
    readonly scope?: 'book' | 'library';
    readonly openingTrace?: ReflectiveOpeningTrace | null;
    readonly selectionContext?: SelectionContext;
  }): ChatThreadRecord {
    const id = randomUUID();
    const now = clock.toIsoString();
    const bookId = input.bookId ?? null;
    if (bookId !== null && !bookId.trim()) invalid('bookId 不能为空。');
    if (
      input.chapterId !== undefined &&
      input.chapterId !== null &&
      !input.chapterId.trim()
    )
      invalid('chapterId 不能为空。');
    if (input.scope === 'book' && !bookId) invalid('书级会话需要 bookId。');
    if (
      bookId &&
      !db
        .prepare('SELECT 1 FROM books WHERE id=? AND deleted_at IS NULL')
        .get(bookId)
    )
      throw new ChatServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: 'Book not found.',
      });
    if (
      input.chapterId &&
      (!bookId ||
        !db
          .prepare('SELECT 1 FROM book_chapters WHERE book_id=? AND id=?')
          .get(bookId, input.chapterId))
    )
      invalid('章节不属于此书。');
    db.prepare(
      `INSERT INTO chat_threads (id,kind,book_id,chapter_id,title,scope,opening_trace_json,selection_context_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      input.kind,
      bookId,
      input.chapterId ?? null,
      input.title?.trim() ||
        (input.kind === 'free_chat' ? '自由对话' : '体悟对话'),
      input.scope ?? (bookId ? 'book' : 'library'),
      input.openingTrace ? JSON.stringify(input.openingTrace) : null,
      input.selectionContext ? JSON.stringify(input.selectionContext) : null,
      now,
      now,
    );
    return toThread(requireThread(id));
  }

  function insertMessage(input: {
    readonly threadId: string;
    readonly role: MessageRow['role'];
    readonly content: string;
    readonly thought?: string | null;
    readonly requestId?: string | null;
    readonly meta?: unknown;
    readonly jumpCards?: ChatMessageRecord['jumpCards'];
    readonly webSources?: ChatMessageRecord['webSources'];
  }): ChatMessageRecord {
    const id = randomUUID();
    const now = clock.toIsoString();
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,thought,citations_json,jump_cards_json,web_sources_json,model_meta_json,request_id,created_at)
       VALUES (?,?,?,?,?,'[]',?,?,?,?,?)`,
    ).run(
      id,
      input.threadId,
      input.role,
      input.content,
      input.thought ?? null,
      JSON.stringify(input.jumpCards ?? []),
      JSON.stringify(input.webSources ?? []),
      input.meta ? JSON.stringify(input.meta) : null,
      input.requestId ?? null,
      now,
    );
    db.prepare('UPDATE chat_threads SET updated_at=? WHERE id=?').run(
      now,
      input.threadId,
    );
    return toMessage(
      db
        .prepare('SELECT * FROM chat_messages WHERE id=?')
        .get(id) as unknown as MessageRow,
    );
  }

  function findNoteTrace(
    bookId: string,
    chapterId?: string,
  ): ReflectiveOpeningTrace | null {
    const categories = [
      { bodyFilter: "trim(n.body)<>''", source: 'annotation' as const },
      { bodyFilter: "trim(n.body)=''", source: 'highlight' as const },
    ];
    for (const category of categories) {
      const row = db
        .prepare(
          `WITH scoped AS (SELECT n.rowid AS row_id,n.id,n.body,n.quote,n.anchor_kind,n.updated_at,n.created_at,
              coalesce(n.chapter_id,(SELECT c.id FROM book_chapters c
                WHERE c.book_id=n.book_id AND n.physical_page BETWEEN c.start_physical_page AND c.end_physical_page
                ORDER BY c.level DESC,c.chapter_index DESC LIMIT 1)) AS chapter_id,
              n.physical_page,n.printed_page,n.layer_type,
              n.start_offset,n.end_offset,n.context_before,n.context_after,n.type
             FROM notes n
             WHERE n.book_id=? AND n.type='margin' AND n.deleted_at IS NULL AND ${category.bodyFilter})
             SELECT scoped.*, c.title AS chapter_title FROM scoped LEFT JOIN book_chapters c ON c.id=scoped.chapter_id
             WHERE (? IS NULL OR scoped.chapter_id=?)
             ORDER BY scoped.updated_at DESC,scoped.created_at DESC,scoped.row_id DESC LIMIT 1`,
        )
        .get(bookId, chapterId ?? null, chapterId ?? null) as
        TraceNoteRow | undefined;
      if (!row) continue;
      return {
        source: category.source,
        noteId: row.id,
        chapterId: row.chapter_id,
        chapterTitle: row.chapter_title,
        physicalPage: row.physical_page,
        printedPage: row.printed_page,
        layerType: row.layer_type,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        quote: row.quote,
        noteBody: category.source === 'annotation' ? row.body : null,
        contextBefore: row.context_before,
        contextAfter: row.context_after,
        anchorKind: row.anchor_kind,
      };
    }
    return null;
  }

  function findPauseTrace(
    bookId: string,
    chapterId?: string,
  ): ReflectiveOpeningTrace | null {
    const pause = db
      .prepare(
        `SELECT pause_point_json AS snapshot FROM reading_progress WHERE book_id=?`,
      )
      .get(bookId) as { snapshot: string | null } | undefined;
    if (!pause?.snapshot) return null;
    const snapshot = JSON.parse(pause.snapshot) as PausePointSnapshot;
    if (chapterId && snapshot.chapterId !== chapterId) return null;
    return {
      source: 'pause_point',
      chapterId: snapshot.chapterId,
      chapterTitle: snapshot.chapterTitle,
      physicalPage: snapshot.physicalPage,
      printedPage: snapshot.printedPage,
      layerType: snapshot.layerType,
      startOffset: snapshot.startOffset,
      endOffset: snapshot.endOffset,
      quote: snapshot.firstSentence,
      anchorKind: snapshot.startOffset === null ? 'chapter' : 'quote',
    };
  }

  function openReflectiveDialogueInTx(bookId: string, chapterId?: string) {
    const book = db
      .prepare(
        'SELECT id,title,reading_mode,sub_genre FROM books WHERE id=? AND deleted_at IS NULL',
      )
      .get(bookId) as
      | {
          id: string;
          title: string;
          reading_mode: string;
          sub_genre: ReflectiveSubGenre | null;
        }
      | undefined;
    if (!book)
      throw new ChatServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: 'Book not found.',
      });
    if (book.reading_mode !== 'reflective')
      invalid('体悟对话仅适用于阅读体悟模式。');
    if (
      chapterId !== undefined &&
      !db
        .prepare('SELECT 1 FROM book_chapters WHERE id=? AND book_id=?')
        .get(chapterId, bookId)
    )
      invalid('章节不属于此书。');
    const scopes: Array<string | undefined> = chapterId
      ? [chapterId, undefined]
      : [undefined];
    let trace: ReflectiveOpeningTrace | null = null;
    for (const scope of scopes) {
      trace = findNoteTrace(bookId, scope) ?? findPauseTrace(bookId, scope);
      if (trace) break;
    }
    const opening = buildDeterministicReflectiveOpening({
      subGenre: book.sub_genre ?? 'undecided',
      trace: trace ?? { source: 'none' },
    });
    if (opening.isEmptyState)
      return {
        isEmptyState: true,
        openingText: opening.openingText,
        thread: null,
        openingMessage: null,
      };
    const thread = insertThreadInTx({
      kind: 'reflective_dialogue',
      bookId,
      chapterId: chapterId ?? trace?.chapterId,
      title: `${book.title} · 体悟对话`,
      scope: 'book',
      openingTrace: trace,
    });
    const openingMessage = insertMessage({
      threadId: thread.id,
      role: 'assistant',
      content: opening.openingText,
    });
    return {
      isEmptyState: false,
      openingText: opening.openingText,
      thread,
      openingMessage,
    };
  }

  function listThreads(bookId?: string) {
    const rows = db
      .prepare(
        `${visibleThreads} AND (? IS NULL OR t.book_id=?)
         ORDER BY t.updated_at DESC,t.rowid DESC`,
      )
      .all(bookId ?? null, bookId ?? null) as unknown as ChatRow[];
    return rows.map(toThread);
  }

  function getThread(threadId: string) {
    return {
      thread: toThread(requireThread(threadId)),
      messages: getMessages(threadId),
    };
  }

  function deleteThread(threadId: string) {
    withImmediateTransaction(db, () => {
      cancel(threadId);
      db.prepare('DELETE FROM chat_threads WHERE id=?').run(threadId);
    });
  }

  function cancel(threadId: string, requestId?: string): boolean {
    requireThread(threadId);
    requestId =
      requestId === undefined ? undefined : normalizeChatRequestId(requestId);
    const item = active.get(threadId);
    if (!item || (requestId && item.requestId !== requestId)) return false;
    item.controller.abort(
      new DOMException('Canceled by reader.', 'AbortError'),
    );
    return true;
  }

  function checkPage(bookId: string | null, page: number) {
    if (
      !bookId ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !db
        .prepare(
          'SELECT 1 FROM books WHERE id=? AND page_count>=? AND deleted_at IS NULL',
        )
        .get(bookId, page)
    )
      invalid('页码超出当前书范围。');
  }

  function requestMeta(threadId: string, input: SendChatMessageRequest) {
    const requestOptions = {
      model: input.model,
      providerId: input.providerId,
      reasoningLevel: input.reasoningLevel,
      scope: input.scope,
      physicalPage: input.physicalPage,
      useNoteSearch: input.useNoteSearch,
      useWebSearch: input.useWebSearch,
    };
    return {
      requestFingerprint: JSON.stringify({
        threadId,
        content: input.content.trim(),
        ...requestOptions,
      }),
      requestOptions,
    };
  }

  function selectionQuery(
    bookId: string,
    input: SelectionQueryRequest,
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ) {
    const requestId = normalizeChatRequestId(input.requestId);
    const content = input.content.trim();
    if (Array.from(content).length < 8) invalid('请至少选中 8 个字符。');
    gate.assertBookAiAllowed(bookId, requestId);
    checkPage(bookId, input.physicalPage);
    const duplicate = db
      .prepare('SELECT thread_id FROM chat_messages WHERE request_id=?')
      .get(requestId);
    let threadId: string;
    if (duplicate) {
      const thread = requireThread(String(duplicate.thread_id));
      if (thread.book_id !== bookId || thread.kind !== 'selection_query')
        throw new ChatServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: '请求编号已用于其他会话。',
        });
      threadId = thread.id;
    } else {
      signal?.throwIfAborted();
      gateway.assertRequestAvailable(requestId);
      gateway.validateModelSelection({ ...input, taskType: 'chat', requestId });
      threadId = withImmediateTransaction(db, () => {
        const thread = insertThreadInTx({
          kind: 'selection_query',
          bookId,
          title: `划词查询 · 第 ${input.physicalPage} 页`,
          selectionContext: { content, physicalPage: input.physicalPage },
        });
        insertMessage({
          threadId: thread.id,
          role: 'user',
          content,
          requestId,
          meta: requestMeta(thread.id, input),
        });
        return thread.id;
      });
    }
    return dispatch(threadId, input, onEvent, signal, true);
  }

  function forkFreeChat(threadId: string) {
    return withImmediateTransaction(db, () => {
      const source = toThread(requireThread(threadId));
      if (
        source.kind !== 'selection_query' ||
        !source.locked ||
        !source.selectionContext ||
        !source.bookId
      )
        invalid('仅已完成的划词查询可另开自由对话。');
      gate.assertBookAiAllowed(source.bookId);
      return insertThreadInTx({
        kind: 'free_chat',
        bookId: source.bookId,
        title: `选区对话 · 第 ${source.selectionContext.physicalPage} 页`,
        selectionContext: source.selectionContext,
      });
    });
  }

  function dispatch(
    threadId: string,
    input: SendChatMessageRequest,
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
    fromSelection = false,
  ): Promise<ChatMessageRecord> {
    const thread = requireThread(threadId);
    if (thread.kind === 'selection_query' && !fromSelection)
      invalid('划词查询仅回答一次，请另开自由对话。');
    if (
      thread.kind !== 'free_chat' &&
      (input.scope !== undefined ||
        input.useNoteSearch !== undefined ||
        input.useWebSearch !== undefined ||
        (!fromSelection && input.physicalPage !== undefined))
    )
      invalid('检索选项仅用于自由对话。');
    if (input.scope === 'book' && !thread.book_id)
      invalid('此会话未关联书籍。');
    if (input.physicalPage !== undefined)
      checkPage(thread.book_id, input.physicalPage);
    const bookId = thread.book_id;
    const content = input.content.trim();
    const requestId = normalizeChatRequestId(input.requestId);
    if (!content) invalid('消息正文不能为空。');
    const meta = requestMeta(threadId, input);
    const fingerprint = meta.requestFingerprint;
    const current = inflight.get(requestId);
    if (current) {
      if (current.fingerprint !== fingerprint)
        throw new ChatServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: 'requestId 已用于不同消息。',
        });
      return current.promise;
    }
    if (active.has(threadId))
      throw new ChatServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        category: 'network',
        message: '此会话已有一条消息正在处理中。',
      });
    const duplicateUser = db
      .prepare('SELECT rowid AS rowId,* FROM chat_messages WHERE request_id=?')
      .get(requestId) as (MessageRow & { rowId: number }) | undefined;
    if (duplicateUser) {
      if (
        duplicateUser.thread_id !== threadId ||
        duplicateUser.role !== 'user' ||
        duplicateUser.content !== content
      )
        throw new ChatServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: 'requestId 已用于其他会话或内容。',
        });
      const priorMeta = duplicateUser.model_meta_json
        ? (JSON.parse(duplicateUser.model_meta_json) as {
            requestFingerprint?: string;
          })
        : {};
      if (
        priorMeta.requestFingerprint &&
        priorMeta.requestFingerprint !== fingerprint
      )
        throw new ChatServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: 'requestId 已用于不同的模型参数。',
        });
      const laterMessages = db
        .prepare(
          'SELECT * FROM chat_messages WHERE thread_id=? AND rowid>? ORDER BY rowid ASC',
        )
        .all(threadId, duplicateUser.rowId) as unknown as MessageRow[];
      const completed = laterMessages[0];
      if (completed?.role === 'assistant')
        return Promise.resolve(visibleMessage(completed));
      if (completed)
        throw new ChatServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: '此消息之后已有另一条会话消息。',
        });
    }
    if (thread.locked) invalid('此会话已锁定。');
    const controller = new AbortController();
    const abort = () =>
      controller.abort(
        signal?.reason ?? new DOMException('Canceled.', 'AbortError'),
      );
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    active.set(threadId, { controller, requestId });
    const promise = (async () => {
      const trace = thread.opening_trace_json
        ? (JSON.parse(thread.opening_trace_json) as ReflectiveOpeningTrace)
        : null;
      let prepared: Awaited<ReturnType<typeof freeChat.prepare>> | undefined;
      const assertContinuationPolicy = () => {
        controller.signal.throwIfAborted();
        requireThread(threadId);
        if (thread.kind === 'free_chat')
          return freeChat.assertPolicy(requestId, prepared?.sources);
        if (!bookId) invalid('缺少当前书。');
        gate.assertBookAiAllowed(bookId, requestId);
        const settings = db
          .prepare(
            'SELECT allow_ai_read_notes FROM runtime_settings WHERE id=1',
          )
          .get() as { allow_ai_read_notes: number } | undefined;
        if (
          trace &&
          ['annotation', 'highlight'].includes(trace.source) &&
          settings?.allow_ai_read_notes !== 1
        )
          throw new ChatServiceError({
            statusCode: 403,
            code: 'FORBIDDEN',
            category: 'auth',
            message: '允许 AI 读取我的笔记已关闭，请开启后再继续此对话。',
          });
      };
      assertContinuationPolicy();
      const selection = {
        requestId,
        taskType: 'chat' as const,
        model: input.model,
        providerId: input.providerId,
        reasoningLevel: input.reasoningLevel,
      };
      gateway.assertRequestAvailable(requestId);
      if (!duplicateUser) {
        gateway.validateModelSelection(selection);
        withImmediateTransaction(db, () => {
          insertMessage({
            threadId,
            role: 'user',
            content,
            requestId,
            meta,
          });
        });
      }
      let messages: ModelInvokeRequest['messages'];
      if (thread.kind === 'free_chat') {
        prepared = await freeChat.prepare(
          toThread(thread),
          input,
          controller.signal,
          {
            onEvent,
            selection: {
              model: input.model,
              providerId: input.providerId,
              reasoningLevel: input.reasoningLevel,
            },
          },
        );
        messages = prepared.messages;
      } else if (thread.kind === 'selection_query') {
        const page = db
          .prepare(
            `SELECT substr(canonical_text,1,3200) AS text FROM book_pages WHERE book_id=? AND physical_page=? ORDER BY length(canonical_text) DESC LIMIT 1`,
          )
          .get(bookId, input.physicalPage!);
        messages = [
          {
            role: 'system',
            content: `${loadPromptTemplate(appRoot, 'selection-query', promptsDir)}\n第 ${input.physicalPage} 页 ${JSON.stringify(page?.text ?? '')}`,
          },
          { role: 'user', content },
        ];
      } else {
        const book = db
          .prepare('SELECT sub_genre FROM books WHERE id=?')
          .get(bookId) as { sub_genre: ReflectiveSubGenre | null };
        messages = [
          {
            role: 'system',
            content: `${loadPromptTemplate(appRoot, 'reflective-dialogue', promptsDir)}\n\n${listeningGuidance[book.sub_genre ?? 'undecided']}`,
          },
          ...getMessages(threadId).map(({ role, content }) => ({
            role,
            content,
          })),
        ];
      }
      assertContinuationPolicy();
      const modelRequest: ModelInvokeRequest = {
        ...selection,
        bookId: thread.kind === 'free_chat' ? undefined : (bookId ?? undefined),
        stream: true,
        messages,
      };
      let streamed = '';
      let streamedThought = '';
      const response = await gateway.invoke(modelRequest, {
        conversationId: threadId,
        onSend: assertContinuationPolicy,
        ephemeral: true,
        signal: controller.signal,
        onEvent(event) {
          if (event.type === 'thought_delta') {
            streamedThought += event.text;
            onEvent({ type: 'thought_delta', text: event.text });
          } else if (event.type === 'text_delta') {
            streamed += event.text;
            onEvent({ type: 'text_delta', text: event.text });
          }
        },
      });
      controller.signal.throwIfAborted();
      return withImmediateTransaction(db, () => {
        assertContinuationPolicy();
        const answer = response.text || streamed;
        const message = insertMessage({
          threadId,
          role: 'assistant',
          content: answer,
          thought: response.thought || streamedThought || null,
          ...prepared?.citations(answer),
          meta: {
            execution: response.execution,
            usage: response.usage,
            replyTo: requestId,
            sources: prepared?.sources,
            ...(prepared?.webSearchQueries?.length
              ? { webSearchQueries: prepared.webSearchQueries }
              : {}),
          },
        });
        db.prepare(
          'UPDATE chat_threads SET model_id=?,reasoning_level=?,locked=?,scope=? WHERE id=?',
        ).run(
          response.execution.modelId,
          response.execution.reasoningLevel ?? input.reasoningLevel ?? null,
          thread.kind === 'selection_query' ? 1 : 0,
          input.scope ?? thread.scope,
          threadId,
        );
        return message;
      });
    })()
      .catch((error: unknown) => {
        if (
          !duplicateUser &&
          error instanceof ModelServiceError &&
          error.code === 'SUBMISSION_CONFLICT'
        ) {
          withImmediateTransaction(db, () => {
            db.prepare(
              "DELETE FROM chat_messages WHERE thread_id=? AND request_id=? AND role='user'",
            ).run(threadId, requestId);
          });
        }
        throw error;
      })
      .finally(() => {
        active.delete(threadId);
        signal?.removeEventListener('abort', abort);
        inflight.delete(requestId);
      });
    inflight.set(requestId, { fingerprint, promise });
    return promise;
  }

  function saveInsight(
    threadId: string,
    messageId: string,
    editedBody?: string,
  ): SaveInsightResponse {
    return withImmediateTransaction(db, () => {
      const thread = requireThread(threadId);
      if (!thread.book_id || thread.kind !== 'reflective_dialogue')
        invalid('只有体悟对话可以保存体悟卡。');
      const message = db
        .prepare(
          'SELECT id,thread_id,role,content FROM chat_messages WHERE id=?',
        )
        .get(messageId) as
        | { id: string; thread_id: string; role: string; content: string }
        | undefined;
      if (!message || message.thread_id !== threadId || message.role !== 'user')
        invalid('只能保存当前会话中自己的发言。');
      const body = editedBody === undefined ? message.content : editedBody;
      if (!body.trim()) invalid('体悟卡正文不能为空。');
      const trace = thread.opening_trace_json
        ? (JSON.parse(thread.opening_trace_json) as ReflectiveOpeningTrace)
        : null;
      let anchor: NoteAnchor = { kind: 'book' };
      if (trace?.anchorKind === 'chapter' && trace.chapterId) {
        anchor = { kind: 'chapter', chapterId: trace.chapterId };
      } else if (
        trace?.anchorKind === 'quote' &&
        trace.physicalPage &&
        trace.layerType &&
        trace.quote &&
        trace.startOffset !== null &&
        trace.startOffset !== undefined
      ) {
        let startOffset = trace.startOffset;
        if (trace.source === 'pause_point') {
          const layer = db
            .prepare(
              'SELECT canonical_text FROM book_pages WHERE book_id=? AND physical_page=? AND layer_type=?',
            )
            .get(thread.book_id, trace.physicalPage, trace.layerType);
          if (typeof layer?.canonical_text === 'string') {
            const map = buildCanonicalTextMap(layer.canonical_text);
            startOffset =
              map.rawToCanonical[startOffset] ?? map.canonical.length;
          }
        }
        const quote = canonicalizeAnchorText(trace.quote);
        const endOffset =
          trace.source === 'pause_point'
            ? startOffset + quote.length
            : (trace.endOffset ?? startOffset + quote.length);
        anchor = {
          kind: 'quote',
          physicalPage: trace.physicalPage,
          printedPage: trace.printedPage ?? String(trace.physicalPage),
          layerType: trace.layerType,
          startOffset,
          endOffset,
          quote,
          contextBefore: trace.contextBefore ?? '',
          contextAfter: trace.contextAfter ?? '',
        };
      }
      const note = notes.saveInsightInTx(thread.book_id, body, anchor);
      return { note };
    });
  }

  return {
    createThread: (input: CreateChatThreadRequest) =>
      withImmediateTransaction(db, () => insertThreadInTx(input)),
    openReflectiveDialogue: (bookId: string, chapterId?: string) =>
      withImmediateTransaction(db, () =>
        openReflectiveDialogueInTx(bookId, chapterId),
      ),
    listThreads,
    getThread,
    getMessages,
    deleteThread,
    selectionQuery,
    forkFreeChat,
    sendMessage: (
      threadId: string,
      input: SendChatMessageRequest,
      onEvent: (event: ChatStreamEvent) => void,
      signal?: AbortSignal,
    ) => dispatch(threadId, input, onEvent, signal),
    cancel,
    saveInsight,
    shutdown() {
      for (const item of active.values())
        item.controller.abort(
          new DOMException('Chat service stopped.', 'AbortError'),
        );
    },
  };
}

export type ChatService = ReturnType<typeof createChatService>;
