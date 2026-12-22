import type { DatabaseSync } from 'node:sqlite';
import { ModelServiceError } from '../models/errors.ts';

export function createCognitiveAiGate(db: DatabaseSync) {
  function assertBookAiAllowed(bookId: string, requestId?: string): void {
    if (
      db.prepare('SELECT ai_enabled FROM runtime_settings WHERE id=1').get()
        ?.ai_enabled !== 1
    ) {
      throw new ModelServiceError({
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        reason: 'ai_off',
        requestId,
        message: 'Global AI switch is disabled (ai_off).',
        canSwitchModel: false,
      });
    }
    const book = db
      .prepare(
        'SELECT allow_outbound_content FROM books WHERE id=? AND deleted_at IS NULL',
      )
      .get(bookId);
    if (!book)
      throw new ModelServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        requestId,
        category: 'network',
        message: 'Book not found.',
      });
    if (book.allow_outbound_content !== 1)
      throw new ModelServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        category: 'auth',
        reason: 'book_not_authorized',
        requestId,
        message: 'Book content is local only (book_not_authorized).',
      });
  }
  return { assertBookAiAllowed };
}
