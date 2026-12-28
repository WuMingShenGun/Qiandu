import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createManualClock, type PdfParagraph } from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import type {
  ChapterDetectionReport,
  ChapterPageInput,
} from '../library/chapter-detector.ts';
import { createModelCatalogService } from '../models/catalog-service.ts';
import { createModelGatewayService } from '../models/gateway-service.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  needsAiChapterRecognition,
  recognizeBookChaptersWithAi,
} from './chapter-recognition.ts';

const APP_ROOT = resolve(import.meta.dirname, '../../../..');
const tempDirs: string[] = [];
const activeDbs: QianduDatabase[] = [];
const activeServers: Server[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((res) => server.close(() => res()));
  }
  while (activeDbs.length > 0) {
    activeDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makePage(
  physicalPage: number,
  text: string,
  fontSize = 12,
): ChapterPageInput {
  const para: PdfParagraph = {
    index: 0,
    text,
    startOffset: 0,
    endOffset: text.length,
    yTop: 700,
    yBottom: 680,
    fontSize,
    lineCount: 1,
  };
  return {
    physicalPage,
    printedPage: String(physicalPage),
    canonicalText: text,
    paragraphs: [para],
  };
}

async function createRuntimeWithStub(replyText: string) {
  let hits = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: replyText },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        }),
      );
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;

  const dir = mkdtempSync(join(tmpdir(), 'qiandu-chap-ai-'));
  tempDirs.push(dir);
  const clock = createManualClock('2026-12-25T00:00:00.000Z');
  const dataDir = initializeDataDir(dir);
  const database = openDatabase({ dataDir, clock });
  activeDbs.push(database);

  const cipher = createSecretCipher(Buffer.alloc(32, 7));
  const redactor = createSecretRedactor();
  const catalog = createModelCatalogService({
    db: database.db,
    clock,
    cipher,
    redactor,
  });
  const provider = catalog.createProvider({
    displayName: 'Local Stub',
    defaultProtocol: 'openai-chat',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-test-1234567890abcdef',
    enabled: true,
  });
  const model = catalog.createModel({
    providerId: provider.id,
    modelId: 'fast-model',
    displayName: 'Fast Model',
    tier: 'fast',
    contextWindow: 128000,
    maxOutput: 4096,
    inputModalities: ['text'],
    reasoningLevels: ['low'],
    enabled: true,
  });
  catalog.confirmModelCapabilities(model.id, {
    contextWindow: 128000,
    maxOutput: 4096,
    inputModalities: ['text'],
    reasoningLevels: ['low'],
  });
  const gateway = createModelGatewayService({
    db: database.db,
    clock,
    catalogService: catalog,
    redactor,
  });

  database.db
    .prepare(
      `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, allow_outbound_content, page_count, import_status, created_at, updated_at)
       VALUES ('book_1', 'hash1', 'Essays on Flow', 'flow.pdf', 1000, 'books/book_1/original.pdf', 1, 25, 'readable', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    )
    .run();

  return {
    db: database.db,
    gateway,
    getHits: () => hits,
  };
}

describe('AI chapter recognition & local verification', () => {
  it('triggers AI only when deterministic detection is weak or fallback, never for valid outlines or verified TOCs', () => {
    const pages = Array.from({ length: 30 }, (_, i) =>
      makePage(i + 1, `Body text ${i + 1}`),
    );
    const outlineReport: ChapterDetectionReport = {
      chapters: [
        {
          chapterIndex: 0,
          title: 'Ch 1',
          level: 1,
          startPhysicalPage: 1,
          endPhysicalPage: 15,
          startPrintedPage: '1',
          endPrintedPage: '15',
          source: 'outline',
          confidence: 0.95,
        },
        {
          chapterIndex: 1,
          title: 'Ch 2',
          level: 1,
          startPhysicalPage: 16,
          endPhysicalPage: 30,
          startPrintedPage: '16',
          endPrintedPage: '30',
          source: 'outline',
          confidence: 0.95,
        },
      ],
      method: 'outline',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };
    expect(needsAiChapterRecognition(outlineReport, pages)).toBe(false);

    const verifiedTocReport: ChapterDetectionReport = {
      ...outlineReport,
      method: 'toc',
      tocPages: [2],
      tocVerifiedCount: 2,
    };
    expect(needsAiChapterRecognition(verifiedTocReport, pages)).toBe(false);

    const fallbackReport: ChapterDetectionReport = {
      ...outlineReport,
      method: 'fallback',
    };
    expect(needsAiChapterRecognition(fallbackReport, pages)).toBe(true);

    const densePages = Array.from({ length: 80 }, (_, i) =>
      makePage(i + 1, `Page ${i + 1}`),
    );
    const denseFlatOutlineReport: ChapterDetectionReport = {
      chapters: Array.from({ length: 40 }, (_, i) => ({
        chapterIndex: i,
        title: `Topic Note ${i + 1}`,
        level: 1,
        startPhysicalPage: i * 2 + 1,
        endPhysicalPage: i * 2 + 2,
        startPrintedPage: String(i * 2 + 1),
        endPrintedPage: String(i * 2 + 2),
        source: 'outline',
        confidence: 0.95,
      })),
      method: 'outline',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };
    expect(needsAiChapterRecognition(denseFlatOutlineReport, densePages)).toBe(
      true,
    );
  });

  it('verifies AI chapters locally, snaps ±1 pages, and drops hallucinated entries without discarding grounded ones', async () => {
    const reply = JSON.stringify({
      chapters: [
        { title: 'The Art of Attention', startPhysicalPage: 4, level: 1 },
        // Off by 1 page: actually starts on page 12
        { title: 'Deep Engagement at Work', startPhysicalPage: 11, level: 1 },
        // Hallucinated chapter not present anywhere
        { title: 'Imaginary Phantom Chapter', startPhysicalPage: 18, level: 1 },
        { title: 'Living with Purpose', startPhysicalPage: 20, level: 1 },
      ],
    });
    const { db, gateway, getHits } = await createRuntimeWithStub(reply);

    const pages: ChapterPageInput[] = Array.from({ length: 25 }, (_, i) => {
      const p = i + 1;
      if (p === 2) {
        return makePage(
          p,
          'Contents\nThe Art of Attention\nDeep Engagement at Work\nLiving with Purpose',
        );
      }
      if (p === 4)
        return makePage(p, 'The Art of Attention\nWe focus our mind.', 20);
      if (p === 12)
        return makePage(p, 'Deep Engagement at Work\nWork shapes flow.', 20);
      if (p === 20)
        return makePage(p, 'Living with Purpose\nClosing reflections.', 20);
      return makePage(p, 'Ordinary essay body paragraph about daily life.');
    });

    const result = await recognizeBookChaptersWithAi({
      db,
      gateway,
      appRoot: APP_ROOT,
      bookId: 'book_1',
      bookTitle: 'Essays on Flow',
      pages,
      deterministicReport: {
        chapters: [],
        method: 'fallback',
        outlineRejectedAsJunk: false,
        tocPages: [2],
        tocVerifiedCount: 0,
      },
    });

    expect(getHits()).toBe(1);
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.droppedCount).toBe(1);
    expect(
      result.chapters.map((c) => ({
        title: c.title,
        start: c.startPhysicalPage,
        end: c.endPhysicalPage,
      })),
    ).toEqual([
      { title: 'The Art of Attention', start: 4, end: 11 },
      { title: 'Deep Engagement at Work', start: 12, end: 19 },
      { title: 'Living with Purpose', start: 20, end: 25 },
    ]);
  });

  it('respects book outbound authorization and AI master switch without hitting upstream', async () => {
    const { db, gateway, getHits } = await createRuntimeWithStub(
      JSON.stringify({ chapters: [] }),
    );
    const pages = Array.from({ length: 10 }, (_, i) =>
      makePage(i + 1, `Page ${i + 1}`),
    );
    const deterministicReport: ChapterDetectionReport = {
      chapters: [],
      method: 'fallback',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };

    db.prepare('UPDATE books SET allow_outbound_content = 0 WHERE id = ?').run(
      'book_1',
    );
    const blockedBook = await recognizeBookChaptersWithAi({
      db,
      gateway,
      appRoot: APP_ROOT,
      bookId: 'book_1',
      bookTitle: 'Essays on Flow',
      pages,
      deterministicReport,
    });
    expect(blockedBook).toEqual({
      status: 'skipped',
      reason: 'book_not_authorized',
    });

    db.prepare('UPDATE books SET allow_outbound_content = 1 WHERE id = ?').run(
      'book_1',
    );
    db.prepare('UPDATE runtime_settings SET ai_enabled = 0 WHERE id = 1').run();
    const blockedGlobal = await recognizeBookChaptersWithAi({
      db,
      gateway,
      appRoot: APP_ROOT,
      bookId: 'book_1',
      bookTitle: 'Essays on Flow',
      pages,
      deterministicReport,
    });
    expect(blockedGlobal).toEqual({ status: 'skipped', reason: 'ai_off' });
    expect(getHits()).toBe(0);
  });
});
