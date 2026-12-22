import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseStructuredModelOutput, type ChapterSource } from '@qiandu/shared';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  classifyPageExcluded,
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

type SectionReviewResult =
  | {
      readonly status: 'applied';
      readonly sections: ReadonlyMap<
        number,
        { readonly kind: SectionKind; readonly confidence: number }
      >;
    }
  | {
      readonly status: 'fallback' | 'skipped';
      readonly reason: string;
    };

const OPENING_EXCERPT_CHARS = 300;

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
  const start = fields?.prepStartPhysicalPage ?? chapter.startPhysicalPage;
  const end = fields?.prepEndPhysicalPage ?? chapter.endPhysicalPage;
  if (start === null || end === null || end < start) return '';
  let selected = pages
    .filter((page) => page.physicalPage >= start && page.physicalPage <= end)
    .sort((left, right) => left.physicalPage - right.physicalPage);
  if (chapter.source === 'fallback')
    selected = selected.filter(
      (page) => !classifyPageExcluded(page.canonicalText),
    );
  return selected
    .map((page) => page.canonicalText)
    .filter((text) => text.trim().length > 0)
    .join('\n')
    .slice(0, OPENING_EXCERPT_CHARS);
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
  const input = {
    bookTitle,
    chapters: sorted.map((chapter) => ({
      chapterIndex: chapter.chapterIndex,
      title: chapter.title,
      level: chapter.level,
      startPhysicalPage: chapter.startPhysicalPage,
      endPhysicalPage: chapter.endPhysicalPage,
      opening: chapterOpening(
        chapter,
        pages,
        ruleFields.get(chapter.chapterIndex),
      ),
    })),
  };
  const template = loadPromptTemplate(appRoot, 'section-classify', promptsDir);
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
    return {
      status: 'fallback',
      reason: classificationFailureReason(error),
    };
  }
  const parsed = parseStructuredModelOutput(
    response.text,
    validateSectionClassification,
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
  const sections = new Map<
    number,
    { readonly kind: SectionKind; readonly confidence: number }
  >();
  for (const section of parsed.value.sections) {
    if (!ruleFields.has(section.chapterIndex))
      return { status: 'fallback', reason: 'INVALID_OUTPUT (unknown chapter)' };
    if (sections.has(section.chapterIndex))
      return {
        status: 'fallback',
        reason: 'INVALID_OUTPUT (duplicate chapter)',
      };
    sections.set(section.chapterIndex, {
      kind: section.kind,
      confidence:
        section.confidence ??
        ruleFields.get(section.chapterIndex)?.kindConfidence ??
        0.8,
    });
  }
  if ([...ruleFields.keys()].some((index) => !sections.has(index)))
    return {
      status: 'fallback',
      reason: 'INVALID_OUTPUT (missing chapter)',
    };
  return { status: 'applied', sections };
}
