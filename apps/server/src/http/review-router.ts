import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  REVIEW_API_ROUTES,
  REVIEW_UPCOMING_LIMIT_CAP,
  type PostponeReviewDueRequest,
  type ResumeVacationRequest,
  type ReviewRating,
  type ReviewStage,
} from '@qiandu/shared';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import {
  createReviewFreezeService,
  MAX_SHIFT_DAYS,
} from '../cognitive/review-freeze-service.ts';
import { createReviewService } from '../cognitive/review-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { fields, parseLocalTime, validId } from './cognitive-session-input.ts';
import { readJsonBody } from './json-body.ts';
import { matchRoute } from './cognitive-session-router.ts';

function parseUpcomingQuery(search: URLSearchParams) {
  for (const key of search.keys())
    if (
      (key !== 'tzOffset' && key !== 'limit') ||
      search.getAll(key).length !== 1
    )
      sessionError(400, 'Unexpected query parameters.');
  let tzOffset: number | undefined;
  const rawTzOffset = search.get('tzOffset');
  if (rawTzOffset !== null) {
    if (!/^-?\d+$/.test(rawTzOffset)) sessionError(400, 'Invalid tzOffset.');
    tzOffset = parseLocalTime({ tzOffset: Number(rawTzOffset) }).tzOffset;
  }
  let limit: number | undefined;
  const rawLimit = search.get('limit');
  if (rawLimit !== null) {
    if (
      !/^[1-9]\d*$/.test(rawLimit) ||
      Number(rawLimit) > REVIEW_UPCOMING_LIMIT_CAP
    )
      sessionError(400, 'Invalid limit.');
    limit = Number(rawLimit);
  }
  return { tzOffset, limit };
}

function isRating(value: unknown): value is ReviewRating {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  fields(row, [
    'objectId',
    'verdict',
    'suggestedRating',
    'finalRating',
    'ratingSource',
  ]);
  return (
    validId(row.objectId) &&
    ['hit', 'partial', 'missed'].some((v) => v === row.verdict) &&
    ['again', 'hard', 'good'].some((v) => v === row.suggestedRating) &&
    ['again', 'hard', 'good', 'easy'].some((v) => v === row.finalRating) &&
    [
      'user_confirmed',
      'user_downgraded',
      'user_self_rated',
      'model_default',
    ].some((v) => v === row.ratingSource)
  );
}
function allowFields(body: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) sessionError(400, `Invalid field: ${key}.`);
  }
}

function parseNote(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 500) {
    sessionError(400, 'Invalid note.');
  }
  return value;
}

function parseResumeVacation(
  body: Record<string, unknown>,
): ResumeVacationRequest {
  fields(body, ['localDay', 'tzOffsetMinutes', 'clearSoftLanding', 'note']);
  const { localDay, tzOffset } = parseLocalTime({
    localDay: body.localDay,
    tzOffset: body.tzOffsetMinutes,
  });
  if (localDay === undefined || tzOffset === undefined) {
    sessionError(400, 'localDay and tzOffsetMinutes are required.');
  }
  if (
    body.clearSoftLanding !== undefined &&
    typeof body.clearSoftLanding !== 'boolean'
  ) {
    sessionError(400, 'Invalid clearSoftLanding.');
  }
  const note = parseNote(body.note);
  return {
    localDay,
    tzOffsetMinutes: tzOffset,
    ...(body.clearSoftLanding !== undefined && {
      clearSoftLanding: body.clearSoftLanding,
    }),
    ...(note !== undefined && { note }),
  };
}

function parsePostponeDue(
  body: Record<string, unknown>,
): PostponeReviewDueRequest {
  fields(body, [
    'scope',
    'bookId',
    'objectIds',
    'days',
    'localDay',
    'tzOffsetMinutes',
    'note',
  ]);
  const { scope, bookId, objectIds, days } = body;
  if (scope !== 'book' && scope !== 'objects') {
    sessionError(400, 'Invalid scope.');
  }
  if (!validId(bookId)) sessionError(400, 'Invalid bookId.');
  if (
    typeof days !== 'number' ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > MAX_SHIFT_DAYS
  ) {
    sessionError(
      400,
      `days must be an integer between 1 and ${MAX_SHIFT_DAYS}.`,
    );
  }
  const { localDay, tzOffset } = parseLocalTime({
    localDay: body.localDay,
    tzOffset: body.tzOffsetMinutes,
  });
  if (localDay === undefined || tzOffset === undefined) {
    sessionError(400, 'localDay and tzOffsetMinutes are required.');
  }
  if (scope === 'objects') {
    if (
      !Array.isArray(objectIds) ||
      !objectIds.length ||
      !objectIds.every(validId)
    ) {
      sessionError(400, 'objectIds must be a non-empty array of valid IDs.');
    }
  } else if (objectIds !== undefined) {
    sessionError(400, 'objectIds is only allowed when scope is objects.');
  }
  const note = parseNote(body.note);
  return {
    scope,
    bookId,
    ...(scope === 'objects' && { objectIds: objectIds as readonly string[] }),
    days,
    localDay,
    tzOffsetMinutes: tzOffset,
    ...(note !== undefined && { note }),
  };
}

