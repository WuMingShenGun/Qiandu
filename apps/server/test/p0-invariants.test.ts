import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  API_ROUTES,
  LIBRARY_API_ROUTES,
  MODEL_API_ROUTES,
  OCR_API_ROUTES,
  SOFT_DELETE_RETENTION_MS,
  buildAcpLoginCompleteRoute,
  buildAcpLoginStartRoute,
  buildAcpTestRoute,
  buildBookNotesRoute,
  buildBookOcrRoute,
  buildBookPdfRoute,
  buildBookRoute,
  createManualClock,
  type AcpLoginStartResponse,
  type AcpProviderResponse,
  type AcpTestResponse,
  type ApiErrorBody,
  type ProviderResponse,
  type ProviderTestResponse,
  type TestOcrConnectionResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { runArchitectureGate } from '../../../scripts/lib/architecture-gate.ts';
import { DatabaseDowngradeError, openDatabase } from '../src/db/database.ts';
import { DEFAULT_MIGRATIONS } from '../src/db/migrations.ts';
import {
  createQianduServer,
  type QianduServer,
  type ServerLogger,
} from '../src/http/server.ts';
import { initializeDataDir } from '../src/storage/data-dir.ts';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from './paddleocr-stub.ts';
import { buildValidPdfFixture } from './pdf-fixture.ts';

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const MOCK_ACP_CLI_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'mock-acp-cli.mjs',
);

const tempDirs: string[] = [];
const activeServers: QianduServer[] = [];
const activeHttpStubs: Server[] = [];
const activeOcrStubs: PaddleOcrStubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) {
    throw new Error('Expected Set-Cookie header on auth response.');
  }
  return setCookie.split(';')[0]!;
}

async function waitForJobTerminal(
  baseUrl: string,
  cookie: string,
  jobId: string,
  timeoutMs = 15_000,
): Promise<{ status: string; errorMessage: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      job: { status: string; errorMessage: string | null };
    };
    if (
      data.job.status === 'succeeded' ||
      data.job.status === 'failed' ||
      data.job.status === 'canceled'
    ) {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(
    `Timed out waiting for job ${jobId} to reach terminal state.`,
  );
}

afterEach(async () => {
  try {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) {
        try {
          await srv.stop();
        } catch {
          // Ensure remaining cleanup still runs.
        }
      }
    }
  } finally {
    try {
      while (activeOcrStubs.length > 0) {
        const stub = activeOcrStubs.pop();
        if (stub) {
          try {
            await stub.close();
          } catch {
            // Continue cleanup.
          }
        }
      }
    } finally {
      try {
        while (activeHttpStubs.length > 0) {
          const stub = activeHttpStubs.pop();
          if (stub) {
            try {
              stub.closeAllConnections();
              await new Promise<void>((resolveClose) =>
                stub.close(() => resolveClose()),
              );
            } catch {
              // Continue cleanup.
            }
          }
        }
      } finally {
        while (tempDirs.length > 0) {
          const dir = tempDirs.pop();
          if (dir) {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {
              // Ignore temp dir cleanup race.
            }
          }
        }
      }
    }
  }
});

