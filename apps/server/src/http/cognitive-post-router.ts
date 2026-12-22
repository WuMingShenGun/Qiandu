import type { IncomingMessage, ServerResponse } from 'node:http';
import { COGNITIVE_POST_API_ROUTES, type PostStepAction } from '@qiandu/shared';
import { createPostReadingService } from '../cognitive/post-reading-service.ts';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { parseAdjustments, reasoning } from './cognitive-checkpoint-router.ts';
import { fields, parseLocalTime, validId } from './cognitive-session-input.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

function invalid(): never {
  return sessionError(400, 'Invalid post-reading request.');
}
const common = ['sessionId', 'localDay', 'tzOffset'];
const ai = [...common, 'requestId', 'providerId', 'model', 'reasoningLevel'];
function parseAction(body: Record<string, unknown>): PostStepAction {
  const { step, action, answerText, implementationIntention, round } = body;
  if (
    step !== 'free_recall' &&
    step !== 'explain' &&
    step !== 'apply' &&
    step !== 'reclaim'
  )
    invalid();
  const usesModel =
    (step === 'explain' || step === 'apply') &&
    (action === 'start' || action === 'submit');
  if (usesModel && !validId(body.requestId)) invalid();
  const answer = action === 'submit' || action === 'save_draft';
  fields(body, [
    ...(usesModel ? ai : [...common, 'requestId']),
    'step',
    'action',
    ...(answer ? ['answerText'] : []),
    ...(answer && step === 'apply' ? ['implementationIntention'] : []),
    ...(action === 'submit' && step === 'explain' ? ['round'] : []),
  ]);
  if (action === 'skip') return { step, action };
  if (action === 'start' && (step === 'explain' || step === 'apply'))
    return { step, action };
  if (action === 'finish' && step === 'explain') return { step, action };
  if (
    typeof answerText !== 'string' ||
    (implementationIntention !== undefined &&
      implementationIntention !== null &&
      typeof implementationIntention !== 'string')
  )
    invalid();
  if (action === 'save_draft')
    return { step, action, answerText, implementationIntention };
  if (action !== 'submit' || !answerText.trim()) invalid();
  if (step === 'explain') {
    if (round !== 1 && round !== 2) invalid();
    return { step, action, answerText, round };
  }
  if (step === 'apply')
    return { step, action, answerText, implementationIntention };
  if (step === 'reclaim') return { step, action, answerText };
  return invalid();
}
export async function handlePostReadingRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  runtime: PrepRuntime,
  respond: ApiResponseHelpers,
) {
  const state = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.state);
  const mode = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.mode);
  const submit = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.submit);
  const preview = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.previewAdjust);
  const confirm = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.confirm);
  const step = matchRoute(pathname, COGNITIVE_POST_API_ROUTES.step);
  const route = state ?? mode ?? submit ?? preview ?? confirm ?? step;
  if (!route) return false;
  if (search.size) invalid();
  if (state ? method !== 'GET' && method !== 'HEAD' : method !== 'POST')
    sessionError(405, 'Unsupported post-reading method.');
  const service = createPostReadingService(runtime, route[0]!, route[1]!);
  const send = (result: unknown) => {
    respond.sendJson(res, 200, result, { headOnly: method === 'HEAD' });
    return true;
  };
  if (state) return send(service.get());
  const body = await readJsonBody(req);
  const {
    sessionId,
    reset,
    requestId,
    eventId,
    downgradeAll,
    model,
    providerId,
    reasoningLevel,
    answerText,
  } = body;
  if (sessionId !== undefined && !validId(sessionId)) invalid();
  if (mode) {
    fields(body, ['mode', 'sessionId', 'reset']);
    if (
      (body.mode !== 'fast' && body.mode !== 'full') ||
      (reset !== undefined && typeof reset !== 'boolean')
    )
      invalid();
    return send(service.mode({ mode: body.mode, sessionId, reset }));
  }
  const time = parseLocalTime(body);
  if (preview || confirm) {
    fields(body, [
      'localDay',
      'tzOffset',
      'eventId',
      'downgradeAll',
      'adjustments',
      ...(confirm ? ['requestId', 'sessionId'] : []),
    ]);
    if (
      !validId(eventId) ||
      (downgradeAll !== undefined && typeof downgradeAll !== 'boolean')
    )
      invalid();
    const adjustments = parseAdjustments(body.adjustments);
    const input = { ...time, eventId, downgradeAll, adjustments };
    if (preview) return send(service.preview(input));
    if (!validId(requestId)) invalid();
    return send(service.confirm({ ...input, requestId, sessionId }));
  }
  if (
    (model !== undefined && (typeof model !== 'string' || !model.trim())) ||
    (providerId !== undefined && !validId(providerId)) ||
    (reasoningLevel !== undefined && !reasoning(reasoningLevel)) ||
    (requestId !== undefined && !validId(requestId))
  )
    invalid();
  const options = { ...time, sessionId, model, providerId, reasoningLevel };
  if (submit) {
    fields(body, [...ai, 'answerText']);
    if (
      !validId(requestId) ||
      typeof answerText !== 'string' ||
      !answerText.trim()
    )
      invalid();
    return send(await service.submit({ ...options, requestId, answerText }));
  }
  return send(
    await service.step({ ...options, ...parseAction(body), requestId }),
  );
}
