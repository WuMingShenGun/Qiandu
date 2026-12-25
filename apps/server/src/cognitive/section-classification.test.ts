import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reviewBookSections } from './section-classification.ts';

const appRoot = resolve(import.meta.dirname, '..', '..', '..', '..');

function setupDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE books (id TEXT PRIMARY KEY, allow_outbound_content INTEGER NOT NULL, deleted_at TEXT);',
  );
  db.prepare(
    "INSERT INTO books (id, allow_outbound_content, deleted_at) VALUES ('book-1', 1, NULL)",
  ).run();
  return db;
}

describe('reviewBookSections abort handling', () => {
  it('returns fallback ABORTED instead of partial applied results when signal aborts mid-batch', async () => {
    const db = setupDb();
    const controller = new AbortController();
    const chapters = Array.from({ length: 45 }, (_, index) => ({
      chapterIndex: index,
      title: `Chapter ${index + 1}`,
      level: 1,
      startPhysicalPage: index + 1,
      endPhysicalPage: index + 1,
      source: 'outline' as const,
    }));
    const pages = chapters.map((chapter) => ({
      physicalPage: chapter.startPhysicalPage,
      canonicalText: `Content for ${chapter.title}`,
    }));

    let calls = 0;
    const gateway = {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          controller.abort();
          return {
            text: JSON.stringify({
              sections: chapters.slice(0, 40).map((chapter) => ({
                chapterIndex: chapter.chapterIndex,
                kind: 'content',
                confidence: 0.9,
              })),
            }),
          };
        }
        throw new Error('Should not invoke a second batch after abort');
      },
    };

    const result = await reviewBookSections({
      db,
      gateway: gateway as unknown as Parameters<
        typeof reviewBookSections
      >[0]['gateway'],
      appRoot,
      bookId: 'book-1',
      bookTitle: 'Test Book',
      chapters,
      pages,
      ruleFields: new Map(),
      signal: controller.signal,
    });

    expect(calls).toBe(1);
    expect(result).toEqual({ status: 'fallback', reason: 'ABORTED' });
    db.close();
  });
});
