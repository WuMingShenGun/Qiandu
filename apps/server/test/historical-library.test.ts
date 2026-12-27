import { expect, it } from 'vitest';
import { SOFT_DELETE_RETENTION_MS } from '@qiandu/shared';
import { LATEST_SCHEMA_VERSION } from '../src/db/migrations.ts';
import { createQianduServer } from '../src/http/server.ts';
import { historicalLibrary } from './historical-library.ts';

it.each([8, 9] as const)(
  'keeps v%s results and usage through upgrade, deletion and restart',
  async (version) => {
    using library = historicalLibrary(version);
    const { clock, root, logs, replays } = library;
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir: root,
      webDistDir: root,
      clock,
      purgeSweepIntervalMs: 0,
    });
    let url = '';
    const request = (path: string, method = 'GET', body?: unknown) =>
      fetch(`${url}/v1/${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const verify = async () => {
      const db = server.getDatabase()!.db;
      for (const replay of replays) {
        const result = await request('models/invoke', 'POST', replay.request);
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({
          ...replay.response,
          idempotentReplay: true,
        });
        expect(
          (
            await request('models/invoke', 'POST', {
              ...replay.request,
              temperature: 0.3,
            })
          ).status,
        ).toBe(409);
      }
      expect(
        db.prepare('SELECT * FROM model_usage_logs ORDER BY id').all(),
      ).toEqual(
        logs.map((row) => ({
          ...row,
          book_id: null,
          sub_task: null,
          error_detail_redacted: null,
        })),
      );
      expect(
        db.prepare('SELECT request_id FROM gateway_idempotency').all(),
      ).toHaveLength(version === 8 ? 1 : 3);
    };
    try {
      url = (await server.start()).url;
      expect(server.getDatabase()!.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(server.getDatabase()!.snapshotPaths).toHaveLength(
        version < LATEST_SCHEMA_VERSION ? 1 : 0,
      );
      await verify();
      if (version === 9) {
        expect(
          await (await request('chat/threads/shared')).json(),
        ).toMatchObject({
          messages: [
            { role: 'user' },
            { role: 'assistant', content: 'Synthetic answer for shared' },
          ],
        });
        expect(
          await (await request('chat/threads/interrupted')).json(),
        ).toMatchObject({ messages: [{ role: 'user' }] });
        expect((await request('chat/threads/shared', 'DELETE')).status).toBe(
          200,
        );
        await verify();
      }
      expect((await request('books/archive', 'DELETE')).status).toBe(200);
      clock.advanceBy(SOFT_DELETE_RETENTION_MS);
      expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['archive']);
      await verify();
      await server.stop();
      url = (await server.start()).url;
      expect(server.getDatabase()!.snapshotPaths).toHaveLength(0);
      expect((await request('books/archive')).status).toBe(404);
      expect(
        server.getDatabase()!.db.prepare('SELECT * FROM chat_messages').all(),
      ).toEqual([]);
      await verify();
    } finally {
      await server.stop();
    }
  },
);