describe('P0 Exit-Gate Invariants (Appendix D.2 / D.3)', () => {
  it('passes static architecture & OSS hygiene gate across all rules with zero violations', () => {
    const result = runArchitectureGate(REPO_ROOT);

    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedFiles).toBeGreaterThan(100);
  }, 30_000);

  it('guarantees zero plaintext secret leakage across HTTP responses, error payloads, server logs, and SQLite tables', async () => {
    const workDir = makeTempDir('qiandu-inv-secrets-');
    const masterKeyHex =
      'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
    // Use an opaque non-sk- API key so catalogService.createProvider() auto-registration is genuinely verified.
    const httpApiKey = 'opaque-http-credential-9988776655443322';
    const ocrApiKey = 'ocr-topsecret-token-77665544332211';
    const acpEnvSecret = 'acp-secret-value-55443322110099';

    // Upstream HTTP stub that deliberately echoes back both the Authorization header and raw credential in an error body!
    let upstreamHits = 0;
    const leakyUpstream = createServer((req, res) => {
      upstreamHits += 1;
      const auth = String(req.headers.authorization ?? '');
      const rawToken = auth.replace(/^Bearer\s+/i, '');
      const body = JSON.stringify({
        error: {
          message: `Upstream rejected credential: ${auth} (raw=${rawToken})`,
        },
      });
      res.writeHead(401, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    });
    activeHttpStubs.push(leakyUpstream);
    await new Promise<void>((resolveListen) =>
      leakyUpstream.listen(0, '127.0.0.1', () => resolveListen()),
    );
    const upstreamPort = (leakyUpstream.address() as AddressInfo).port;

    const leakyOcrStub = await startPaddleOcrStubServer({
      expectedApiKey: 'different-expected-key',
      echoKeyOnUnauthorized: true,
    });
    activeOcrStubs.push(leakyOcrStub);

    const logLines: string[] = [];
    const logger: ServerLogger = {
      debug: (m) => logLines.push(m),
      info: (m) => logLines.push(m),
      warn: (m) => logLines.push(m),
      error: (m) => logLines.push(m),
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(workDir, 'data'),
      webDistDir: join(workDir, 'web'),
      authMode: 'none',
      masterKey: masterKeyHex,
      logger,
    });
    activeServers.push(server);
    const { url } = await server.start();

    const observedPayloads: string[] = [];

    // 1. Create HTTP provider with opaque API key, read it back, and trigger upstream 401 echo error.
    const createHttpRes = await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Leaky HTTP Test',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: httpApiKey,
      }),
    });
    const createHttpText = await createHttpRes.text();
    observedPayloads.push(createHttpText);
    expect(createHttpRes.status).toBe(201);
    const createdHttp = (JSON.parse(createHttpText) as ProviderResponse)
      .provider;
    expect(createdHttp.apiKeyMasked).toMatch(/\*{3,}3322$/);

    const testHttpRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/${encodeURIComponent(createdHttp.id)}/test`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: 'gpt-4o-mini' }),
      },
    );
    const testHttpText = await testHttpRes.text();
    observedPayloads.push(testHttpText);
    expect(upstreamHits).toBeGreaterThan(0);
    expect(testHttpRes.status).toBe(200);
    const testHttpBody = JSON.parse(testHttpText) as ProviderTestResponse;
    expect(testHttpBody.ok).toBe(false);
    expect(testHttpBody.message).toContain('[REDACTED]');

    // 2. Save OCR settings with secret key, read back, and trigger leaky OCR 401 echo.
    const putOcrRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: leakyOcrStub.baseUrl,
        apiKey: ocrApiKey,
      }),
    });
    observedPayloads.push(await putOcrRes.text());
    expect(putOcrRes.status).toBe(200);

    const testOcrRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const testOcrText = await testOcrRes.text();
    observedPayloads.push(testOcrText);
    expect(testOcrRes.status).toBe(200);
    const testOcrBody = JSON.parse(testOcrText) as TestOcrConnectionResponse;
    expect(testOcrBody.ok).toBe(false);
    expect(testOcrBody.errorCategory).toBe('auth');
    expect(testOcrBody.message).toContain('[REDACTED]');

    // 3. Create ACP provider with acp.env secret and read back.
    const createAcpRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'agy',
        displayName: 'Secret Env ACP',
        command: process.execPath,
        args: [MOCK_ACP_CLI_PATH, 'acp'],
        envRaw: `MY_SECRET_TOKEN=${acpEnvSecret}\nPUBLIC_FLAG=1`,
      }),
    });
    const createAcpText = await createAcpRes.text();
    observedPayloads.push(createAcpText);
    expect(createAcpRes.status).toBe(201);
    const createdAcp = (JSON.parse(createAcpText) as AcpProviderResponse)
      .provider;
    expect(createdAcp.envKeys).toEqual(['MY_SECRET_TOKEN', 'PUBLIC_FLAG']);

    const listAcpRes = await fetch(`${url}${ACP_API_ROUTES.providers}`);
    observedPayloads.push(await listAcpRes.text());

    // 4. Trigger a real logged server error path whose raw exception contains all 4 secrets
    //    (verifies auto-registration + logger redaction without any manual register() call).
    const db = server.getDatabase()!.db;
    const rawTriggerMsg = `injected fault ${masterKeyHex} ${httpApiKey} ${ocrApiKey} ${acpEnvSecret}`;
    db.exec(
      `CREATE TEMP TRIGGER leak_secret_on_settings_write
       BEFORE INSERT ON runtime_settings
       BEGIN
         SELECT RAISE(ABORT, '${rawTriggerMsg}');
       END;`,
    );
    try {
      const errRes = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ aiEnabled: false }),
      });
      const errText = await errRes.text();
      observedPayloads.push(errText);
      expect(errRes.status).toBe(500);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS leak_secret_on_settings_write;');
    }

    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('\n')).toContain('[REDACTED]');

    // Also verify auto-registered redactor directly scrubs all 4 opaque secrets without manual registration.
    const redactedSample = server
      .getRedactor()
      .redact(
        `leak ${masterKeyHex} ${httpApiKey} ${ocrApiKey} ${acpEnvSecret}`,
      );
    expect(redactedSample).toBe(
      'leak [REDACTED] [REDACTED] [REDACTED] [REDACTED]',
    );
    observedPayloads.push(redactedSample);

    // 5. Inspect persisted SQLite tables to guarantee secrets are encrypted at rest (zero plaintext).
    const providerRows = db.prepare('SELECT * FROM model_providers').all();
    const ocrRows = db.prepare('SELECT * FROM ocr_settings').all();
    const acpRows = db.prepare('SELECT * FROM acp_provider_configs').all();
    expect(providerRows.length).toBeGreaterThanOrEqual(2);
    expect(ocrRows.length).toBeGreaterThanOrEqual(1);
    expect(acpRows.length).toBeGreaterThanOrEqual(1);
    const dbDump = JSON.stringify({ providerRows, ocrRows, acpRows });

    const allSecrets = [masterKeyHex, httpApiKey, ocrApiKey, acpEnvSecret];
    const combinedOutput = [...observedPayloads, ...logLines, dbDump].join(
      '\n',
    );
    for (const secret of allSecrets) {
      expect(combinedOutput).not.toContain(secret);
    }
  });

  it('enforces versioned DB upgrade to v7, creates valid pre-upgrade VACUUM INTO snapshot, and refuses downgrade', () => {
    const workDir = makeTempDir('qiandu-inv-db-');
    const dataDir = initializeDataDir(join(workDir, 'data'));
    const clock = createManualClock('2026-12-14T10:00:00.000Z');

    // Step 1: Open at v6 (one migration behind v7) and insert real data.
    const v6Migrations = DEFAULT_MIGRATIONS.slice(0, 6);
    expect(v6Migrations[v6Migrations.length - 1]!.version).toBe(6);
    const dbV6 = openDatabase({ dataDir, clock, migrations: v6Migrations });
    try {
      expect(dbV6.schemaVersion).toBe(6);
      dbV6.db
        .prepare(
          `INSERT INTO system_meta (key, value_json, schema_version, updated_at)
           VALUES ('sentinel', '"v6-present"', 6, ?)`,
        )
        .run(clock.toIsoString());
    } finally {
      dbV6.close();
    }

    // Step 2: Upgrade to full v7 -> must create VACUUM INTO snapshot before applying v7.
    clock.advanceBy(5_000);
    const dbV7 = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 7),
    });
    try {
      expect(dbV7.schemaVersion).toBe(7);
      expect(dbV7.snapshotPaths).toHaveLength(1);

      const snapshotAbs = join(dataDir.rootDir, dbV7.snapshotPaths[0]!);
      expect(existsSync(snapshotAbs)).toBe(true);

      // Verify snapshot integrity & pre-upgrade state (v6, sentinel intact, no notes table yet).
      const snapDb = new DatabaseSync(snapshotAbs, { readOnly: true });
      try {
        const integrity = snapDb.prepare('PRAGMA integrity_check').get() as {
          integrity_check: string;
        };
        expect(integrity.integrity_check).toBe('ok');
        const snapVersion = snapDb.prepare('PRAGMA user_version').get() as {
          user_version: number;
        };
        expect(snapVersion.user_version).toBe(6);
        const sentinel = snapDb
          .prepare(`SELECT value_json FROM system_meta WHERE key = 'sentinel'`)
          .get() as { value_json: string } | undefined;
        expect(sentinel?.value_json).toBe('"v6-present"');
        const notesTable = snapDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'`,
          )
          .get() as { name: string } | undefined;
        expect(notesTable).toBeUndefined();
      } finally {
        snapDb.close();
      }
    } finally {
      dbV7.close();
    }

    // Step 3: Attempting to open v7 DB with an older v6 migration list must throw DatabaseDowngradeError.
    expect(() =>
      openDatabase({ dataDir, clock, migrations: v6Migrations }),
    ).toThrow(DatabaseDowngradeError);
  });

  it('hard-purges expired soft-deleted books after 7 days with zero file/DB residue across all 19 tables', async () => {
    const workDir = makeTempDir('qiandu-inv-purge-');
    const clock = createManualClock('2026-12-14T08:00:00.000Z');
    const ocrStub = await startPaddleOcrStubServer({
      expectedApiKey: 'purge-ocr-key',
      onSubmit: () => ({
        pollStatuses: ['done'],
        resultPayload: {
          ocrResults: [
            {
              prunedResult: {
                rec_texts: ['Scanned OCR text for purge verification'],
                rec_scores: [0.99],
                text_word: [['Scanned', 'OCR', 'text']],
                text_word_region: [
                  [
                    [
                      [10, 20],
                      [80, 20],
                      [80, 45],
                      [10, 45],
                    ],
                    [
                      [90, 20],
                      [140, 20],
                      [140, 45],
                      [90, 45],
                    ],
                    [
                      [150, 20],
                      [210, 20],
                      [210, 45],
                      [150, 45],
                    ],
                  ],
                ],
              },
            },
          ],
        },
      }),
    });
    activeOcrStubs.push(ocrStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(workDir, 'data'),
      webDistDir: join(workDir, 'web'),
      authMode: 'none',
      clock,
      purgeSweepIntervalMs: 0,
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Enable OCR pointed at loopback stub.
    const ocrCfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        engine: 'paddleocr',
        model: 'PP-OCRv6',
        baseUrl: ocrStub.baseUrl,
        apiKey: 'purge-ocr-key',
        pollIntervalMs: 20,
      }),
    });
    expect(ocrCfgRes.status).toBe(200);

    // Upload a real 2-page PDF (page 1 native text, page 2 scanned image) so ALL 8 tables get populated!
    const pdfBytes = buildValidPdfFixture({
      title: 'Purge Residue Verification Book',
      outlines: [{ title: 'Chapter One', pageNumber: 1 }],
      pages: [
        {
          lines: [
            { text: 'Chapter One Introduction', y: 720, fontSize: 16 },
            {
              text: 'Alpha beta gamma delta epsilon zeta eta theta iota kappa.',
              y: 680,
              fontSize: 12,
            },
          ],
        },
        {
          lines: [],
          scannedImage: { width: 32, height: 32 },
        },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': 'purge-check.pdf',
      },
      body: Buffer.from(pdfBytes),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    expect(uploaded.job).not.toBeNull();

    const parseJob = await waitForJobTerminal(url, '', uploaded.job!.id);
    expect(parseJob.status).toBe('succeeded');

    // Trigger explicit OCR on page 2 to guarantee ocr_job_targets + book_page_word_boxes rows exist.
    const ocrJobRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [2] }),
    });
    expect(ocrJobRes.status).toBe(202);
    const ocrTriggered = (await ocrJobRes.json()) as { job: { id: string } };
    const ocrJobDone = await waitForJobTerminal(url, '', ocrTriggered.job.id);
    expect(ocrJobDone.status).toBe('succeeded');

    // Create a quote note on page 1.
    const pagesRes = await fetch(
      `${url}/v1/books/${encodeURIComponent(bookId)}/pages?layer=native`,
    );
    const pagesData = (await pagesRes.json()) as {
      pages: Array<{
        physicalPage: number;
        printedPage: string;
        canonicalText: string;
      }>;
    };
    const p1 = pagesData.pages[0]!;
    const quoteIdx = p1.canonicalText.indexOf('Alpha beta gamma');
    expect(quoteIdx).toBeGreaterThanOrEqual(0);
    const noteRes = await fetch(`${url}${buildBookNotesRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bookId,
        type: 'margin',
        body: 'Note to be purged',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: p1.printedPage,
          layerType: 'native',
          startOffset: quoteIdx,
          endOffset: quoteIdx + 'Alpha beta gamma'.length,
          quote: 'Alpha beta gamma',
          contextBefore: p1.canonicalText.slice(
            Math.max(0, quoteIdx - 12),
            quoteIdx,
          ),
          contextAfter: p1.canonicalText.slice(
            quoteIdx + 'Alpha beta gamma'.length,
            quoteIdx + 'Alpha beta gamma'.length + 12,
          ),
        },
      }),
    });
    expect(noteRes.status).toBe(201);
    const createdNote = (await noteRes.json()) as { note: { id: string } };

    const db = server.getDatabase()!.db;
    const chapter = db
      .prepare('SELECT id FROM book_chapters WHERE book_id = ?')
      .get(bookId)!.id!;
    db.prepare(
      `INSERT INTO note_ai_drafts (note_id,book_id,category,title,summary,created_at,updated_at) VALUES (?,?,'question','title','summary','now','now')`,
    ).run(createdNote.note.id, bookId);
    const chunk = db
      .prepare(
        'SELECT id,content_hash FROM book_chunks WHERE book_id=? LIMIT 1',
      )
      .get(bookId)!;
    expect(chunk).toBeDefined();
    db.prepare(
      `INSERT INTO chunk_embeddings (chunk_id,book_id,config_fingerprint,dimensions,content_hash,vector,updated_at) VALUES (?,?,'config',1,?,X'00000000','now')`,
    ).run(chunk.id!, bookId, chunk.content_hash!);
    db.prepare(
      `INSERT INTO note_embeddings (note_id,book_id,config_fingerprint,dimensions,content_hash,vector,updated_at) VALUES (?,?,'config',1,'hash',X'00000000','now')`,
    ).run(createdNote.note.id, bookId);
    db.prepare(
      `INSERT INTO chat_threads (id,kind,book_id,title,scope,created_at,updated_at) VALUES ('thread','reflective_dialogue',?,'thread','book','now','now')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,created_at) VALUES ('message','thread','user','message','now')`,
    ).run();
    expect(
      db
        .prepare('SELECT 1 FROM book_chunks_fts WHERE chunk_id=?')
        .get(chunk.id!),
    ).toBeDefined();
    expect(
      db
        .prepare('SELECT 1 FROM notes_fts WHERE note_id=?')
        .get(createdNote.note.id),
    ).toBeDefined();
    db.prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,updated_at) VALUES (?, ?, 'now')`,
    ).run(chapter, bookId);
    db.prepare(
      `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,created_at) VALUES ('unit',?,?,0,'{}','{}',1,1,'now')`,
    ).run(bookId, chapter);
    db.prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at) VALUES ('object',?,?,'claim','statement','[]','now','now')`,
    ).run(bookId, chapter);
    const edge = db.prepare(
      `INSERT INTO knowledge_edges VALUES ('edge',?,?,'object','other','support','{}','now')`,
    );
    expect(() => edge.run(bookId, 'l1')).toThrow(/CHECK/);
    edge.run(bookId, 'l2');
    db.prepare(
      `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at) VALUES ('cluster',?,?,0,'claim','[]','[]','[]','[]','now','now')`,
    ).run(bookId, chapter);
    db.prepare(
      `INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at) VALUES ('question',?,?,'cluster','cluster_checkpoint','stem','[]','[]','[]','now')`,
    ).run(bookId, chapter);
    db.prepare(
      `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,created_at,updated_at) VALUES ('item',?,'object','{}','now','now','now')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO review_logs VALUES ('log',?,'item','event','hard','model_default','{}','{}','today','now')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO learning_sessions (id,book_id,stage,started_at,updated_at) VALUES ('session',?,'reading','now','now')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO learning_events (id,session_id,book_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,started_at,local_day,created_at) VALUES ('event','session',?,'[]','checkpoint','manual','{}','now','today','now')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO reading_progress (book_id,current_unit_id,updated_at) VALUES (?,'unit','now')`,
    ).run(bookId);
    const pdfAbsPath = join(
      server.getDataDir()!.rootDir,
      uploaded.book.originalPdfPath,
    );
    expect(existsSync(pdfAbsPath)).toBe(true);

    const tablesToCheck: readonly { table: string; col: string }[] = [
      { table: 'books', col: 'id' },
      { table: 'book_pages', col: 'book_id' },
      { table: 'book_page_word_boxes', col: 'book_id' },
      { table: 'book_chapters', col: 'book_id' },
      { table: 'async_jobs', col: 'book_id' },
      { table: 'parse_checkpoints', col: 'book_id' },
      { table: 'ocr_job_targets', col: 'book_id' },
      { table: 'notes', col: 'book_id' },
      ...[
        'note_ai_drafts',
        'book_chunks',
        'chunk_embeddings',
        'note_embeddings',
        'chat_threads',
        'book_chunks_fts',
        'notes_fts',
      ].map((table) => ({ table, col: 'book_id' })),
      ...[
        'chapter_prep_states',
        'reading_units',
        'knowledge_objects',
        'knowledge_edges',
        'argument_clusters',
        'questions',
        'review_items',
        'review_logs',
        'learning_sessions',
        'learning_events',
        'reading_progress',
      ].map((table) => ({ table, col: 'book_id' })),
    ];
    for (const { table, col } of tablesToCheck) {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`)
        .get(bookId) as { cnt: number };
      expect(
        row.cnt,
        `Expected ${table} to have rows before purge`,
      ).toBeGreaterThan(0);
    }
    expect(
      (
        db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages').get() as {
          cnt: number;
        }
      ).cnt,
    ).toBeGreaterThan(0);

    // Soft-delete the book.
    const delRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    // Before 7 days expire, purgeExpiredBooks must NOT purge it.
    clock.advanceBy(SOFT_DELETE_RETENTION_MS - 1_000);
    const earlyPurge = server.purgeExpiredBooks();
    expect(earlyPurge.purgedCount).toBe(0);
    expect(existsSync(pdfAbsPath)).toBe(true);

    clock.advanceBy(2_000);
    const purgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksPurgeExpired}`,
      {
        method: 'POST',
      },
    );
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as {
      purgedBookIds: string[];
      purgedCount: number;
      verifiedZeroResidue: boolean;
    };
    expect(purgeBody.purgedBookIds).toEqual([bookId]);
    expect(purgeBody.purgedCount).toBe(1);
    expect(purgeBody.verifiedZeroResidue).toBe(true);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages').get() as {
          cnt: number;
        }
      ).cnt,
    ).toBe(0);
    expect(existsSync(pdfAbsPath)).toBe(false);

    for (const { table, col } of tablesToCheck) {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`)
        .get(bookId) as { cnt: number };
      expect(row.cnt, `Residue detected in table ${table}`).toBe(0);
    }
  });

  it('enforces pure-chat ACP guardrail invariant (tool_call = 0, permission rejected, fs/* & terminal/* -32601)', async () => {
    const workDir = makeTempDir('qiandu-inv-acp-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(workDir, 'data'),
      webDistDir: join(workDir, 'web'),
      authMode: 'none',
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_ACP_CLI_PATH, 'login', '--mode=callback'],
        }),
      },
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Create ACP provider configured with MOCK_ACP_TRIGGER_GUARDRAILS=1 so mock CLI attempts
    // session/request_permission, fs/read_text_file, and terminal/create during test ping.
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        driver: 'agy',
        displayName: 'Guardrail Check ACP',
        command: process.execPath,
        args: [MOCK_ACP_CLI_PATH, 'acp'],
        envRaw: 'MOCK_ACP_TRIGGER_GUARDRAILS=1',
      }),
    });
    expect(createRes.status).toBe(201);
    const providerId = ((await createRes.json()) as AcpProviderResponse)
      .provider.id;

    // Complete Channel A loopback callback login.
    const startRes = await fetch(
      `${url}${buildAcpLoginStartRoute(providerId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as AcpLoginStartResponse;
    expect(started.authUrl).toBeTruthy();
    const redirectUri = new URL(started.authUrl!).searchParams.get(
      'redirect_uri',
    );
    expect(redirectUri).toBeTruthy();

    const completeRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute(providerId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: started.sessionId,
          callbackUrl: `${redirectUri}?code=inv-code-1&state=state-123`,
        }),
      },
    );
    expect(completeRes.status).toBe(200);

    // Run connectivity test -> asserts toolCallCount === 0, permissionRequestCount === 1, blockedMethodCount === 2,
    // and mock CLI's embedded guardrailAudit confirms fs/* & terminal/* got -32601 and permission was rejected/cancelled.
    const testRes = await fetch(`${url}${buildAcpTestRoute(providerId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as AcpTestResponse;
    expect(testBody.ok).toBe(true);
    expect(testBody.toolCallCount).toBe(0);
    expect(testBody.permissionRequestCount).toBe(1);
    expect(testBody.blockedMethodCount).toBe(2);

    const auditJson = testBody.pingReply?.replace(/^pong\s+/, '');
    expect(auditJson).toBeTruthy();
    const audit = JSON.parse(auditJson!) as {
      perm: {
        result: { outcome?: { outcome?: string; optionId?: string } } | null;
      };
      fs: { errorCode: number | null };
      terminal: { errorCode: number | null };
    };
    expect(audit.fs.errorCode).toBe(-32601);
    expect(audit.terminal.errorCode).toBe(-32601);
    expect(audit.perm.result?.outcome?.outcome).toBe('selected');
    expect(audit.perm.result?.outcome?.optionId).toBe('reject-once');
  });

  it('enforces single-owner privacy boundary: unauthenticated PDF & all /v1/* mutations fail closed with 401 UNAUTHORIZED', async () => {
    const workDir = makeTempDir('qiandu-inv-auth-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(workDir, 'data'),
      webDistDir: join(workDir, 'web'),
      authMode: 'password',
      ownerPassword: 'owner-secure-password!',
    });
    activeServers.push(server);
    const { url } = await server.start();

    // Authenticate once to seed a real book so /v1/books/:id/pdf exists.
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-secure-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Private PDF content', y: 700 }] }],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/pdf',
        'x-filename': 'private.pdf',
      },
      body: Buffer.from(pdfBytes),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    if (uploaded.job) {
      const parseJob = await waitForJobTerminal(url, cookie, uploaded.job.id);
      expect(parseJob.status).toBe('succeeded');
    }

    // Now test unauthenticated requests (no cookie) against PDF stream + every mutation domain.
    const protectedChecks: ReadonlyArray<{
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }> = [
      { method: 'GET', path: buildBookPdfRoute(bookId) },
      { method: 'GET', path: LIBRARY_API_ROUTES.books },
      {
        method: 'PATCH',
        path: API_ROUTES.settingsAiEnabled,
        body: JSON.stringify({ aiEnabled: false }),
      },
      {
        method: 'POST',
        path: MODEL_API_ROUTES.providers,
        body: JSON.stringify({ displayName: 'Unauth' }),
      },
      {
        method: 'POST',
        path: MODEL_API_ROUTES.modelsInvoke,
        body: JSON.stringify({}),
      },
      {
        method: 'POST',
        path: ACP_API_ROUTES.providers,
        body: JSON.stringify({ driver: 'agy' }),
      },
      {
        method: 'PUT',
        path: OCR_API_ROUTES.settings,
        body: JSON.stringify({ enabled: false }),
      },
      {
        method: 'POST',
        path: buildBookOcrRoute(bookId),
        body: JSON.stringify({}),
      },
      {
        method: 'POST',
        path: buildBookNotesRoute(bookId),
        body: JSON.stringify({}),
      },
      {
        method: 'DELETE',
        path: buildBookRoute(bookId),
      },
      {
        method: 'POST',
        path: API_ROUTES.authLogout,
      },
    ];

    for (const check of protectedChecks) {
      const res = await fetch(`${url}${check.path}`, {
        method: check.method,
        headers:
          check.body !== undefined
            ? { 'content-type': 'application/json' }
            : undefined,
        body: check.body,
      });
      expect(
        res.status,
        `${check.method} ${check.path} must fail closed with 401`,
      ).toBe(401);
      const errBody = (await res.json()) as ApiErrorBody;
      expect(errBody.error.code).toBe('UNAUTHORIZED');
      expect(errBody.error.category).toBe('auth');
    }
  });
});
