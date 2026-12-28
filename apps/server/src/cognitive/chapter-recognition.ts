import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseStructuredModelOutput } from '@qiandu/shared';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  buildDetectedChapters,
  normalizeHeadingMatchKey,
  type ChapterDetectionReport,
  type ChapterPageInput,
  type DetectedChapter,
  type RawChapterAnchor,
} from '../library/chapter-detector.ts';
import { isFragmentedUnhierarchicalOutline } from '../library/chapter-granularity.ts';
import { loadPromptTemplate } from './prompt-registry.ts';
import { validateChapterRecognition } from './prep-schemas.ts';

const MAX_TOC_CHARS = 10_000;
const MAX_CANDIDATE_PAGES = 50;
const MAX_CANDIDATE_CHARS = 14_000;
const CANDIDATE_EXCERPT_CHARS = 320;

type AiChapterRecognitionResult =
  | {
      readonly status: 'applied';
      readonly chapters: DetectedChapter[];
      readonly droppedCount: number;
    }
  | {
      readonly status: 'fallback' | 'skipped';
      readonly reason: string;
    };

function recognitionFailureReason(error: unknown): string {
  if (error instanceof ModelServiceError) {
    return error.upstreamCode ?? error.code;
  }
  return 'CHAPTER_RECOGNIZE_FAILED';
}

function pageTextOf(page: ChapterPageInput): string {
  if (typeof page.canonicalText === 'string' && page.canonicalText.length > 0) {
    return page.canonicalText;
  }
  return page.paragraphs.map((paragraph) => paragraph.text).join('\n');
}

function estimateBodyFontSize(pages: readonly ChapterPageInput[]): number {
  const sizes: number[] = [];
  for (const page of pages) {
    for (const para of page.paragraphs) {
      if (para.text.length >= 16) sizes.push(para.fontSize);
    }
  }
  if (sizes.length === 0) return 12;
  sizes.sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] ?? 12;
}

export function needsAiChapterRecognition(
  report: ChapterDetectionReport,
  pages: readonly ChapterPageInput[],
): boolean {
  if (pages.length < 5) return false;
  if (report.method === 'outline') {
    return isFragmentedUnhierarchicalOutline(report.chapters, pages.length);
  }

  if (report.method === 'toc') {
    const firstStart = report.chapters[0]?.startPhysicalPage ?? pages.length;
    const coverage = (pages.length - firstStart + 1) / pages.length;
    if (
      report.tocVerifiedCount >= 2 &&
      report.chapters.length >= 2 &&
      coverage >= 0.45
    ) {
      return false;
    }
    return true;
  }

  if (report.method === 'fallback') {
    return true;
  }

  // Printed TOC pages were detected, yet deterministic TOC parsing failed to verify them.
  if (report.tocPages.length > 0) {
    return true;
  }

  // Heuristic chapters exist — inspect for suspicious patterns.
  if (report.chapters.length < 2 && pages.length > 20) {
    return true;
  }

  const spans = report.chapters.map(
    (ch) => ch.endPhysicalPage - ch.startPhysicalPage + 1,
  );
  const avgSpan =
    spans.reduce((sum, span) => sum + span, 0) / Math.max(1, spans.length);
  if (report.chapters.length >= 3 && avgSpan < 2.5) {
    return true;
  }

  const firstStart = report.chapters[0]?.startPhysicalPage ?? 1;
  if (pages.length > 30 && firstStart > pages.length * 0.45) {
    return true;
  }

  const maxSpan = Math.max(...spans, 0);
  if (pages.length > 40 && maxSpan > Math.max(60, pages.length * 0.65)) {
    return true;
  }

  return false;
}

function buildTocInput(
  pages: readonly ChapterPageInput[],
  tocPages: readonly number[],
): Array<{ readonly physicalPage: number; readonly text: string }> {
  const pageByNumber = new Map(pages.map((p) => [p.physicalPage, p]));
  const targetNums =
    tocPages.length > 0
      ? tocPages
      : pages.slice(0, Math.min(10, pages.length)).map((p) => p.physicalPage);

  const result: Array<{
    readonly physicalPage: number;
    readonly text: string;
  }> = [];
  let totalChars = 0;

  for (const num of targetNums) {
    const page = pageByNumber.get(num);
    if (!page) continue;
    const raw = pageTextOf(page).trim();
    if (!raw) continue;
    const budget = MAX_TOC_CHARS - totalChars;
    if (budget <= 100) break;
    const text = raw.slice(0, Math.min(1800, budget));
    result.push({ physicalPage: num, text });
    totalChars += text.length;
  }

  return result;
}

