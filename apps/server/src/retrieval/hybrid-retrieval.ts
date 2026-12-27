import type { DatabaseSync } from 'node:sqlite';
import {
  buildFtsMatchQuery,
  fuseReciprocalRank,
  type Clock,
  type TextLayerType,
} from '@qiandu/shared';
import { createLocalIndex, installNoteIndex } from './local-index.ts';
import type { EmbeddingService } from './embedding-index.ts';
import { invalid } from './service-config.ts';

interface SearchOptions {
  bookId?: string;
  limit?: number;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  extraLexicalTerms?: readonly string[];
}
interface Location {
  rank: number;
  id: string;
  bookId: string;
  chapterId: string | null;
  physicalPage: number | null;
  printedPage: string | null;
}
export interface BookHit extends Location {
  physicalPage: number;
  printedPage: string;
  layerType: TextLayerType;
  startOffset: number;
  endOffset: number;
  text: string;
}
export interface NoteHit extends Location {
  body: string;
  quote: string | null;
}

function createLexicalSearch(db: DatabaseSync) {
  function validateSearch(query: string, options: SearchOptions) {
    if (
      query.length > 2048 ||
      (options.limit !== undefined &&
        (!Number.isInteger(options.limit) ||
          options.limit < 1 ||
          options.limit > 100))
    )
      invalid();
  }
  function lexical<T extends Location>(
    query: string,
    kind: 'books' | 'notes' | 'local',
    options: SearchOptions,
    ids?: string[],
    allLocal = false,
  ): T[] {
    validateSearch(query, options);
    if (!query.trim()) return [];
    const books = kind === 'books';
    const table = books ? 'book_chunks_fts' : 'notes_fts';
    const source = books ? 'book_chunks' : 'notes';
    const id = books ? 'chunk_id' : 'note_id';
    const limit = kind === 'local' && allLocal ? -1 : (options.limit ?? 20);
    const scope = options.bookId ?? null;
    const hits = new Map<string, T>();
    for (const bodyOnly of kind === 'notes' ? [false, true] : [false]) {
      const { matchExpr, fallbackLikeTerms } = bodyOnly
        ? buildFtsMatchQuery(query, { column: 'body_tokens' })
        : buildFtsMatchQuery(query);
      const fields = books
        ? 'item.text,item.start_offset AS startOffset,item.end_offset AS endOffset,item.layer_type AS layerType'
        : `item.body,${bodyOnly ? 'NULL' : 'item.quote'} AS quote`;
      const page = bodyOnly
        ? 'NULL AS physicalPage,NULL AS printedPage'
        : 'item.physical_page AS physicalPage,item.printed_page AS printedPage';
      const select = `SELECT item.id,item.book_id AS bookId,item.chapter_id AS chapterId,${page},${fields}`;
      const filter = `JOIN books b ON b.id=item.book_id WHERE b.deleted_at IS NULL AND (? IS NULL OR b.id=?)
        ${books ? "AND b.import_status='readable'" : 'AND item.deleted_at IS NULL'}
        ${kind === 'local' ? '' : `AND b.allow_outbound_content=${bodyOnly ? 0 : 1}`}`;
      if (ids?.length) {
        const rows = db
          .prepare(
            `${select},0 AS rank FROM ${source} item ${filter} AND item.id IN (${ids.map(() => '?').join(',')})`,
          )
          .all(scope, scope, ...ids);
        for (const row of rows) hits.set(String(row.id), row as unknown as T);
      }
      if (matchExpr && !ids) {
        const rows = db
          .prepare(
            `${select},rank FROM ${table} JOIN ${source} item ON item.id=${table}.${id}
          ${filter} AND ${table} MATCH ? ORDER BY rank,item.id LIMIT ?`,
          )
          .all(scope, scope, matchExpr, limit);
        for (const row of rows) hits.set(String(row.id), row as unknown as T);
      }
      const content = books
        ? 'item.text'
        : bodyOnly
          ? 'item.body'
          : "item.body || coalesce(item.quote,'')";
      for (const term of ids ? [] : fallbackLikeTerms) {
        const rows = db
          .prepare(
            `${select},0 AS rank FROM ${source} item ${filter} AND instr(${content},?)>0 ORDER BY item.id LIMIT ?`,
          )
          .all(scope, scope, term, limit);
        for (const row of rows)
          if (!hits.has(String(row.id)))
            hits.set(String(row.id), row as unknown as T);
      }
    }
    return [...hits.values()]
      .sort((left, right) => left.rank - right.rank)
      .slice(0, limit === -1 ? undefined : limit);
  }
  return { lexical, validateSearch };
}

