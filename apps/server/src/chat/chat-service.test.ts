import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  type ModelInvokeRequest,
  type ModelInvokeResponse,
} from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { createReadingProgressService } from '../cognitive/reading-progress-service.ts';
import { createNoteService } from '../notes/note-service.ts';
import { createChatService } from './chat-service.ts';
import type {
  InvokeOptions,
  ModelGatewayService,
} from '../models/gateway-service.ts';
import { createHybridRetrievalService } from '../retrieval/hybrid-retrieval.ts';

const roots: string[] = [];
let database: QianduDatabase | null = null;

function makeBook(clock: ReturnType<typeof createManualClock>, id = 'book') {
  const db = database!.db;
  const now = clock.toIsoString();
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,
      reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at)
     VALUES (?,?,?,'fixture.pdf',1,'books/fixture.pdf','reflective','literature',1,2,'readable',?,?)`,
  ).run(id, `${id}-hash`, `${id} title`, now, now);
  for (const [index, page] of [1, 2].entries()) {
    const chapterId = `${id}-chapter-${page}`;
    db.prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,
        start_printed_page,end_printed_page,source,confidence,created_at)
       VALUES (?,?,?, ?,1,?,?,?,?,'outline',1,?)`,
    ).run(
      chapterId,
      id,
      index,
      `第${page}章`,
      page,
      page,
      String(page),
      String(page),
      now,
    );
  }
  const longSecond = `第二段的正文开头是读者真实读到的内容，超过四十个字符，用于验证服务截断首句而不伪造引文。`;
  const firstPage = '正文原句。第一章后续文字。';
  const secondPage = `第二页开头。${longSecond}`;
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,
      paragraphs_json,has_native_text,char_count,extracted_at,height)
     VALUES (?,?,'native',?,?,?,?,?,?,850)`,
  );
  insertPage.run(
    id,
    1,
    'i',
    firstPage,
    JSON.stringify([
      {
        index: 0,
        text: '正文原句。',
        startOffset: 0,
        endOffset: 5,
        yTop: 800,
        yBottom: 780,
        fontSize: 12,
        lineCount: 1,
      },
      {
        index: 1,
        text: '第一章后续文字。',
        startOffset: 5,
        endOffset: firstPage.length,
        yTop: 760,
        yBottom: 700,
        fontSize: 12,
        lineCount: 1,
      },
    ]),
    1,
    firstPage.length,
    now,
  );
  const secondStart = '第二页开头。'.length;
  insertPage.run(
    id,
    2,
    '12',
    secondPage,
    JSON.stringify([
      {
        index: 0,
        text: '第二页开头。',
        startOffset: 0,
        endOffset: secondStart,
        yTop: 800,
        yBottom: 780,
        fontSize: 12,
        lineCount: 1,
      },
      {
        index: 1,
        text: longSecond,
        startOffset: secondStart,
        endOffset: secondPage.length,
        yTop: 760,
        yBottom: 700,
        fontSize: 12,
        lineCount: 1,
      },
    ]),
    1,
    secondPage.length,
    now,
  );
}

function makeGateway() {
  let hits = 0;
  let hold = false;
  const requests: ModelInvokeRequest[] = [];
  const gateway: Pick<
    ModelGatewayService,
    'invoke' | 'validateModelSelection' | 'assertRequestAvailable'
  > = {
    validateModelSelection() {},
    assertRequestAvailable() {},
    async invoke(
      request: ModelInvokeRequest,
      options?: InvokeOptions,
    ): Promise<ModelInvokeResponse> {
      hits += 1;
      requests.push(request);
      if (hold) {
        await new Promise<never>((_resolve, reject) => {
          const cancel = () =>
            reject(
              options?.signal?.reason ??
                new DOMException('Canceled', 'AbortError'),
            );
          if (options?.signal?.aborted) cancel();
          else
            options?.signal?.addEventListener('abort', cancel, { once: true });
        });
      }
      const text = '我听见你在认真描述自己的感受。';
      options?.onEvent?.({ type: 'text_delta', text });
      return {
        requestId: request.requestId,
        text,
        thought: '',
        usage: {
          inputTokens: 11,
          outputTokens: 7,
          cacheHitTokens: 3,
          cacheWriteTokens: 2,
          usageEstimated: false,
        },
        execution: {
          providerId: 'local-test',
          providerName: 'Local test',
          modelId: 'reader-model',
          catalogModelId: 'reader-model',
          protocol: null,
          fallbackUsed: false,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
  };
  return {
    gateway,
    get hits() {
      return hits;
    },
    set hold(value: boolean) {
      hold = value;
    },
    requests,
  };
}

function setup() {
  const clock = createManualClock('2026-12-14T12:00:00.000Z');
  const noteService = createNoteService({ db: database!.db, clock });
  const fake = makeGateway();
  const chat = createChatService({
    retrieval: createHybridRetrievalService(database!.db, clock),
    db: database!.db,
    clock,
    gateway: fake.gateway,
    notes: noteService,
    appRoot: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
  });
  return { clock, noteService, fake, chat };
}

function addMarginNote(
  noteService: ReturnType<typeof createNoteService>,
  bookId: string,
  chapterId: string,
  body: string,
) {
  const physicalPage = chapterId.endsWith('-2') ? 2 : 1;
  const quote = physicalPage === 2 ? '第二页开头。' : '正文原句。';
  const contextAfter =
    physicalPage === 2
      ? '第二段的正文开头是读者真实读到的内容'
      : '第一章后续文字。';
  return noteService.createNote(bookId, {
    bookId,
    type: 'margin',
    body,
    anchor: {
      kind: 'quote',
      physicalPage,
      printedPage: physicalPage === 1 ? 'i' : '12',
      layerType: 'native',
      startOffset: 0,
      endOffset: quote.length,
      quote,
      contextBefore: '',
      contextAfter,
    },
  });
}

afterEach(() => {
  database?.close();
  database = null;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('reflective chat persistence and trace openings', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'reflective-'));
    roots.push(root);
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    database = openDatabase({ dataDir: initializeDataDir(root), clock });
    makeBook(clock);
    const db = database.db;
    return {
      ...setup(),
      db,
      progress: createReadingProgressService({ db, clock }),
    };
  }

  it('selects all three chapter sources before book-wide fallback, without model calls', () => {
    const { chat, fake, noteService, clock, progress } = fixture();
    const first = 'book-chapter-1';
    const second = 'book-chapter-2';
    progress.upsertProgress('book', { currentPhysicalPage: 2 });
    clock.advanceBy(1000);
    addMarginNote(noteService, 'book', first, '别章批注');
    addMarginNote(noteService, 'book', first, '');
    function check(
      chapter: string | undefined,
      source: string,
      text: string,
      page: number,
    ) {
      const opening = chat.openReflectiveDialogue('book', chapter);
      const saved = chat.getThread(opening.thread!.id);
      expect(saved.thread.openingTrace).toMatchObject({
        source,
        chapterId: `book-chapter-${page}`,
        physicalPage: page,
        anchorKind: 'quote',
        startOffset: 0,
        quote: page === 2 ? '第二页开头。' : '正文原句。',
      });
      expect(opening.openingText).toContain(`“${text}”`);
      expect(saved.messages.map((message) => message.content)).toEqual([
        opening.openingText,
      ]);
      expect(fake.hits).toBe(0);
    }
    check(second, 'pause_point', '第二页开头。', 2);
    check(undefined, 'annotation', '别章批注', 1);
    progress.upsertProgress('book', { currentPhysicalPage: 1 });
    check(second, 'annotation', '别章批注', 1);
    progress.upsertProgress('book', { currentPhysicalPage: 2 });
    addMarginNote(noteService, 'book', second, '');
    check(second, 'highlight', '第二页开头。', 2);
    addMarginNote(noteService, 'book', second, '本章批注');
    check(second, 'annotation', '本章批注', 2);
  });

  it('rolls back the thread when opening insert fails and retries cleanly', () => {
    const { db, chat, progress } = fixture();
    progress.upsertProgress('book', { currentPhysicalPage: 1 });
    db.exec(
      `CREATE TEMP TRIGGER fail_opening BEFORE INSERT ON chat_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT,'forced opening failure'); END`,
    );
    expect(() => chat.openReflectiveDialogue('book')).toThrow(
      'forced opening failure',
    );
    expect(db.prepare('SELECT * FROM chat_threads').all()).toHaveLength(0);
    expect(db.prepare('SELECT * FROM chat_messages').all()).toHaveLength(0);
    db.exec('DROP TRIGGER fail_opening');
    expect(
      chat.openReflectiveDialogue('book').openingMessage?.content,
    ).toContain('正文原句。');
    expect(chat.listThreads()).toHaveLength(1);
  });

  it.each(['native', 'ocr'])(
    'uses the full %s page height for gaps, margins and unequal paragraphs',
    (layer) => {
      const { db, progress } = fixture();
      const paragraphs = [
        {
          index: 0,
          text: '第一段。',
          startOffset: 0,
          endOffset: 4,
          yTop: 800,
          yBottom: 780,
        },
        {
          index: 1,
          text: '第二段。',
          startOffset: 4,
          endOffset: 8,
          yTop: 750,
          yBottom: 50,
        },
      ];
      if (layer === 'ocr')
        for (const paragraph of paragraphs) {
          paragraph.yTop = 850 - paragraph.yTop;
          paragraph.yBottom = 850 - paragraph.yBottom;
        }
      db.prepare(
        `UPDATE book_pages SET layer_type=?,canonical_text='第一段。第二段。', paragraphs_json=? WHERE physical_page=1`,
      ).run(layer, JSON.stringify(paragraphs));
      const pause = (scrollRatio: number) =>
        progress.upsertProgress('book', { currentPhysicalPage: 1, scrollRatio })
          .pausePoint;
      expect(pause(0.3)).toMatchObject({
        paragraphIndex: 1,
        firstSentence: '第二段。',
      });
      expect(pause(0)?.paragraphIndex).toBe(0);
      expect(pause(60 / 850)?.paragraphIndex).toBe(0);
      expect(pause(75 / 850)?.paragraphIndex).toBe(1);
      expect(pause(0.99)?.paragraphIndex).toBeNull();
    },
  );

  it('selects only text in reported visible later-page ranges and keeps the recovery page', () => {
    const { progress, db, chat } = fixture();
    const input = {
      currentPhysicalPage: 1,
      currentChapterId: 'book-chapter-1',
      scrollRatio: 0.99,
      visiblePageRanges: [
        { physicalPage: 1, topRatio: 0.99, bottomRatio: 1 },
        { physicalPage: 2, topRatio: 0, bottomRatio: 0.25 },
      ],
    };
    const visible = progress.upsertProgress('book', input);
    expect(visible).not.toHaveProperty('visiblePageRanges');
    expect(progress.getProgress('book')).toEqual(visible);
    expect(
      chat.openReflectiveDialogue('book').thread?.openingTrace,
    ).toMatchObject({
      physicalPage: 2,
      chapterId: 'book-chapter-2',
      quote: '第二页开头。',
      startOffset: 0,
      endOffset: 6,
    });
    expect(visible).toMatchObject({
      currentPhysicalPage: 1,
      currentChapterId: 'book-chapter-1',
      scrollRatio: 0.99,
      pausePoint: {
        physicalPage: 2,
        chapterId: 'book-chapter-2',
        printedPage: '12',
        paragraphIndex: 0,
        firstSentence: '第二页开头。',
      },
    });
    const offscreen = progress.upsertProgress('book', {
      currentPhysicalPage: 1,
      scrollRatio: 0.99,
      visiblePageRanges: [
        { physicalPage: 1, topRatio: 0.99, bottomRatio: 1 },
        { physicalPage: 2, topRatio: 0, bottomRatio: 0.04 },
      ],
    });
    expect(offscreen).toMatchObject({
      currentPhysicalPage: 1,
      pausePoint: { physicalPage: 1, paragraphIndex: null, firstSentence: '' },
    });
    db.exec(
      "UPDATE book_pages SET has_native_text=0,canonical_text='',paragraphs_json='[]' WHERE physical_page=1",
    );
    expect(progress.upsertProgress('book', input).pausePoint).toMatchObject({
      physicalPage: 1,
      chapterId: 'book-chapter-1',
      layerType: null,
      firstSentence: '',
    });
  });

  it('returns an unread zero-model empty state and prefers chapter-local traces by type order', () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-chat-'));
    roots.push(root);
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    database = openDatabase({ dataDir: initializeDataDir(root), clock });
    makeBook(clock, 'unread');
    makeBook(clock, 'book');
    const { chat, fake, noteService } = setup();

    const empty = chat.openReflectiveDialogue('unread');
    expect(empty.isEmptyState).toBe(true);
    expect(empty.thread).toBeNull();
    expect(fake.hits).toBe(0);
    expect(chat.listThreads('unread')).toHaveLength(0);

    addMarginNote(noteService, 'book', 'book-chapter-1', '第一章读者批注');
    addMarginNote(noteService, 'book', 'book-chapter-2', '');
    const local = chat.openReflectiveDialogue('book', 'book-chapter-2');
    expect(local.thread?.openingTrace?.source).toBe('highlight');
    expect(local.openingText).toContain('第二页开头。');

    addMarginNote(noteService, 'book', 'book-chapter-2', '本章读者批注');
    const annotation = chat.openReflectiveDialogue('book', 'book-chapter-2');
    expect(annotation.thread?.openingTrace?.source).toBe('annotation');
    expect(annotation.openingText).toContain('本章读者批注');
    expect(fake.hits).toBe(0);
  });

  it('persists truncated pause points, resumes threads, enforces idempotency and atomically saves reader insights', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-chat-'));
    roots.push(root);
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    database = openDatabase({ dataDir: initializeDataDir(root), clock });
    makeBook(clock);
    const { chat, fake, noteService } = setup();
    const progress = createReadingProgressService({ db: database.db, clock });
    progress.upsertProgress('book', {
      currentPhysicalPage: 2,
      currentChapterId: 'book-chapter-2',
      scrollRatio: 0.15,
    });
    const snapshot = progress.getProgress('book').pausePoint;
    expect(snapshot?.paragraphIndex).toBe(1);
    expect(snapshot?.firstSentence.length).toBeLessThanOrEqual(40);
    expect(snapshot?.firstSentence).toContain('第二段的正文开头');
    expect(JSON.stringify(snapshot)).not.toMatch(
      /dwell|reread|停留时长|回读次数/i,
    );

    const opening = chat.openReflectiveDialogue('book', 'book-chapter-2');
    expect(opening.thread?.openingTrace?.source).toBe('pause_point');
    expect(opening.openingText).toContain(snapshot!.firstSentence);
    expect(fake.hits).toBe(0);
    const result = await chat.sendMessage(
      opening.thread!.id,
      { requestId: 'turn-1', content: '我读到这里想起了自己的经历。' },
      () => undefined,
    );
    expect(result.content).toBe('我听见你在认真描述自己的感受。');
    expect(result.modelMeta?.modelId).toBe('reader-model');
    expect(result.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cacheHitTokens: 3,
      cacheWriteTokens: 2,
      usageEstimated: false,
    });
    expect(fake.requests[0]?.messages.map((message) => message.role)).toEqual([
      'system',
      'assistant',
      'user',
    ]);
    expect(
      database!.db
        .prepare('SELECT count(*) AS count FROM learning_events')
        .get()?.count,
    ).toBe(0);
    expect((await chat.getThread(opening.thread!.id)).messages).toHaveLength(3);
    expect(
      await chat.sendMessage(
        opening.thread!.id,
        { requestId: 'turn-1', content: '我读到这里想起了自己的经历。' },
        () => undefined,
      ),
    ).toEqual(result);
    expect(() =>
      chat.sendMessage(
        opening.thread!.id,
        { requestId: 'turn-1', content: '另一段内容' },
        () => undefined,
      ),
    ).toThrow(expect.objectContaining({ statusCode: 409 }));

    const messages = (await chat.getThread(opening.thread!.id)).messages;
    const readerMessage = messages.find((message) => message.role === 'user')!;
    expect(() => chat.saveInsight(opening.thread!.id, result.id)).toThrow();
    const otherThread = chat.createThread({
      kind: 'reflective_dialogue',
      bookId: 'book',
    });
    expect(() => chat.saveInsight(otherThread.id, readerMessage.id)).toThrow();
    const saved = chat.saveInsight(
      opening.thread!.id,
      readerMessage.id,
      '我重新编辑后的体悟内容。',
    ).note;
    expect(saved.type).toBe('insight');
    expect(saved.body).toBe('我重新编辑后的体悟内容。');
    expect(saved.anchor).toMatchObject({
      kind: 'quote',
      physicalPage: 2,
      quote: snapshot!.firstSentence.normalize('NFKC'),
    });
    const retrieval = createHybridRetrievalService(database!.db, clock);
    expect(retrieval.searchLocalNotes('重新编辑后的体悟')).toHaveLength(1);
    expect(
      database!.db
        .prepare('SELECT count(*) AS count FROM notes_fts WHERE note_id=?')
        .get(saved.id)?.count,
    ).toBe(1);
    const originalSave = noteService.saveInsightInTx;
    noteService.saveInsightInTx = (...args) => {
      const inserted = originalSave(...args);
      expect(
        database!.db
          .prepare(
            `SELECT n.body FROM notes n JOIN notes_fts f ON n.id=f.note_id WHERE n.id=? AND body_tokens MATCH 'rollback'`,
          )
          .get(inserted.id),
      ).toMatchObject({ body: 'rollback-target' });
      throw new Error('forced after index write');
    };
    expect(() =>
      chat.saveInsight(opening.thread!.id, readerMessage.id, 'rollback-target'),
    ).toThrow('forced after index write');
    expect(
      database!.db
        .prepare(
          "SELECT count(*) AS count FROM notes WHERE body='rollback-target'",
        )
        .get()?.count,
    ).toBe(0);
    expect(
      database!.db
        .prepare(
          "SELECT count(*) AS count FROM notes_fts WHERE body_tokens MATCH 'rollback'",
        )
        .get()?.count,
    ).toBe(0);
  });

  it('rechecks note permission and cancels active model work before retrying', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-chat-'));
    roots.push(root);
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    database = openDatabase({ dataDir: initializeDataDir(root), clock });
    makeBook(clock);
    const { chat, fake, noteService } = setup();
    addMarginNote(noteService, 'book', 'book-chapter-1', '读者的笔记');
    const opening = chat.openReflectiveDialogue('book');
    database!.db
      .prepare('UPDATE runtime_settings SET allow_ai_read_notes=0 WHERE id=1')
      .run();
    await expect(
      chat.sendMessage(
        opening.thread!.id,
        { requestId: 'denied-turn', content: '继续' },
        () => undefined,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(fake.hits).toBe(0);

    database!.db
      .prepare('UPDATE runtime_settings SET allow_ai_read_notes=1 WHERE id=1')
      .run();
    fake.hold = true;
    const pending = chat.sendMessage(
      opening.thread!.id,
      { requestId: 'cancel-turn', content: '这条消息会取消' },
      () => undefined,
    );
    expect(chat.cancel(opening.thread!.id, 'cancel-turn')).toBe(true);
    await expect(pending).rejects.toThrow(/cancel|abort/i);
    fake.hold = false;
    const retried = await chat.sendMessage(
      opening.thread!.id,
      { requestId: 'cancel-turn', content: '这条消息会取消' },
      () => undefined,
    );
    expect(retried.role).toBe('assistant');
    expect(fake.hits).toBe(2);
  });
});