function buildCandidatePagesInput(
  pages: readonly ChapterPageInput[],
  tocPages: readonly number[],
): Array<{ readonly physicalPage: number; readonly excerpt: string }> {
  const tocSet = new Set(tocPages);
  const bodyFontSize = estimateBodyFontSize(pages);
  const scored: Array<{
    readonly page: ChapterPageInput;
    readonly score: number;
    readonly excerpt: string;
  }> = [];

  for (const page of pages) {
    if (tocSet.has(page.physicalPage)) continue;
    const text = pageTextOf(page).trim();
    if (!text) continue;

    const topParas = page.paragraphs.slice(0, 3);
    const firstPara = topParas[0];
    let score = 0;
    if (
      topParas.some(
        (p) => p.fontSize >= bodyFontSize * 1.25 && p.text.trim().length <= 80,
      )
    ) {
      score += 3;
    }
    if (
      firstPara &&
      firstPara.text.trim().length >= 2 &&
      firstPara.text.trim().length <= 50 &&
      !/[。！？.!?]$/.test(firstPara.text.trim())
    ) {
      score += 2;
    }
    if (text.length <= 500) {
      score += 1;
    }
    if (
      topParas.some((p) =>
        /(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]|chapter\s+\d+|part\s+(?:\d+|[ivxlcdm]+)|序言?|前言|引言|导论|绪论|结语|后记|附录|preface|introduction|epilogue|afterword|conclusion)/i.test(
          p.text,
        ),
      )
    ) {
      score += 4;
    }

    if (score > 0) {
      const excerpt = (
        topParas.length > 0
          ? topParas.map((p) => p.text.trim()).join('\n')
          : text
      ).slice(0, CANDIDATE_EXCERPT_CHARS);
      scored.push({ page, score, excerpt });
    }
  }

  // Keep highest-scoring candidates, then sort back into physical page order.
  scored.sort(
    (a, b) => b.score - a.score || a.page.physicalPage - b.page.physicalPage,
  );
  const selected = scored
    .slice(0, MAX_CANDIDATE_PAGES)
    .sort((a, b) => a.page.physicalPage - b.page.physicalPage);

  const output: Array<{
    readonly physicalPage: number;
    readonly excerpt: string;
  }> = [];
  let totalChars = 0;
  for (const item of selected) {
    if (totalChars + item.excerpt.length > MAX_CANDIDATE_CHARS) break;
    output.push({
      physicalPage: item.page.physicalPage,
      excerpt: item.excerpt,
    });
    totalChars += item.excerpt.length;
  }
  return output;
}

function titleMatchesText(title: string, text: string): boolean {
  const normText = normalizeHeadingMatchKey(text);
  if (!normText) return false;

  const normTitle = normalizeHeadingMatchKey(title);
  if (normTitle.length >= 2 && normText.includes(normTitle)) {
    return true;
  }

  // Strip leading chapter marker and check core title.
  const core = title
    .replace(
      /^(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]|(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+)|(?:\d+(?:\.\d+)?))\s*[:：、.·\-—]?\s*/i,
      '',
    )
    .trim();
  const normCore = normalizeHeadingMatchKey(core);
  if (normCore.length >= 3 && normText.includes(normCore)) {
    return true;
  }

  // Token overlap for longer titles (handles minor OCR character errors).
  const latinWords = core
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  if (latinWords.length >= 2) {
    const matched = latinWords.filter((w) => normText.includes(w)).length;
    if (matched / latinWords.length >= 0.5) return true;
  }

  // CJK bigram overlap for OCR resilience.
  const cjkChars = [...normCore].filter((ch) => /\p{Script=Han}/u.test(ch));
  if (cjkChars.length >= 4) {
    let hitBigrams = 0;
    const totalBigrams = cjkChars.length - 1;
    for (let i = 0; i < totalBigrams; i += 1) {
      const bigram = `${cjkChars[i]}${cjkChars[i + 1]}`;
      if (normText.includes(bigram)) hitBigrams += 1;
    }
    if (hitBigrams / totalBigrams >= 0.5) return true;
  }

  // Chapter marker match on opener text (e.g. "第一章" when title is split or OCR-noisy).
  const cnMarker = title.match(
    /^第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]/,
  );
  if (cnMarker) {
    const normMarker = normalizeHeadingMatchKey(cnMarker[0]);
    if (normMarker && normText.includes(normMarker)) return true;
  }
  const enMarker = title.match(
    /^(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+)\b/i,
  );
  if (enMarker) {
    const normMarker = normalizeHeadingMatchKey(enMarker[0]);
    if (normMarker && normText.includes(normMarker)) return true;
  }

  return false;
}

