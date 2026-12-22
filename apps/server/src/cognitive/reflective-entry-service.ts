import { randomUUID } from 'node:crypto';
import {
  inferReflectiveSubGenreFromText,
  REFLECTIVE_SUB_GENRES,
  REFLECTIVE_SUB_GENRE_GUARDRAILS,
  parseStructuredModelOutput,
  type ReflectiveSubGenre,
  type ReflectiveEntryCardRecord,
  type InferSubGenreResponse,
  type BookSummary,
} from '@qiandu/shared';
import type { PrepRuntime } from './prep-pipeline.ts';
import type { BookService } from '../library/book-service.ts';
import { withImmediateTransaction } from '../db/database.ts';
import { loadChapterPages } from '../library/chapter-pages.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { ModelServiceError } from '../models/errors.ts';
import { schema } from './prep-schemas.ts';
import { loadPromptTemplate, type PromptId } from './prompt-registry.ts';

const genreSchema = schema((root) =>
  root.get('subGenre').choice(...REFLECTIVE_SUB_GENRES),
);
const factsSchema = schema((root) =>
  root.get('facts').list((fact) => fact.text()),
);

export function createReflectiveEntryService(
  runtime: PrepRuntime & { books: BookService },
) {
  const { db, books, gateway, clock, appRoot, promptsDir } = runtime;
  const gate = createCognitiveAiGate(db);
  const pending = new Map<
    string,
    { token: string; promise: Promise<ReflectiveEntryCardRecord | null> }
  >();
  const controllers = new Set<AbortController>();
  function context(book: BookSummary) {
    return {
      title: book.title,
      chapterTitles: books
        .getBookChapters(book.id)
        .map((chapter) => chapter.title),
      openingPagesText: loadChapterPages(db, book.id, 1, 5)
        .map((page) => page.canonicalText)
        .join('\n')
        .slice(0, 18000),
    };
  }
  function fastModel(bookId: string) {
    try {
      gate.assertBookAiAllowed(bookId);
      return gateway.resolver.resolveModelForTask({ taskType: 'parse' }).model;
    } catch (error) {
      if (error instanceof ModelServiceError) return null;
      throw error;
    }
  }
  async function invoke(
    promptId: PromptId,
    bookId: string,
    input: unknown,
    onSend?: () => void,
  ) {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      gate.assertBookAiAllowed(bookId);
      return await gateway.invoke(
        {
          bookId,
          taskType: 'parse',
          requestId: `reflective_${randomUUID()}`,
          messages: [
            {
              role: 'user',
              content: `${loadPromptTemplate(appRoot, promptId, promptsDir)}\n\n${JSON.stringify(input)}`,
            },
          ],
        },
        {
          signal: controller.signal,
          timeoutMs: 15000,
          singleAttempt: true,
          onSend,
        },
      );
    } finally {
      controllers.delete(controller);
    }
  }
  async function infer(bookId: string): Promise<InferSubGenreResponse> {
    const book = books.getBook(bookId);
    const input = context(book);
    const result: InferSubGenreResponse = {
      bookId,
      subGenre: inferReflectiveSubGenreFromText(input),
      source: 'rules',
    };
    if (result.subGenre !== 'undecided' || !fastModel(bookId)) return result;
    try {
      const response = await invoke(
        'reflective-infer-sub-genre',
        bookId,
        input,
      );
      const parsed = parseStructuredModelOutput(response.text, genreSchema);
      books.getBook(bookId);
      if (parsed.ok && fastModel(bookId))
        return { ...result, subGenre: parsed.value, source: 'model' };
    } catch (error) {
      if (!(error instanceof ModelServiceError)) throw error;
    }
    return result;
  }
  function read(bookId: string) {
    return db
      .prepare(
        `SELECT sub_genre,reading_mode,entry_card_cache_json,entry_card_dismissed FROM books WHERE id=? AND deleted_at IS NULL`,
      )
      .get(bookId);
  }
  function record(
    book: BookSummary,
    facts: readonly string[],
    dismissed: boolean,
    cached: boolean,
    generatedAt: string | null,
  ): ReflectiveEntryCardRecord {
    return {
      bookId: book.id,
      subGenre: book.subGenre,
      facts,
      readingGoal: book.readingGoal,
      chapterCount: books.getBookChapters(book.id).length,
      pageCount: book.pageCount,
      dismissed,
      cached,
      generatedAt,
    };
  }
  async function entryCard(
    bookId: string,
    generate: boolean,
  ): Promise<ReflectiveEntryCardRecord | null> {
    const book = books.getBook(bookId);
    if (book.readingMode !== 'reflective') return null;
    const row = read(bookId)!;
    if (row.entry_card_dismissed) return record(book, [], true, true, null);
    const cache = row.entry_card_cache_json
      ? JSON.parse(String(row.entry_card_cache_json))
      : null;
    if (book.subGenre === 'literature' || book.subGenre === 'undecided') {
      const textLayerPages = Number(
        db
          .prepare(
            `SELECT count(DISTINCT physical_page) AS count FROM book_pages WHERE book_id=? AND physical_page<=? AND char_count>0`,
          )
          .get(bookId, book.pageCount)?.count,
      );
      const documentFacts =
        book.importStatus === 'readable' &&
        book.pageCount > 0 &&
        textLayerPages > 0
          ? { physicalPages: book.pageCount, textLayerPages }
          : null;
      const safeCache = JSON.stringify({
        subGenre: book.subGenre,
        documentFacts,
      });
      if (generate && row.entry_card_cache_json !== safeCache)
        db.prepare(
          'UPDATE books SET entry_card_cache_json=? WHERE id=? AND deleted_at IS NULL AND sub_genre=? AND entry_card_dismissed=0',
        ).run(safeCache, bookId, book.subGenre);
      return documentFacts
        ? {
            ...record(
              book,
              [],
              false,
              row.entry_card_cache_json === safeCache,
              null,
            ),
            documentFacts,
          }
        : null;
    }
    if (cache?.subGenre === book.subGenre && Array.isArray(cache.facts))
      return record(book, cache.facts, false, true, cache.generatedAt);
    if (!generate) return null;
    const current = pending.get(bookId);
    if (current && cache?.token === current.token) return current.promise;
    if (cache?.subGenre === book.subGenre && cache.attempted === true)
      return null;
    if (!fastModel(bookId)) return null;
    const token = randomUUID();
    const marker = JSON.stringify({ subGenre: book.subGenre, token });
    const attempted = JSON.stringify({
      subGenre: book.subGenre,
      token,
      attempted: true,
    });
    withImmediateTransaction(db, () =>
      db
        .prepare(
          `UPDATE books SET entry_card_cache_json=? WHERE id=? AND deleted_at IS NULL AND sub_genre=? AND entry_card_dismissed=0`,
        )
        .run(marker, bookId, book.subGenre),
    );
    const promise = (async () => {
      try {
        const response = await invoke(
          'reflective-entry-card',
          bookId,
          {
            ...context(book),
            subGenre: book.subGenre,
            guardrails:
              REFLECTIVE_SUB_GENRE_GUARDRAILS[book.subGenre].entryCard,
          },
          () => {
            const dispatched = db
              .prepare(
                `UPDATE books SET entry_card_cache_json=? WHERE id=? AND entry_card_cache_json=? AND entry_card_dismissed=0 AND reading_mode='reflective' AND deleted_at IS NULL`,
              )
              .run(attempted, bookId, marker);
            if (!dispatched.changes)
              throw new ModelServiceError({
                statusCode: 409,
                code: 'SUBMISSION_CONFLICT',
                category: 'network',
                message: '进入卡请求已失效。',
              });
          },
        );
        const parsed = parseStructuredModelOutput(response.text, factsSchema);
        if (
          !parsed.ok ||
          parsed.value.length < 2 ||
          parsed.value.length > 3 ||
          parsed.value.some((fact) => !fact.trim() || fact.length > 400)
        )
          return null;
        return withImmediateTransaction(db, () => {
          const latest = read(bookId);
          if (
            !latest ||
            latest.entry_card_cache_json !== attempted ||
            latest.entry_card_dismissed ||
            latest.reading_mode !== 'reflective' ||
            !fastModel(bookId)
          )
            return null;
          const generatedAt = clock.toIsoString();
          const card = record(
            books.getBook(bookId),
            parsed.value,
            false,
            false,
            generatedAt,
          );
          db.prepare(`UPDATE books SET entry_card_cache_json=? WHERE id=?`).run(
            JSON.stringify(card),
            bookId,
          );
          return card;
        });
      } catch (error) {
        if (error instanceof ModelServiceError) return null;
        throw error;
      } finally {
        db.prepare(
          `UPDATE books SET entry_card_cache_json=NULL WHERE id=? AND entry_card_cache_json=?`,
        ).run(bookId, marker);
        if (pending.get(bookId)?.token === token) pending.delete(bookId);
      }
    })();
    pending.set(bookId, { token, promise });
    return promise;
  }
  function dismiss(bookId: string, subGenre: ReflectiveSubGenre) {
    return withImmediateTransaction(db, () => {
      const book = books.getBook(bookId);
      if (book.subGenre !== subGenre)
        throw new ModelServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: '子体裁已改变，请重新读取进入卡。',
        });
      db.prepare(
        `UPDATE books SET entry_card_dismissed=1 WHERE id=? AND deleted_at IS NULL`,
      ).run(bookId);
      return record(book, [], true, true, null);
    });
  }
  async function shutdown() {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(
      [...pending.values()].map((value) => value.promise),
    );
  }
  return { infer, entryCard, dismiss, shutdown };
}
export type ReflectiveEntryService = ReturnType<
  typeof createReflectiveEntryService
>;