export function searchLocalNotes(
  db: DatabaseSync,
  query: string,
  options: SearchOptions = {},
  all = false,
) {
  return createLexicalSearch(db).lexical<NoteHit>(
    query,
    'local',
    options,
    undefined,
    all,
  );
}

export function createHybridRetrievalService(
  db: DatabaseSync,
  clock: Clock,
  embedding?: EmbeddingService,
) {
  const local = createLocalIndex(db, clock);
  installNoteIndex(db);
  const { lexical, validateSearch } = createLexicalSearch(db);
  function enabled(notes: boolean) {
    const policy = db
      .prepare(
        'SELECT ai_enabled,allow_ai_read_notes FROM runtime_settings WHERE id=1',
      )
      .get();
    return (
      policy?.ai_enabled === 1 && (!notes || policy.allow_ai_read_notes === 1)
    );
  }
  async function search<T extends Location>(
    query: string,
    kind: 'books' | 'notes',
    options: SearchOptions,
  ): Promise<T[]> {
    validateSearch(query, options);
    if (
      !query.trim() ||
      !enabled(kind === 'notes') ||
      options.signal?.aborted ||
      options.isCurrent?.() === false
    )
      return [];
    if (kind === 'books' && local.ensureBooks(options.bookId))
      embedding?.refreshPages();
    const ranked =
      (await embedding?.rank(
        query,
        kind === 'books' ? 'chunk' : 'note',
        options.bookId,
        options,
      )) ?? [];
    if (
      !enabled(kind === 'notes') ||
      options.signal?.aborted ||
      options.isCurrent?.() === false
    )
      return [];
    const fullOptions = { ...options, limit: 100 };
    const lexicalMap = new Map<string, T>();
    const addLexicalHits = (rows: T[]) => {
      for (const row of rows) {
        const existing = lexicalMap.get(row.id);
        if (!existing || row.rank < existing.rank) {
          lexicalMap.set(row.id, row);
        }
      }
    };
    addLexicalHits(lexical<T>(query, kind, fullOptions));
    const extraTerms = [
      ...new Set(
        (options.extraLexicalTerms ?? [])
          .map((term) => term.trim())
          .filter(
            (term) =>
              term.length > 0 && term.length <= 2048 && term !== query.trim(),
          ),
      ),
    ];
    for (const term of extraTerms) {
      addLexicalHits(lexical<T>(term, kind, fullOptions));
    }
    const lexicalHits = [...lexicalMap.values()]
      .sort((left, right) => left.rank - right.rank)
      .slice(0, fullOptions.limit);
    const eligible = new Map(
      (ranked.length
        ? lexical<T>(
            query,
            kind,
            fullOptions,
            ranked.map((item) => item.id),
          )
        : []
      ).map((item) => [item.id, item]),
    );
    const semanticHits = ranked.flatMap((row) =>
      eligible.has(row.id) ? [eligible.get(row.id)!] : [],
    );
    return fuseReciprocalRank([lexicalHits, semanticHits])
      .slice(0, options.limit ?? 20)
      .map((row) => row.item);
  }
  return {
    indexBook(bookId: string) {
      local.indexBook(bookId);
      embedding?.refreshPages();
    },
    searchLocalNotes(query: string, options: SearchOptions = {}) {
      return searchLocalNotes(db, query, options);
    },
    async searchNotes(query: string, options: SearchOptions = {}) {
      return search<NoteHit>(query, 'notes', options);
    },
    async searchBooks(query: string, options: SearchOptions = {}) {
      return search<BookHit>(query, 'books', options);
    },
  };
}
export type HybridRetrievalService = ReturnType<
  typeof createHybridRetrievalService
>;
