import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseStructuredModelOutput, type ChapterSource } from '@qiandu/shared';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  chapterOwnPageCount,
  classifyPageExcluded,
  findChaptersWithChildren,
  type SectionFields,
  type SectionKind,
} from '../library/section-classifier.ts';
import { loadPromptTemplate } from './prompt-registry.ts';
import { validateSectionClassification } from './prep-schemas.ts';

interface SectionReviewChapter {
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly source: ChapterSource;
}

interface SectionReviewPage {
  readonly physicalPage: number;
  readonly canonicalText: string;
}

interface SectionReviewChapterPayload {
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly ownPageCount: number;
  readonly hasChildren: boolean;
  readonly opening: string;
}

type SectionReviewResult =
  | {
      readonly status: 'applied';
      readonly sections: ReadonlyMap<
        number,
        { readonly kind: SectionKind; readonly confidence: number }
      >;
      readonly partialFailureReason?: string;
    }
  | {
      readonly status: 'fallback' | 'skipped';
      readonly reason: string;
    };

const OPENING_MAX_PAGES = 2;
const OPENING_EXCERPT_CHARS = 2400;
const MAX_CHAPTERS_PER_BATCH = 40;
const MAX_BATCH_CHARS = 24_000;

function classificationFailureReason(error: unknown): string {
  if (error instanceof ModelServiceError)
    return error.upstreamCode ?? error.code;
  return 'CLASSIFY_FAILED';
}

function chapterOpening(
  chapter: SectionReviewChapter,
  pages: readonly SectionReviewPage[],
  fields: SectionFields | undefined,
): string {
  const start = fields
    ? fields.prepStartPhysicalPage
    : chapter.startPhysicalPage;
  const end = fields ? fields.prepEndPhysicalPage : chapter.endPhysicalPage;
  if (start === null || end === null || end < start) return '';
  let selected = pages
    .filter((page) => page.physicalPage >= start && page.physicalPage <= end)
    .sort((left, right) => left.physicalPage - right.physicalPage);
  if (chapter.source === 'fallback')
    selected = selected.filter(
      (page) => !classifyPageExcluded(page.canonicalText),
    );
  return selected
    .slice(0, OPENING_MAX_PAGES)
    .map((page) => page.canonicalText)
    .filter((text) => text.trim().length > 0)
    .join('\n')
    .slice(0, OPENING_EXCERPT_CHARS);
}

