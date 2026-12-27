import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LIBRARY_API_ROUTES,
  COGNITIVE_API_ROUTES,
  COGNITIVE_PREP_API_ROUTES,
  SECTION_KINDS,
  type SectionKind,
  type TriggerBookPrepResponse,
  type UpdateChapterPrepEnabledRequest,
  type UpdateChapterSectionKindRequest,
} from '@qiandu/shared';
import type { PrepOrchestrator } from '../cognitive/prep-orchestrator.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { decodePathSegment } from './library-router.ts';
import { readJsonBody } from './json-body.ts';

function invalid(message: string): never {
  throw new LibraryServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message,
  });
}

function parseId(segment: string, label: string) {
  const id = decodePathSegment(segment, label);
  if (!id.trim() || id.includes('/') || id.includes('\0'))
    invalid(`Invalid ${label}.`);
  return id;
}

export async function handlePrepRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  prep: PrepOrchestrator,
  respond: ApiResponseHelpers,
) {
  const prefix = `${LIBRARY_API_ROUTES.books}/`;
  if (!pathname.startsWith(prefix)) return false;
  const segments = pathname.slice(prefix.length).split('/');
  const routeShape =
    prefix +
    segments
      .map((value, index) =>
        index === 0
          ? ':bookId'
          : index === 2 && segments[1] === 'chapters'
            ? ':chapterId'
            : value,
      )
      .join('/');
  const chapterRerun =
    routeShape === COGNITIVE_PREP_API_ROUTES.rerunChapterPrep;
  const chapterSectionKind =
    routeShape === COGNITIVE_PREP_API_ROUTES.chapterSectionKind;
  const chapterPrepEnabled =
    routeShape === COGNITIVE_PREP_API_ROUTES.chapterPrepEnabled;
  const structure = routeShape === COGNITIVE_PREP_API_ROUTES.bookStructure;
  if (structure && searchParams.size) invalid('结构备课不接受查询参数。');
  if (!(
    structure ||
    routeShape === COGNITIVE_API_ROUTES.bookPrep ||
    routeShape === COGNITIVE_PREP_API_ROUTES.bookLearningRecords ||
    routeShape === COGNITIVE_PREP_API_ROUTES.bookQaLanguage ||
    routeShape === COGNITIVE_PREP_API_ROUTES.rerunBookPrep ||
    chapterRerun ||
    chapterSectionKind ||
    chapterPrepEnabled
  ))
    return false;
  const bookId = parseId(segments[0] ?? '', 'book ID');
  const chapterId =
    chapterRerun || chapterSectionKind || chapterPrepEnabled
      ? parseId(segments[2] ?? '', 'chapter ID')
      : null;
  const hasBody =
    Number(req.headers['content-length']) > 0 ||
    !!req.headers['transfer-encoding'];
  if (
    (routeShape === COGNITIVE_API_ROUTES.bookPrep ||
      routeShape === COGNITIVE_PREP_API_ROUTES.bookLearningRecords) &&
    (method === 'GET' || method === 'HEAD')
  )
    respond.sendJson(
      res,
      200,
      routeShape === COGNITIVE_API_ROUTES.bookPrep
        ? prep.inspect(bookId)
        : prep.learningRecords(bookId),
      {
        headOnly: method === 'HEAD',
      },
    );
  else if (
    method === 'PATCH' &&
    routeShape === COGNITIVE_PREP_API_ROUTES.bookQaLanguage
  ) {
    const body = hasBody ? await readJsonBody(req) : {};
    const { qaLanguage } = body;
    if (
      (qaLanguage !== 'zh' && qaLanguage !== 'book') ||
      Object.keys(body).length !== 1
    )
      invalid('Expected qaLanguage: zh or book.');
    respond.sendJson(res, 200, prep.updateQaLanguage(bookId, qaLanguage));
  } else if (method === 'PATCH' && chapterSectionKind) {
    const body = hasBody ? await readJsonBody(req) : {};
    const { sectionKind } = body;
    if (
      typeof sectionKind !== 'string' ||
      !(SECTION_KINDS as readonly string[]).includes(sectionKind) ||
      Object.keys(body).length !== 1
    )
      invalid(
        'Expected sectionKind: content, front_matter, back_matter or toc.',
      );
    const patch: UpdateChapterSectionKindRequest = {
      sectionKind: sectionKind as SectionKind,
    };
    respond.sendJson(
      res,
      200,
      prep.updateChapterSectionKind(bookId, chapterId!, patch.sectionKind),
    );
  } else if (method === 'PATCH' && chapterPrepEnabled) {
    const body = hasBody ? await readJsonBody(req) : {};
    const { prepEnabled } = body;
    if (typeof prepEnabled !== 'boolean' || Object.keys(body).length !== 1)
      invalid('Expected prepEnabled: boolean.');
    const patch: UpdateChapterPrepEnabledRequest = { prepEnabled };
    respond.sendJson(
      res,
      200,
      prep.updateChapterPrepEnabled(bookId, chapterId!, patch.prepEnabled),
    );
  } else if (
    method === 'POST' &&
    (chapterRerun || routeShape === COGNITIVE_PREP_API_ROUTES.rerunBookPrep)
  ) {
    const body = hasBody ? await readJsonBody(req) : {};
    const { strategy } = body;
    if (
      (strategy !== 'keep_history' &&
        strategy !== 'clear_history' &&
        strategy !== 'questions_only' &&
        strategy !== 'stage2_only') ||
      Object.keys(body).length !== 1
    )
      invalid(
        'Expected strategy: keep_history, clear_history, questions_only or stage2_only.',
      );
    respond.sendJson(res, 202, {
      job: prep.enqueue(bookId, { strategy, chapterId }),
    });
  } else if (
    method === 'POST' &&
    (structure || routeShape === COGNITIVE_API_ROUTES.bookPrep)
  ) {
    if (hasBody && Object.keys(await readJsonBody(req)).length)
      invalid('Preparation accepts no fields.');
    const payload: TriggerBookPrepResponse = {
      job: prep.enqueue(
        bookId,
        undefined,
        structure ? 'structure_only' : 'full',
      ),
    };
    respond.sendJson(res, 202, payload);
  } else
    throw new LibraryServiceError({
      statusCode: 405,
      code: 'VALIDATION_ERROR',
      message: 'Unsupported preparation method.',
    });
  return true;
}