function verifyAiRecognizedChapters(options: {
  readonly rawChapters: readonly {
    readonly title: string;
    readonly startPhysicalPage: number;
    readonly level: number;
  }[];
  readonly pages: readonly ChapterPageInput[];
  readonly tocPages: readonly number[];
}): { readonly anchors: RawChapterAnchor[]; readonly droppedCount: number } {
  const { rawChapters, pages, tocPages } = options;
  const totalPages = pages.length;
  const pageByNumber = new Map(pages.map((p) => [p.physicalPage, p]));
  const tocSet = new Set(tocPages);
  const lastTocPage = tocPages.length > 0 ? tocPages[tocPages.length - 1]! : 0;
  const combinedTocText = tocPages
    .map((num) => {
      const page = pageByNumber.get(num);
      return page ? pageTextOf(page) : '';
    })
    .join('\n');

  interface CandidateAnchor {
    readonly title: string;
    readonly level: number;
    readonly startPhysicalPage: number;
    readonly bodyGrounded: boolean;
    readonly tocGrounded: boolean;
  }

  const candidates: CandidateAnchor[] = [];
  let droppedCount = 0;
  const seenKeys = new Set<string>();

  for (const item of rawChapters) {
    const title = item.title.replace(/\s+/g, ' ').trim();
    if (
      title.length === 0 ||
      title.length > 120 ||
      item.startPhysicalPage < 1 ||
      item.startPhysicalPage > totalPages
    ) {
      droppedCount += 1;
      continue;
    }

    // Do not accept TOC pages themselves as body chapter anchors.
    if (tocSet.has(item.startPhysicalPage)) {
      droppedCount += 1;
      continue;
    }

    let resolvedPage = item.startPhysicalPage;
    let bodyGrounded = false;
    const exactPage = pageByNumber.get(resolvedPage);
    if (exactPage && titleMatchesText(title, pageTextOf(exactPage))) {
      bodyGrounded = true;
    } else {
      for (const delta of [-1, 1] as const) {
        const neighborNum = resolvedPage + delta;
        if (
          neighborNum < 1 ||
          neighborNum > totalPages ||
          tocSet.has(neighborNum)
        ) {
          continue;
        }
        const neighbor = pageByNumber.get(neighborNum);
        if (neighbor && titleMatchesText(title, pageTextOf(neighbor))) {
          resolvedPage = neighborNum;
          bodyGrounded = true;
          break;
        }
      }
    }

    const tocGrounded =
      combinedTocText.length > 0 &&
      resolvedPage > lastTocPage &&
      titleMatchesText(title, combinedTocText);

    if (!bodyGrounded && !tocGrounded) {
      droppedCount += 1;
      continue;
    }

    const dedupeKey = `${resolvedPage}:${normalizeHeadingMatchKey(title)}`;
    if (seenKeys.has(dedupeKey)) {
      droppedCount += 1;
      continue;
    }
    seenKeys.add(dedupeKey);

    candidates.push({
      title,
      level: item.level === 2 ? 2 : 1,
      startPhysicalPage: resolvedPage,
      bodyGrounded,
      tocGrounded,
    });
  }

  const bodyGroundedCount = candidates.filter((c) => c.bodyGrounded).length;
  // Require at least 2 body-grounded entries (or 1 for short books) before accepting TOC-only entries.
  const allowTocOnly =
    bodyGroundedCount >= Math.min(2, candidates.length) &&
    bodyGroundedCount > 0;
  const accepted = candidates.filter(
    (c) => c.bodyGrounded || (allowTocOnly && c.tocGrounded),
  );
  droppedCount += candidates.length - accepted.length;

  accepted.sort((a, b) => a.startPhysicalPage - b.startPhysicalPage);

  // Sanity check: minimum count and non-degenerate distribution.
  const minCount = totalPages <= 20 ? 1 : 2;
  if (accepted.length < minCount) {
    return { anchors: [], droppedCount: rawChapters.length };
  }

  const distinctPages = new Set(accepted.map((a) => a.startPhysicalPage));
  if (totalPages >= 10 && distinctPages.size === 1) {
    return { anchors: [], droppedCount: rawChapters.length };
  }
  if (
    totalPages >= 10 &&
    accepted.length >= Math.max(10, Math.floor(totalPages * 0.7))
  ) {
    return { anchors: [], droppedCount: rawChapters.length };
  }

  return {
    anchors: accepted.map((item, order) => ({
      title: item.title,
      level: item.level,
      startPhysicalPage: item.startPhysicalPage,
      order,
    })),
    droppedCount,
  };
}

