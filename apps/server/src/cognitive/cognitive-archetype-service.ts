import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  COGNITIVE_ARCHETYPES,
  type Clock,
  type CognitiveArchetype,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { loadChapterPages } from '../library/chapter-pages.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import {
  buildArchetypeInferencePrompt,
  parseArchetypeInferenceOutput,
} from './archetype-prompt.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';

const ARCHETYPE_INFERENCE_MAX_PAGES = 3;
const ARCHETYPE_INFERENCE_MAX_CHARS = 12_000;
const ARCHETYPE_INFERENCE_TIMEOUT_MS = 15_000;

interface ArchetypeBookRow {
  readonly id: string;
  readonly title: string;
  readonly reading_mode: string;
  readonly cognitive_archetype: CognitiveArchetype;
  readonly archetype_confirmed: number;
}

function isCognitiveArchetype(value: unknown): value is CognitiveArchetype {
  return (
    typeof value === 'string' &&
    (COGNITIVE_ARCHETYPES as readonly string[]).includes(value)
  );
}

function sanitizeErrorSummary(error: unknown): string {
  if (error instanceof ModelServiceError) {
    return error.upstreamCode ?? error.reason ?? error.code;
  }
  if (error instanceof Error || error instanceof DOMException) {
    return error.name || 'UNKNOWN_ERROR';
  }
  return 'UNKNOWN_ERROR';
}

interface CognitiveArchetypeServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly gateway: ModelGatewayService;
  readonly appRoot: string;
  readonly promptsDir?: string;
  readonly timeoutMs?: number;
  readonly logger?: { readonly warn: (message: string) => void };
}

export function createCognitiveArchetypeService(
  options: CognitiveArchetypeServiceOptions,
) {
  const { db, clock, gateway, appRoot, promptsDir, logger } = options;
  const timeoutMs = options.timeoutMs ?? ARCHETYPE_INFERENCE_TIMEOUT_MS;
  const gate = createCognitiveAiGate(db);
  const controllers = new Set<AbortController>();
  const inFlight = new Map<string, Promise<CognitiveArchetype>>();
  let closing = false;

  function readBookRow(bookId: string): ArchetypeBookRow | undefined {
    return db
      .prepare(
        `SELECT id, title, reading_mode, cognitive_archetype, archetype_confirmed
         FROM books
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(bookId) as ArchetypeBookRow | undefined;
  }

  function warnFallback(reason: string): void {
    logger?.warn(`认知体裁自动识别降级为通用社科：${reason}`);
  }

  function hasEligibleFastModel(bookId: string): boolean {
    try {
      gate.assertBookAiAllowed(bookId);
      gateway.resolver.resolveModelForTask({ taskType: 'parse' });
      return true;
    } catch (error) {
      if (error instanceof ModelServiceError) {
        return false;
      }
      throw error;
    }
  }

  async function runInference(
    book: ArchetypeBookRow,
  ): Promise<CognitiveArchetype> {
    if (closing || !hasEligibleFastModel(book.id)) {
      return book.cognitive_archetype;
    }
    const chapters = (
      db
        .prepare(
          `SELECT title FROM book_chapters WHERE book_id = ? ORDER BY chapter_index ASC`,
        )
        .all(book.id) as Array<{ readonly title: string }>
    ).map((row) => String(row.title));
    const openingPagesText = loadChapterPages(
      db,
      book.id,
      1,
      ARCHETYPE_INFERENCE_MAX_PAGES,
    )
      .map((page) => page.canonicalText)
      .join('\n')
      .slice(0, ARCHETYPE_INFERENCE_MAX_CHARS);

    const prompt = buildArchetypeInferencePrompt(
      appRoot,
      {
        title: book.title,
        chapters,
        openingPagesText,
      },
      promptsDir,
    );

    const controller = new AbortController();
    controllers.add(controller);
    try {
      gate.assertBookAiAllowed(book.id);
      const response = await gateway.invoke(
        {
          bookId: book.id,
          taskType: 'parse',
          requestId: `archetype_${randomUUID()}`,
          messages: [{ role: 'user', content: prompt }],
        },
        {
          signal: controller.signal,
          timeoutMs,
          singleAttempt: true,
          subTask: 'infer_archetype',
        },
      );
      if (closing) {
        return readBookRow(book.id)?.cognitive_archetype ?? 'general';
      }
      const parsed = parseArchetypeInferenceOutput(response.text);
      if (
        !parsed.ok ||
        !isCognitiveArchetype(parsed.value.cognitiveArchetype)
      ) {
        warnFallback('INVALID_OUTPUT');
        return readBookRow(book.id)?.cognitive_archetype ?? 'general';
      }
      const inferred = parsed.value.cognitiveArchetype;
      return withImmediateTransaction(db, () => {
        const result = db
          .prepare(
            `UPDATE books
             SET cognitive_archetype = ?, updated_at = ?
             WHERE id = ? AND deleted_at IS NULL AND reading_mode = 'cognitive' AND archetype_confirmed = 0`,
          )
          .run(inferred, clock.toIsoString(), book.id);
        if (result.changes > 0) {
          return inferred;
        }
        return readBookRow(book.id)?.cognitive_archetype ?? 'general';
      });
    } catch (error) {
      if (!closing) {
        warnFallback(sanitizeErrorSummary(error));
      }
      return readBookRow(book.id)?.cognitive_archetype ?? 'general';
    } finally {
      controllers.delete(controller);
    }
  }

  function inferBookArchetypeIfNeeded(
    bookId: string,
  ): Promise<CognitiveArchetype> {
    if (closing) {
      return Promise.resolve(
        readBookRow(bookId)?.cognitive_archetype ?? 'general',
      );
    }
    const existing = inFlight.get(bookId);
    if (existing) return existing;

    const book = readBookRow(bookId);
    if (
      !book ||
      book.reading_mode !== 'cognitive' ||
      book.archetype_confirmed === 1
    ) {
      return Promise.resolve(book?.cognitive_archetype ?? 'general');
    }

    const promise = runInference(book).finally(() => {
      if (inFlight.get(bookId) === promise) {
        inFlight.delete(bookId);
      }
    });
    inFlight.set(bookId, promise);
    return promise;
  }

  function scheduleInference(bookId: string): void {
    void inferBookArchetypeIfNeeded(bookId);
  }

  async function waitForBook(bookId: string): Promise<void> {
    const pending = inFlight.get(bookId);
    if (pending) {
      await pending;
    }
  }

  async function shutdown(): Promise<void> {
    closing = true;
    for (const controller of controllers) {
      controller.abort();
    }
    await Promise.allSettled([...inFlight.values()]);
  }

  return {
    inferBookArchetypeIfNeeded,
    scheduleInference,
    waitForBook,
    shutdown,
  };
}

export type CognitiveArchetypeService = ReturnType<
  typeof createCognitiveArchetypeService
>;
