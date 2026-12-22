import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from '@qiandu/shared';
import { openDatabase } from '../src/db/database.ts';
import { DEFAULT_MIGRATIONS } from '../src/db/migrations.ts';
import { initializeDataDir } from '../src/storage/data-dir.ts';

const scenarios = [
  {
    id: 'independent',
    content: 'Archived message',
    hash: '26a3d3f55f5232c4dae47960188b8267e7d1bf8b82dbe3f9fae9afbfa5da234f',
  },
  {
    id: 'shared',
    content: 'Shared question',
    hash: '196d923f4d9910a80922d4292acbb054d5ec9b42f2237224ac37278ae5783e22',
  },
  {
    id: 'interrupted',
    content: 'Interrupted turn',
    hash: '0eb8a22fb352cb6947d10be87ffaef456b970c57f754fb3aee1749d08cdb034f',
  },
];

export function historicalLibrary(version: 8 | 9) {
  const root = mkdtempSync(join(tmpdir(), `qiandu-v${version}-`));
  const clock = createManualClock('2026-01-01T00:00:00Z');
  const now = clock.toIsoString();
  const dataDir = initializeDataDir(root);
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.filter(
        (migration) => migration.version <= version,
      ),
    });
    const { db } = previous;
    try {
      if (previous.schemaVersion !== version)
        throw new Error(`Missing migration ${version}`);
      db.exec('UPDATE runtime_settings SET ai_enabled=1 WHERE id=1');
      db.prepare(
        `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
        VALUES ('archive','synthetic','Archive','archive.pdf',1,'books/archive.pdf','reflective',1,1,'readable',?,?)`,
      ).run(now, now);
      const usage =
        db.prepare(`INSERT INTO model_usage_logs (id,request_id,provider_id,model_id,task_type,status,latency_ms,input_tokens,output_tokens,created_at)
        VALUES (?,?, 'loop','archive-model','chat',?,1,?,?,?)`);
      const replays = scenarios
        .slice(0, version === 8 ? 1 : 3)
        .map(({ id, content, hash }) => {
          const request = {
            requestId: id,
            taskType: 'chat',
            model: 'archive-model',
            messages: [{ role: 'user', content }],
          };
          const response = {
            requestId: id,
            text: `Synthetic answer for ${id}`,
            thought: '',
            latencyMs: 1,
            idempotentReplay: false,
            usage: {
              inputTokens: 5,
              outputTokens: 2,
              cacheHitTokens: 0,
              cacheWriteTokens: 0,
              usageEstimated: false,
            },
            execution: {
              providerId: 'loop',
              providerName: 'Loopback',
              modelId: 'archive-model',
              catalogModelId: 'local',
              protocol: 'openai-chat',
              fallbackUsed: false,
            },
          };
          if (id === 'shared') usage.run('first', id, 'failed', 0, 0, now);
          usage.run(id, id, 'succeeded', 5, 2, now);
          db.prepare(
            'INSERT INTO gateway_idempotency (request_id,payload_hash,response_json,created_at) VALUES (?,?,?,?)',
          ).run(id, hash, JSON.stringify(response), now);
          if (id !== 'independent') {
            db.prepare(
              `INSERT INTO chat_threads (id,kind,book_id,title,scope,created_at,updated_at) VALUES (?,'free_chat','archive','Synthetic','book',?,?)`,
            ).run(id, now, now);
            const message = db.prepare(
              `INSERT INTO chat_messages (id,thread_id,role,content,request_id,model_meta_json,created_at) VALUES (?,?,?,?,?,?,?)`,
            );
            message.run(`${id}-user`, id, 'user', content, id, null, now);
            if (id === 'shared')
              message.run(
                'assistant',
                id,
                'assistant',
                response.text,
                null,
                JSON.stringify({
                  execution: response.execution,
                  usage: response.usage,
                  replyTo: id,
                }),
                now,
              );
          }
          return { request, response };
        });
      usage.run('canceled', 'canceled', 'canceled', 0, 0, now);
      const logs = db
        .prepare('SELECT * FROM model_usage_logs ORDER BY id')
        .all();
      return { root, clock, replays, logs, [Symbol.dispose]: dispose };
    } finally {
      previous.close();
    }
  } catch (error) {
    dispose();
    throw error;
  }
}