export async function recognizeBookChaptersWithAi(options: {
  readonly db: DatabaseSync;
  readonly gateway?: ModelGatewayService;
  readonly appRoot?: string;
  readonly promptsDir?: string;
  readonly bookId: string;
  readonly bookTitle: string;
  readonly pages: readonly ChapterPageInput[];
  readonly deterministicReport: ChapterDetectionReport;
  readonly signal?: AbortSignal;
}): Promise<AiChapterRecognitionResult> {
  const {
    db,
    gateway,
    appRoot,
    promptsDir,
    bookId,
    bookTitle,
    pages,
    deterministicReport,
    signal,
  } = options;

  const settingsRow = db
    .prepare('SELECT ai_enabled FROM runtime_settings WHERE id = 1')
    .get() as { readonly ai_enabled?: number } | undefined;
  if (settingsRow && settingsRow.ai_enabled === 0) {
    return { status: 'skipped', reason: 'ai_off' };
  }

  const bookRow = db
    .prepare(
      'SELECT allow_outbound_content FROM books WHERE id=? AND deleted_at IS NULL',
    )
    .get(bookId) as { readonly allow_outbound_content: number } | undefined;
  if (!bookRow || bookRow.allow_outbound_content !== 1) {
    return { status: 'skipped', reason: 'book_not_authorized' };
  }
  if (!gateway || !appRoot) {
    return { status: 'skipped', reason: 'gateway_unavailable' };
  }
  if (pages.length === 0) {
    return { status: 'skipped', reason: 'no_pages' };
  }

  const tocInput = buildTocInput(pages, deterministicReport.tocPages);
  const candidatePages = buildCandidatePagesInput(
    pages,
    deterministicReport.tocPages,
  );
  if (tocInput.length === 0 && candidatePages.length === 0) {
    return { status: 'skipped', reason: 'no_text_evidence' };
  }

  const template = loadPromptTemplate(appRoot, 'chapter-recognize', promptsDir);
  const payload = {
    bookTitle,
    totalPages: pages.length,
    tocPages: tocInput,
    candidatePages,
  };
  const content = `${template}\n\nINPUT JSON\n${JSON.stringify(payload)}`;
  const requestId = `chapter-recognize_${bookId}_${createHash('sha256')
    .update(content)
    .digest('hex')
    .slice(0, 12)}`;

  let response;
  try {
    response = await gateway.invoke(
      {
        bookId,
        taskType: 'parse',
        requestId,
        messages: [{ role: 'user', content }],
      },
      { signal, ephemeral: true },
    );
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      return { status: 'fallback', reason: 'ABORTED' };
    }
    return { status: 'fallback', reason: recognitionFailureReason(error) };
  }

  if (signal?.aborted) {
    return { status: 'fallback', reason: 'ABORTED' };
  }

  const parsed = parseStructuredModelOutput(
    response.text,
    validateChapterRecognition,
  );
  if (!parsed.ok) {
    const detail = parsed.validationErrors[0];
    return {
      status: 'fallback',
      reason: detail
        ? `INVALID_OUTPUT (${detail.path}: ${detail.message})`
        : 'INVALID_OUTPUT',
    };
  }

  const verified = verifyAiRecognizedChapters({
    rawChapters: parsed.value.chapters,
    pages,
    tocPages: deterministicReport.tocPages,
  });
  if (verified.anchors.length === 0) {
    return { status: 'fallback', reason: 'UNVERIFIED_CHAPTERS' };
  }

  return {
    status: 'applied',
    chapters: buildDetectedChapters(verified.anchors, pages, 'heuristic', 0.85),
    droppedCount: verified.droppedCount,
  };
}
