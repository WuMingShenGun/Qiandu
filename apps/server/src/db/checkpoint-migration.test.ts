import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { openDatabase } from './database.ts';
import { DEFAULT_MIGRATIONS, LATEST_SCHEMA_VERSION } from './migrations.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it('migrates v17 single-shot checkpoint history into checkpoint threads and messages without touching pure skip/rescue closures', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'qiandu-v18-'));
  dirs.push(tempDir);
  const dataDir = initializeDataDir(tempDir);
  const clock = createManualClock('2026-01-02T12:00:00Z');
  const previous = openDatabase({
    dataDir,
    clock,
    migrations: DEFAULT_MIGRATIONS.slice(0, 17),
  });
  const pendingVerdict = {
    eventId: 'pending-event',
    modelUsed: 'reader',
    providerName: 'Local',
    reasoningLevel: 'medium',
    thought: 'pending thought',
    wholeSuggestedRating: 'good',
    overallFeedback: 'Pending overall feedback.',
    pointJudgments: [
      {
        objectId: 'one',
        evidenceAnchors: [
          {
            kind: 'quote',
            physicalPage: 1,
            printedPage: '1',
            layerType: 'native',
            quote: 'Memory',
            startOffset: 0,
            endOffset: 6,
            contextBefore: '',
            contextAfter: '',
          },
        ],
        evidenceSource: 'model',
        statement: 'Statement one',
        verdict: 'hit',
        suggestedRating: 'good',
        feedback: 'Good.',
        verbatimCopyDetected: false,
      },
    ],
    previewDueByObjectId: { one: null },
  };
  try {
    previous.db.exec(`
      INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,created_at,updated_at)
      VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf',1,'now','now');
      INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
      VALUES ('chapter','book',0,'One',1,2,'1','2','outline',1,'now');
    `);
    for (const id of [
      'q-pending',
      'q-confirmed',
      'q-skipped',
      'q-rescued',
      'q-draft',
    ])
      previous.db
        .prepare(
          `INSERT INTO questions (id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
           VALUES (?,'book','chapter','cluster_checkpoint','Why?','[]','[]','[]','now')`,
        )
        .run(id);
    const insert = previous.db.prepare(
      `INSERT INTO learning_events (
         id,book_id,chapter_id,question_id,object_ids_json,event_type,trigger_reason,
         question_snapshot_json,answer_text,answer_mode,thought,pending_draft_json,
         point_judgments_json,confirmed_at,started_at,submitted_at,created_at,local_day
       ) VALUES (?, 'book', 'chapter', ?, '[]', 'checkpoint', 'cluster_end', '{}',
         ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01')`,
    );
    insert.run(
      'pending-event',
      'q-pending',
      'Pending answer text.',
      'free_text',
      'pending thought',
      JSON.stringify(pendingVerdict),
      '[]',
      null,
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:05.000Z',
      '2026-01-01T10:00:00.000Z',
    );
    insert.run(
      'confirmed-event',
      'q-confirmed',
      'Confirmed answer text.',
      'free_text',
      'confirmed thought',
      null,
      JSON.stringify([
        {
          objectId: 'one',
          explanation: 'Confirmed explanation one.',
          verdict: 'hit',
        },
        {
          objectId: 'two',
          feedback: 'Confirmed feedback two.',
          verdict: 'partial',
        },
      ]),
      '2026-01-01T11:00:00.000Z',
      '2026-01-01T11:00:00.000Z',
      '2026-01-01T11:00:02.000Z',
      '2026-01-01T11:00:00.000Z',
    );
    insert.run(
      'skipped-event',
      'q-skipped',
      '',
      'skipped',
      null,
      null,
      '[]',
      '2026-01-01T12:00:00.000Z',
      '2026-01-01T12:00:00.000Z',
      null,
      '2026-01-01T12:00:00.000Z',
    );
    insert.run(
      'rescued-event',
      'q-rescued',
      '',
      'rescued',
      null,
      JSON.stringify({ rescueExplanation: { text: 'answer' } }),
      '[]',
      '2026-01-01T12:10:00.000Z',
      '2026-01-01T12:10:00.000Z',
      null,
      '2026-01-01T12:10:00.000Z',
    );
    insert.run(
      'draft-event',
      'q-draft',
      'Draft answer text.',
      'draft',
      null,
      JSON.stringify({ answerText: 'Draft answer text.', status: 'answering' }),
      '[]',
      null,
      '2026-01-01T12:20:00.000Z',
      null,
      '2026-01-01T12:20:00.000Z',
    );
  } finally {
    previous.close();
  }

  const current = openDatabase({ dataDir, clock });
  try {
    expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const threads = current.db
      .prepare(
        `SELECT id,book_id,chapter_id,question_id,seq,title,parent_thread_id,
                forked_before_message_id,active_event_id,is_confirmed,created_at,updated_at
         FROM checkpoint_threads ORDER BY rowid`,
      )
      .all();
    expect(threads).toEqual([
      {
        id: 'cp-thread-pending-event',
        book_id: 'book',
        chapter_id: 'chapter',
        question_id: 'q-pending',
        seq: 1,
        title: '对话 1',
        parent_thread_id: null,
        forked_before_message_id: null,
        active_event_id: 'pending-event',
        is_confirmed: 0,
        created_at: '2026-01-01T10:00:00.000Z',
        updated_at: '2026-01-01T10:00:05.000Z',
      },
      {
        id: 'cp-thread-confirmed-event',
        book_id: 'book',
        chapter_id: 'chapter',
        question_id: 'q-confirmed',
        seq: 1,
        title: '对话 1',
        parent_thread_id: null,
        forked_before_message_id: null,
        active_event_id: 'confirmed-event',
        is_confirmed: 1,
        created_at: '2026-01-01T11:00:00.000Z',
        updated_at: '2026-01-01T11:00:02.000Z',
      },
      {
        id: 'cp-thread-draft-event',
        book_id: 'book',
        chapter_id: 'chapter',
        question_id: 'q-draft',
        seq: 1,
        title: '对话 1',
        parent_thread_id: null,
        forked_before_message_id: null,
        active_event_id: 'draft-event',
        is_confirmed: 0,
        created_at: '2026-01-01T12:20:00.000Z',
        updated_at: '2026-01-01T12:20:00.000Z',
      },
    ]);
    const messages = current.db
      .prepare(
        `SELECT id,thread_id,book_id,role,intent,content,thought,evidence_anchors_json,
                learning_event_id,model_meta_json,request_id,created_at
         FROM checkpoint_messages ORDER BY thread_id, rowid`,
      )
      .all() as Array<Record<string, unknown>>;
    const pending = messages.filter(
      (message) => message.thread_id === 'cp-thread-pending-event',
    );
    expect(pending).toHaveLength(2);
    expect(pending[0]).toMatchObject({
      role: 'user',
      intent: 'answer',
      content: 'Pending answer text.',
      thought: null,
      evidence_anchors_json: '[]',
      learning_event_id: null,
      model_meta_json: null,
      request_id: null,
      created_at: '2026-01-01T10:00:05.000Z',
    });
    expect(pending[1]).toMatchObject({
      role: 'assistant',
      intent: 'grade_feedback',
      content: 'Pending overall feedback.',
      thought: 'pending thought',
      learning_event_id: 'pending-event',
      request_id: null,
      created_at: '2026-01-01T10:00:05.000Z',
    });
    expect(JSON.parse(String(pending[1]!.evidence_anchors_json))).toHaveLength(
      1,
    );
    expect(JSON.parse(String(pending[1]!.model_meta_json))).toEqual({
      modelUsed: 'reader',
      providerName: 'Local',
      reasoningLevel: 'medium',
    });
    const confirmed = messages.filter(
      (message) => message.thread_id === 'cp-thread-confirmed-event',
    );
    expect(confirmed).toHaveLength(2);
    expect(confirmed[0]).toMatchObject({
      role: 'user',
      intent: 'answer',
      content: 'Confirmed answer text.',
    });
    expect(confirmed[1]).toMatchObject({
      role: 'assistant',
      intent: 'grade_feedback',
      content: 'Confirmed explanation one.\n\nConfirmed feedback two.',
      thought: 'confirmed thought',
      learning_event_id: 'confirmed-event',
      model_meta_json: null,
    });
    const draft = messages.filter(
      (message) => message.thread_id === 'cp-thread-draft-event',
    );
    expect(draft).toHaveLength(1);
    expect(draft[0]).toMatchObject({
      role: 'user',
      intent: 'answer',
      content: 'Draft answer text.',
    });
    expect(
      current.db
        .prepare(
          "SELECT count(*) AS total FROM checkpoint_threads WHERE question_id IN ('q-skipped','q-rescued')",
        )
        .get(),
    ).toEqual({ total: 0 });
    expect(
      current.db
        .prepare(
          "SELECT count(*) AS total FROM checkpoint_messages WHERE thread_id IN ('cp-thread-skipped-event','cp-thread-rescued-event')",
        )
        .get(),
    ).toEqual({ total: 0 });
    const threadSql = current.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='checkpoint_threads'",
      )
      .get() as { sql: string };
    expect(threadSql.sql).toContain('STRICT');
    const messageSql = current.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='checkpoint_messages'",
      )
      .get() as { sql: string };
    expect(messageSql.sql).toContain('STRICT');
    expect(
      current.db
        .prepare("PRAGMA index_list('checkpoint_threads')")
        .all()
        .map((row) => String((row as { name: unknown }).name)),
    ).toContain('idx_checkpoint_threads_question');
    expect(
      current.db
        .prepare("PRAGMA index_list('checkpoint_messages')")
        .all()
        .map((row) => String((row as { name: unknown }).name)),
    ).toContain('idx_checkpoint_messages_thread');
    expect(() =>
      current.db
        .prepare(
          `INSERT INTO checkpoint_threads (id,book_id,chapter_id,question_id,seq,title,is_confirmed,created_at,updated_at)
           VALUES ('bad','book','chapter','q-pending',0,'x',0,'now','now')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      current.db
        .prepare(
          `INSERT INTO checkpoint_messages (id,thread_id,book_id,role,intent,content,created_at)
           VALUES ('bad','cp-thread-pending-event','book','system','answer','x','now')`,
        )
        .run(),
    ).toThrow();
  } finally {
    current.close();
  }
});

it('backfills rescued and skipped closures with draft text as unconfirmed threads', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'qiandu-v18-rescued-'));
  dirs.push(tempDir);
  const dataDir = initializeDataDir(tempDir);
  const clock = createManualClock('2026-01-02T12:00:00Z');
  const previous = openDatabase({
    dataDir,
    clock,
    migrations: DEFAULT_MIGRATIONS.slice(0, 17),
  });
  try {
    previous.db.exec(`
      INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,created_at,updated_at)
      VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf',1,'now','now');
      INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
      VALUES ('chapter','book',0,'One',1,2,'1','2','outline',1,'now');
    `);
    for (const id of ['q-rescued-draft', 'q-skipped-draft'])
      previous.db
        .prepare(
          `INSERT INTO questions (id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
           VALUES (?,'book','chapter','cluster_checkpoint','Why?','[]','[]','[]','now')`,
        )
        .run(id);
    const insert = previous.db.prepare(
      `INSERT INTO learning_events (
         id,book_id,chapter_id,question_id,object_ids_json,event_type,trigger_reason,
         question_snapshot_json,answer_text,answer_mode,thought,pending_draft_json,
         point_judgments_json,confirmed_at,started_at,submitted_at,created_at,local_day
       ) VALUES (?, 'book', 'chapter', ?, '[]', 'checkpoint', 'cluster_end', '{}',
         ?, ?, NULL, ?, '[]', ?, ?, NULL, ?, '2026-01-01')`,
    );
    insert.run(
      'rescued-draft-event',
      'q-rescued-draft',
      'Saved draft before rescue.',
      'rescued',
      JSON.stringify({ rescueExplanation: { text: 'answer' } }),
      '2026-01-01T12:10:00.000Z',
      '2026-01-01T12:10:00.000Z',
      '2026-01-01T12:10:00.000Z',
    );
    insert.run(
      'skipped-draft-event',
      'q-skipped-draft',
      'Saved draft before skip.',
      'skipped',
      null,
      '2026-01-01T12:20:00.000Z',
      '2026-01-01T12:20:00.000Z',
      '2026-01-01T12:20:00.000Z',
    );
  } finally {
    previous.close();
  }

  const current = openDatabase({ dataDir, clock });
  try {
    const threads = current.db
      .prepare(
        `SELECT id,question_id,seq,title,active_event_id,is_confirmed
         FROM checkpoint_threads
         WHERE question_id IN ('q-rescued-draft','q-skipped-draft')
         ORDER BY rowid`,
      )
      .all();
    expect(threads).toEqual([
      {
        id: 'cp-thread-rescued-draft-event',
        question_id: 'q-rescued-draft',
        seq: 1,
        title: '对话 1',
        active_event_id: 'rescued-draft-event',
        is_confirmed: 0,
      },
      {
        id: 'cp-thread-skipped-draft-event',
        question_id: 'q-skipped-draft',
        seq: 1,
        title: '对话 1',
        active_event_id: 'skipped-draft-event',
        is_confirmed: 0,
      },
    ]);
    expect(
      current.db
        .prepare(
          `SELECT thread_id,role,intent,content,thought FROM checkpoint_messages
           WHERE thread_id IN ('cp-thread-rescued-draft-event','cp-thread-skipped-draft-event')
           ORDER BY thread_id`,
        )
        .all(),
    ).toEqual([
      {
        thread_id: 'cp-thread-rescued-draft-event',
        role: 'user',
        intent: 'answer',
        content: 'Saved draft before rescue.',
        thought: null,
      },
      {
        thread_id: 'cp-thread-skipped-draft-event',
        role: 'user',
        intent: 'answer',
        content: 'Saved draft before skip.',
        thought: null,
      },
    ]);
  } finally {
    current.close();
  }
});

it('numbers multiple historical events of one question as sequential threads', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'qiandu-v18-multi-'));
  dirs.push(tempDir);
  const dataDir = initializeDataDir(tempDir);
  const clock = createManualClock('2026-01-02T12:00:00Z');
  const previous = openDatabase({
    dataDir,
    clock,
    migrations: DEFAULT_MIGRATIONS.slice(0, 17),
  });
  try {
    previous.db.exec(`
      INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,created_at,updated_at)
      VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf',1,'now','now');
      INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
      VALUES ('chapter','book',0,'One',1,2,'1','2','outline',1,'now');
      INSERT INTO questions (id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
      VALUES ('q-repeated','book','chapter','cluster_checkpoint','Why?','[]','[]','[]','now');
    `);
    const insert = previous.db.prepare(
      `INSERT INTO learning_events (
         id,book_id,chapter_id,question_id,object_ids_json,event_type,trigger_reason,
         question_snapshot_json,answer_text,answer_mode,thought,pending_draft_json,
         point_judgments_json,confirmed_at,started_at,submitted_at,created_at,local_day
       ) VALUES (?, 'book', 'chapter', 'q-repeated', '[]', 'checkpoint', 'cluster_end', '{}',
         ?, 'draft', NULL, ?, '[]', NULL, ?, NULL, ?, '2026-01-01')`,
    );
    insert.run(
      'older-event',
      'Older draft answer.',
      JSON.stringify({
        answerText: 'Older draft answer.',
        status: 'answering',
      }),
      '2026-01-01T09:00:00.000Z',
      '2026-01-01T09:00:00.000Z',
    );
    insert.run(
      'newer-event',
      'Newer draft answer.',
      JSON.stringify({
        answerText: 'Newer draft answer.',
        status: 'answering',
      }),
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:00:00.000Z',
    );
  } finally {
    previous.close();
  }

  const current = openDatabase({ dataDir, clock });
  try {
    expect(
      current.db
        .prepare(
          `SELECT id,question_id,seq,title,active_event_id
           FROM checkpoint_threads WHERE question_id='q-repeated' ORDER BY seq`,
        )
        .all(),
    ).toEqual([
      {
        id: 'cp-thread-older-event',
        question_id: 'q-repeated',
        seq: 1,
        title: '对话 1',
        active_event_id: 'older-event',
      },
      {
        id: 'cp-thread-newer-event',
        question_id: 'q-repeated',
        seq: 2,
        title: '对话 2',
        active_event_id: 'newer-event',
      },
    ]);
  } finally {
    current.close();
  }
});
