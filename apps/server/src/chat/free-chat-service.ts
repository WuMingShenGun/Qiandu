import type { DatabaseSync } from 'node:sqlite';
import {
  buildBookReadHashUrl,
  type ChatThreadRecord,
  type JumpCard,
  type SendChatMessageRequest,
  type WebSourceCitation,
} from '@qiandu/shared';
import { createCognitiveAiGate } from '../cognitive/cognitive-ai-gate.ts';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import { ModelServiceError } from '../models/errors.ts';
import type {
  HybridRetrievalService,
  BookHit,
  NoteHit,
} from '../retrieval/hybrid-retrieval.ts';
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

  async function prepare(
    thread: ChatThreadRecord,
    input: SendChatMessageRequest,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    assertPolicy(input.requestId);
    const bookId =
      (input.scope ?? thread.scope) === 'book'
        ? (thread.bookId ?? undefined)
        : undefined;
    const query = Array.from(input.content.trim()).slice(0, 128).join('');
    const options = { bookId, limit: 6, signal };
    const [books, notes, pages] = await Promise.all([
      !bookId || authorized(bookId)
        ? retrieval.searchBooks(query, options)
        : Array<BookHit>(),
      input.useNoteSearch && allowNotes()
        ? retrieval.searchNotes(query, options)
        : [],
      input.useWebSearch && web ? web.search(query, 4, signal) : [],
    ]);
    signal.throwIfAborted();
    const page = input.physicalPage ?? thread.selectionContext?.physicalPage;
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
    const bookIds = new Set<string>();
    const noteIds = new Set<string>();
    const noteBookIds = new Set<string>();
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
    const history = db
      .prepare(
        'SELECT role,content,model_meta_json FROM chat_messages WHERE thread_id=? ORDER BY created_at,rowid',
      )
      .all(thread.id) as unknown as HistoryRow[];
    const conversation = history
      .filter((row) => {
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
        prior.bookIds.forEach((id) => bookIds.add(id));
        prior.noteIds.forEach((id) => noteIds.add(id));
        prior.noteBookIds?.forEach((id) => noteBookIds.add(id));
        return true;
      })
      .map(({ role, content }) => ({ role, content }));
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
      citations,
      messages: [
        { role: 'system' as const, content: lines.join('\n') },
        ...conversation,
      ],
    };
  }
  return { prepare, assertPolicy };
}