function buildSectionBatches(
  payloads: readonly SectionReviewChapterPayload[],
): SectionReviewChapterPayload[][] {
  const batches: SectionReviewChapterPayload[][] = [];
  let current: SectionReviewChapterPayload[] = [];
  let currentChars = 0;

  for (const item of payloads) {
    const itemChars = JSON.stringify(item).length;
    if (
      current.length > 0 &&
      (current.length >= MAX_CHAPTERS_PER_BATCH ||
        currentChars + itemChars > MAX_BATCH_CHARS)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += itemChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function reviewBookSections(options: {
  readonly db: DatabaseSync;
  readonly gateway?: ModelGatewayService;
  readonly appRoot?: string;
  readonly promptsDir?: string;
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapters: readonly SectionReviewChapter[];
  readonly pages: readonly SectionReviewPage[];
  readonly ruleFields: ReadonlyMap<number, SectionFields>;
  readonly signal?: AbortSignal;
}): Promise<SectionReviewResult> {
  const {
    db,
    gateway,
    appRoot,
    promptsDir,
    bookId,
    bookTitle,
    chapters,
    pages,
    ruleFields,
  } = options;
  const bookRow = db
    .prepare(
      'SELECT allow_outbound_content FROM books WHERE id=? AND deleted_at IS NULL',
    )
    .get(bookId) as { readonly allow_outbound_content: number } | undefined;
  if (!bookRow || bookRow.allow_outbound_content !== 1)
    return { status: 'skipped', reason: 'book_not_authorized' };
  if (!gateway || !appRoot)
    return { status: 'skipped', reason: 'gateway_unavailable' };
  if (chapters.length === 0)
    return { status: 'skipped', reason: 'no_chapters' };

  const sorted = [...chapters].sort(
    (left, right) => left.chapterIndex - right.chapterIndex,
  );
  const parents = findChaptersWithChildren(sorted);
  const payloads: SectionReviewChapterPayload[] = sorted.map((chapter) => {
    const fields = ruleFields.get(chapter.chapterIndex);
    const ownPageCount = fields
      ? chapterOwnPageCount(fields)
      : Math.max(0, chapter.endPhysicalPage - chapter.startPhysicalPage + 1);
    return {
      chapterIndex: chapter.chapterIndex,
      title: chapter.title,
      level: chapter.level,
      startPhysicalPage: chapter.startPhysicalPage,
      endPhysicalPage: chapter.endPhysicalPage,
      ownPageCount,
      hasChildren: parents.has(chapter.chapterIndex),
      opening: chapterOpening(chapter, pages, fields),
    };
  });

  const batches = buildSectionBatches(payloads);
  const template = loadPromptTemplate(appRoot, 'section-classify', promptsDir);
  const appliedSections = new Map<
    number,
    { readonly kind: SectionKind; readonly confidence: number }
  >();
  const failedReasons: string[] = [];

  for (const [index, batch] of batches.entries()) {
    if (options.signal?.aborted) {
      return { status: 'fallback', reason: 'ABORTED' };
    }
    const input =
      batches.length > 1
        ? {
            bookTitle,
            batchIndex: index + 1,
            batchCount: batches.length,
            totalChapters: sorted.length,
            chapters: batch,
          }
        : {
            bookTitle,
            chapters: batch,
          };
    const content = `${template}\n\nINPUT JSON\n${JSON.stringify(input)}`;
    const requestId = `section-classify_${bookId}_${createHash('sha256')
      .update(content)
      .digest('hex')
      .slice(0, 12)}`;
    let response;
    try {
      response = await gateway.invoke(
        {
          bookId,
          taskType: 'classify',
          requestId,
          messages: [{ role: 'user', content }],
        },
        { signal: options.signal, ephemeral: true },
      );
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        return { status: 'fallback', reason: 'ABORTED' };
      }
      failedReasons.push(classificationFailureReason(error));
      continue;
    }
    if (options.signal?.aborted) {
      return { status: 'fallback', reason: 'ABORTED' };
    }

    const parsed = parseStructuredModelOutput(
      response.text,
      validateSectionClassification,
    );
    if (!parsed.ok) {
      const detail = parsed.validationErrors[0];
      failedReasons.push(
        detail
          ? `INVALID_OUTPUT (${detail.path}: ${detail.message})`
          : 'INVALID_OUTPUT',
      );
      continue;
    }

    const expectedIndices = new Set(
      batch.map((chapter) => chapter.chapterIndex),
    );
    const batchSections = new Map<
      number,
      { readonly kind: SectionKind; readonly confidence: number }
    >();
    let batchError: string | null = null;
    for (const section of parsed.value.sections) {
      if (!expectedIndices.has(section.chapterIndex)) {
        batchError = 'INVALID_OUTPUT (unknown chapter)';
        break;
      }
      if (batchSections.has(section.chapterIndex)) {
        batchError = 'INVALID_OUTPUT (duplicate chapter)';
        break;
      }
      batchSections.set(section.chapterIndex, {
        kind: section.kind,
        confidence:
          section.confidence ??
          ruleFields.get(section.chapterIndex)?.kindConfidence ??
          0.8,
      });
    }
    if (
      !batchError &&
      [...expectedIndices].some(
        (chapterIndex) => !batchSections.has(chapterIndex),
      )
    ) {
      batchError = 'INVALID_OUTPUT (missing chapter)';
    }
    if (batchError) {
      failedReasons.push(batchError);
      continue;
    }
    for (const [chapterIndex, verdict] of batchSections) {
      appliedSections.set(chapterIndex, verdict);
    }
  }

  if (appliedSections.size === 0) {
    return {
      status: 'fallback',
      reason: failedReasons[0] ?? 'CLASSIFY_FAILED',
    };
  }
  return failedReasons.length > 0
    ? {
        status: 'applied',
        sections: appliedSections,
        partialFailureReason: failedReasons.join('; '),
      }
    : { status: 'applied', sections: appliedSections };
}