export async function handleReviewRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  runtime: PrepRuntime,
  capabilities: CapabilitiesService,
  respond: ApiResponseHelpers,
) {
  const summary = matchRoute(pathname, REVIEW_API_ROUTES.summary);
  const upcoming = matchRoute(pathname, REVIEW_API_ROUTES.upcoming);
  const vacationPause = matchRoute(pathname, REVIEW_API_ROUTES.vacationPause);
  const vacationResume = matchRoute(pathname, REVIEW_API_ROUTES.vacationResume);
  const vacationClearSoftLanding = matchRoute(
    pathname,
    REVIEW_API_ROUTES.vacationClearSoftLanding,
  );
  const postponeDue = matchRoute(pathname, REVIEW_API_ROUTES.postponeDue);
  const start = matchRoute(pathname, '/v1/review/sessions');
  const activeSession = matchRoute(pathname, '/v1/review/sessions/active');
  const next = matchRoute(pathname, '/v1/review/sessions/:sessionId/next');
  const submit = matchRoute(pathname, '/v1/review/sessions/:sessionId/submit');
  const grade = matchRoute(pathname, '/v1/review/sessions/:sessionId/grade');
  const mentalReveal = matchRoute(pathname, REVIEW_API_ROUTES.mentalReveal);
  const keywords = matchRoute(
    pathname,
    '/v1/review/sessions/:sessionId/keywords',
  );
  const evidence = matchRoute(
    pathname,
    '/v1/review/sessions/:sessionId/evidence',
  );
  const rating = matchRoute(pathname, '/v1/review/sessions/:sessionId/rating');
  const variant = matchRoute(
    pathname,
    '/v1/review/sessions/:sessionId/variant',
  );
  const active = matchRoute(pathname, '/v1/review/sessions/:sessionId');
  const draft = matchRoute(pathname, '/v1/review/sessions/:sessionId/draft');
  const defer = matchRoute(pathname, '/v1/review/sessions/:sessionId/defer');
  const close = matchRoute(pathname, '/v1/review/sessions/:sessionId/close');
  if (
    !summary &&
    !upcoming &&
    !vacationPause &&
    !vacationResume &&
    !vacationClearSoftLanding &&
    !postponeDue &&
    !activeSession &&
    !start &&
    !next &&
    !defer &&
    !close &&
    !submit &&
    !grade &&
    !mentalReveal &&
    !keywords &&
    !evidence &&
    !rating &&
    !variant &&
    !active &&
    !draft
  )
    return false;
  if (search.size && !upcoming)
    sessionError(400, 'Unexpected query parameters.');
  if (
    summary || upcoming || active || activeSession
      ? method !== 'GET' && method !== 'HEAD'
      : draft
        ? method !== 'PATCH'
        : method !== 'POST'
  )
    sessionError(405, 'Unsupported review method.');
  const send = (payload: unknown) => {
    respond.sendJson(res, 200, payload, { headOnly: method === 'HEAD' });
    return true;
  };
  if (
    vacationPause ||
    vacationResume ||
    vacationClearSoftLanding ||
    postponeDue
  ) {
    const freezeService = createReviewFreezeService(runtime, capabilities);
    const body = await readJsonBody(req);
    if (vacationPause) {
      allowFields(body, ['note']);
      return send(freezeService.pauseVacation(parseNote(body.note)));
    }
    if (vacationResume) {
      return send(freezeService.resumeVacation(parseResumeVacation(body)));
    }
    if (vacationClearSoftLanding) {
      allowFields(body, []);
      return send(freezeService.clearSoftLanding());
    }
    return send(freezeService.postponeDue(parsePostponeDue(body)));
  }
  const service = createReviewService(runtime, capabilities);
  if (summary) return send(service.summary());
  if (upcoming) return send(service.upcoming(parseUpcomingQuery(search)));
  if (activeSession) return send({ session: service.activeSession() });
  if (active) return send({ session: service.session(active[0]!) });
  const body = await readJsonBody(req);
  fields(body, [
    'requestId',
    ...(defer ||
    submit ||
    mentalReveal ||
    draft ||
    grade ||
    keywords ||
    evidence ||
    rating ||
    variant
      ? ['leaseToken']
      : []),
    ...(submit ? ['ratings'] : []),
    ...(rating ? ['ratings'] : []),
    ...(grade || keywords || variant ? ['answerText'] : []),
    ...(draft ? ['stage', 'draft'] : []),
  ]);
  if (!validId(body.requestId)) sessionError(400, 'Invalid requestId.');
  if (submit) {
    const { leaseToken, ratings, requestId } = body;
    if (
      !validId(leaseToken) ||
      !Array.isArray(ratings) ||
      !ratings.length ||
      !ratings.every(isRating)
    )
      sessionError(400, 'Invalid review submission.');
    const result = service.submit(submit[0]!, {
      leaseToken,
      ratings,
      requestId,
    });
    if ('statusCode' in result) sessionError(409, result.message);
    return send(result);
  }
  if (mentalReveal) {
    const { leaseToken } = body;
    if (!validId(leaseToken)) sessionError(400, 'Invalid review lease.');
    return send(service.mentalReveal(mentalReveal[0]!, leaseToken));
  }
  if (grade) {
    const { leaseToken, answerText, requestId } = body;
    if (
      !validId(leaseToken) ||
      typeof answerText !== 'string' ||
      answerText.length > 12000
    )
      sessionError(400, 'Invalid review recall.');
    return send(
      await service.gradeRecall(grade[0]!, {
        requestId,
        leaseToken,
        answerText,
      }),
    );
  }
  if (keywords) {
    const { leaseToken, answerText, requestId } = body;
    if (
      !validId(leaseToken) ||
      typeof answerText !== 'string' ||
      answerText.length > 12000
    )
      sessionError(400, 'Invalid keyword answer.');
    return send(
      await service.keywordSubmit(keywords[0]!, {
        requestId,
        leaseToken,
        answerText,
      }),
    );
  }
  if (evidence) {
    if (!validId(body.leaseToken)) sessionError(400, 'Invalid leaseToken.');
    return send(
      await service.advanceEvidenceToVariant(evidence[0]!, body.leaseToken),
    );
  }
  if (variant) {
    const { leaseToken, answerText, requestId } = body;
    if (
      !validId(leaseToken) ||
      typeof answerText !== 'string' ||
      answerText.length > 12000
    )
      sessionError(400, 'Invalid variant answer.');
    return send(
      await service.variantSubmit(variant[0]!, {
        requestId,
        leaseToken,
        answerText,
      }),
    );
  }
  if (rating) {
    if (
      !validId(body.leaseToken) ||
      !Array.isArray(body.ratings) ||
      !body.ratings.every(isRating)
    )
      sessionError(400, 'Invalid review ratings.');
    const result = service.saveRatings(
      rating[0]!,
      body.leaseToken,
      body.ratings,
    );
    if ('statusCode' in result) sessionError(409, result.message);
    return send(result);
  }
  if (draft) {
    const { leaseToken, stage } = body;
    if (
      !validId(leaseToken) ||
      typeof stage !== 'string' ||
      !['recall', 'keywords', 'evidence', 'variant', 'rating'].includes(
        stage,
      ) ||
      !body.draft ||
      typeof body.draft !== 'object' ||
      Array.isArray(body.draft)
    )
      sessionError(400, 'Invalid review draft.');
    const answers: Partial<
      Record<'answerText' | 'keywordAnswerText' | 'variantAnswerText', string>
    > = {};
    for (const key of [
      'answerText',
      'keywordAnswerText',
      'variantAnswerText',
    ] as const) {
      if (!Object.hasOwn(body.draft, key)) continue;
      const answer: unknown = Reflect.get(body.draft, key);
      if (typeof answer !== 'string' || answer.length > 12000)
        sessionError(400, 'Invalid review draft answer.');
      answers[key] = answer;
    }
    if (!Object.keys(answers).length)
      sessionError(400, 'Missing review draft answer.');
    return send(
      service.saveDraft(draft[0]!, {
        requestId: body.requestId,
        leaseToken,
        stage: stage as ReviewStage,
        draft: answers,
      }),
    );
  }
  if (defer) {
    if (!validId(body.leaseToken)) sessionError(400, 'Invalid leaseToken.');
    return send(service.finish(defer[0]!, body.leaseToken));
  }
  if (close) {
    const result = service.finish(close[0]!);
    if (result.statusCode === 409)
      sessionError(409, result.message ?? 'Review changed.');
    return send(result);
  }
  if (start) return send(service.start());
  return send(service.next(next![0]!));
}
