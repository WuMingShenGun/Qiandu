import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildLocalSearchQueryPrompt,
  parseLocalSearchQueryOutput,
} from '../cognitive/wave3-prompts.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';

export const LOCAL_SEARCH_REWRITE_TIMEOUT_MS = 4_000;
const MAX_RECENT_TURN_MESSAGES = 8;
const MAX_TURN_CHARS = 240;
const MAX_CHAPTER_TITLES = 80;
const MAX_TITLE_CHARS = 120;
const MAX_QUERY_CHARS = 1000;

interface RewriteLocalSearchQueryInput {
  readonly db: DatabaseSync;
  readonly appRoot: string;
  readonly promptsDir?: string;
  readonly gateway?: Pick<ModelGatewayService, 'invoke'>;
  readonly requestId: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly userQuery: string;
  readonly recentTurns: readonly {
    readonly role: 'reader' | 'assistant';
    readonly content: string;
  }[];
  readonly chapterTitles: readonly string[];
  readonly topicTerms?: readonly string[];
  readonly signal?: AbortSignal;
}

interface RewriteLocalSearchQueryResult {
  readonly rewritten: boolean;
  readonly rewrittenQuery: string;
  readonly ftsTerms: readonly string[];
  readonly correctedHomophones: readonly {
    readonly from: string;
    readonly to: string;
  }[];
}

function truncateCodePoints(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

function fallbackResult(query: string): RewriteLocalSearchQueryResult {
  return {
    rewritten: false,
    rewrittenQuery: query,
    ftsTerms: [],
    correctedHomophones: [],
  };
}

function canInvokeRewrite(db: DatabaseSync, bookId?: string): boolean {
  const settings = db
    .prepare('SELECT ai_enabled FROM runtime_settings WHERE id = 1')
    .get() as { ai_enabled?: number } | undefined;
  if (settings?.ai_enabled !== 1) return false;
  if (!bookId) return true;
  const book = db
    .prepare(
      'SELECT 1 FROM books WHERE id = ? AND deleted_at IS NULL AND allow_outbound_content = 1',
    )
    .get(bookId);
  return Boolean(book);
}

/**
 * Rewrites a free-chat reader query prior to local hybrid retrieval:
 * resolves pronouns against recent turns and corrects voice-input homophone
 * typos toward book-specific standard terminology via `local-search-query.v1`.
 *
 * Strictly non-blocking: any timeout (> 4s), missing fast model, AI policy
 * disabled state, invalid JSON, upstream error, or abort silently falls back
 * to the original query.
 */
export async function rewriteLocalSearchQuery(
  input: RewriteLocalSearchQueryInput,
): Promise<RewriteLocalSearchQueryResult> {
  const trimmed = truncateCodePoints(
    input.userQuery.trim(),
    MAX_QUERY_CHARS,
  ).trim();
  if (!trimmed || !input.gateway || input.signal?.aborted) {
    return fallbackResult(trimmed);
  }
  if (!canInvokeRewrite(input.db, input.bookId)) {
    return fallbackResult(trimmed);
  }

  let prompt: string;
  try {
    prompt = buildLocalSearchQueryPrompt(
      input.appRoot,
      {
        bookTitle: truncateCodePoints(
          (input.bookTitle ?? '').trim() || '未指定书籍',
          MAX_TITLE_CHARS,
        ),
        userQuery: trimmed,
        recentTurns: input.recentTurns
          .slice(-MAX_RECENT_TURN_MESSAGES)
          .map((turn) => ({
            role: turn.role,
            content: truncateCodePoints(turn.content.trim(), MAX_TURN_CHARS),
          }))
          .filter((turn) => turn.content.length > 0),
        chapterTitles: input.chapterTitles
          .map((title) => truncateCodePoints(title.trim(), MAX_TITLE_CHARS))
          .filter((title) => title.length > 0)
          .slice(0, MAX_CHAPTER_TITLES),
        ...(input.topicTerms?.length
          ? { topicTerms: input.topicTerms.slice(0, 40) }
          : {}),
      },
      input.promptsDir,
    );
  } catch {
    return fallbackResult(trimmed);
  }

  const requestHash = createHash('sha256')
    .update(input.requestId)
    .digest('hex')
    .slice(0, 24);
  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort(
      input.signal?.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  };
  if (input.signal) {
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      controller.abort(
        new Error(
          `local-search-query timed out after ${LOCAL_SEARCH_REWRITE_TIMEOUT_MS}ms`,
        ),
      );
      resolve(null);
    }, LOCAL_SEARCH_REWRITE_TIMEOUT_MS);
  });

  try {
    const invokePromise = input.gateway
      .invoke(
        {
          requestId: `lsq:${requestHash}`,
          taskType: 'classify',
          ...(input.bookId ? { bookId: input.bookId } : {}),
          messages: [{ role: 'user', content: prompt }],
        },
        {
          lane: 'interactive',
          subTask: 'local_search_rewrite',
          timeoutMs: LOCAL_SEARCH_REWRITE_TIMEOUT_MS,
          singleAttempt: true,
          ephemeral: true,
          signal: controller.signal,
          onSend: () => {
            if (!canInvokeRewrite(input.db, input.bookId)) {
              throw new Error('local-search-query skipped by AI policy');
            }
          },
        },
      )
      .catch(() => null);

    const response = await Promise.race([invokePromise, timeoutPromise]);
    if (!response) return fallbackResult(trimmed);

    const parsed = parseLocalSearchQueryOutput(response.text);
    if (!parsed.ok) return fallbackResult(trimmed);

    return {
      rewritten: true,
      rewrittenQuery: parsed.value.rewrittenQuery || trimmed,
      ftsTerms: parsed.value.ftsTerms,
      correctedHomophones: parsed.value.correctedHomophones,
    };
  } catch {
    return fallbackResult(trimmed);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (input.signal) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }
}
