import { MAX_VISIBLE_PAGE_RANGES } from '@qiandu/shared';
import type {
  CheckpointStatus,
  PreReadingStanceKey,
  StartLearningSessionRequest,
  SubmitPreReadingRequest,
  UpdateLearningSessionRequest,
  UpdateReadingProgressRequest,
  VisiblePageRange,
} from '@qiandu/shared';
import { sessionError } from '../cognitive/reading-progress-service.ts';

type Body = Record<string, unknown>;
function invalid(field: string): never {
  return sessionError(400, `Invalid field: ${field}.`);
}
export function fields(body: Body, allowed: string[]) {
  if (!Object.keys(body).length) invalid('empty body');
  for (const key of Object.keys(body)) if (!allowed.includes(key)) invalid(key);
}
function object(value: unknown): value is Body {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !value.includes('/') &&
    !value.includes('\0')
  );
}
function stage(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 128;
}
function parseSessionFields({ chapterId, resumePayload }: Body) {
  if (chapterId != null && !validId(chapterId)) invalid('chapterId');
  if (resumePayload != null && !object(resumePayload)) invalid('resumePayload');
  return {
    ...(chapterId !== undefined && { chapterId }),
    ...(resumePayload !== undefined && { resumePayload }),
  };
}
export function parseStart(body: Body): StartLearningSessionRequest {
  fields(body, ['chapterId', 'stage', 'mode', 'resumePayload']);
  const { mode } = body;
  if (!stage(body.stage)) invalid('stage');
  if (mode !== undefined && mode !== 'cognitive' && mode !== 'reflective')
    invalid('mode');
  return {
    ...parseSessionFields(body),
    stage: body.stage,
    ...(mode !== undefined && { mode }),
  };
}
export function parseUpdate(body: Body): UpdateLearningSessionRequest {
  fields(body, ['chapterId', 'stage', 'close', 'resumePayload']);
  const { stage: nextStage, close } = body;
  if (nextStage !== undefined && !stage(nextStage)) invalid('stage');
  if (close !== undefined && typeof close !== 'boolean') invalid('close');
  return {
    ...parseSessionFields(body),
    ...(nextStage !== undefined && { stage: nextStage }),
    ...(close !== undefined && { close }),
  };
}
function validateGoal(
  value: unknown,
): asserts value is string | null | undefined {
  if (value != null && typeof value !== 'string') invalid('chapterGoal');
}
const statuses: readonly CheckpointStatus[] = [
  'not_reached',
  'previewing',
  'answering',
  'answered',
  'skipped',
  'rescued',
];
function validCheckpointStates(
  value: unknown,
): value is Record<string, CheckpointStatus> {
  return (
    object(value) &&
    Object.entries(value).every(
      ([id, status]) => validId(id) && statuses.some((item) => item === status),
    )
  );
}
function parseVisiblePageRanges(
  ranges: unknown,
  page?: number,
  ratio?: number,
): VisiblePageRange[] {
  if (
    page === undefined ||
    ratio === undefined ||
    !Array.isArray(ranges) ||
    !ranges.length ||
    ranges.length > MAX_VISIBLE_PAGE_RANGES
  )
    invalid('visiblePageRanges');
  return ranges.map((range, index) => {
    if (!object(range)) invalid('visiblePageRanges');
    fields(range, ['physicalPage', 'topRatio', 'bottomRatio']);
    const { physicalPage, topRatio, bottomRatio } = range;
    if (
      typeof physicalPage !== 'number' ||
      !Number.isSafeInteger(physicalPage) ||
      physicalPage !== page + index ||
      typeof topRatio !== 'number' ||
      topRatio !== (index === 0 ? ratio : 0) ||
      typeof bottomRatio !== 'number' ||
      !Number.isFinite(bottomRatio) ||
      bottomRatio > 1 ||
      bottomRatio < topRatio ||
      (bottomRatio === topRatio && topRatio !== 1) ||
      (index < ranges.length - 1 && bottomRatio !== 1)
    )
      invalid('visiblePageRanges');
    return { physicalPage, topRatio, bottomRatio };
  });
}

export function parseProgress(body: Body): UpdateReadingProgressRequest {
  fields(body, [
    'currentPhysicalPage',
    'currentChapterId',
    'currentUnitId',
    'lastStage',
    'scrollRatio',
    'zoom',
    'chapterId',
    'chapterState',
    'visiblePageRanges',
  ]);
  const {
    currentPhysicalPage,
    currentChapterId,
    currentUnitId,
    lastStage,
    scrollRatio,
    zoom,
    chapterId,
    chapterState,
    visiblePageRanges,
  } = body;
  if (
    currentPhysicalPage !== undefined &&
    (typeof currentPhysicalPage !== 'number' ||
      !Number.isSafeInteger(currentPhysicalPage))
  )
    invalid('currentPhysicalPage');
  if (currentChapterId != null && !validId(currentChapterId))
    invalid('currentChapterId');
  if (currentUnitId != null && !validId(currentUnitId))
    invalid('currentUnitId');
  if (lastStage !== undefined && !stage(lastStage)) invalid('lastStage');
  if (
    scrollRatio !== undefined &&
    (typeof scrollRatio !== 'number' ||
      !Number.isFinite(scrollRatio) ||
      scrollRatio < 0 ||
      scrollRatio > 1)
  )
    invalid('scrollRatio');
  if (
    zoom !== undefined &&
    (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0)
  )
    invalid('zoom');
  const progress: UpdateReadingProgressRequest = {
    ...(currentPhysicalPage !== undefined && { currentPhysicalPage }),
    ...(currentChapterId !== undefined && { currentChapterId }),
    ...(currentUnitId !== undefined && { currentUnitId }),
    ...(lastStage !== undefined && { lastStage }),
    ...(scrollRatio !== undefined && { scrollRatio }),
    ...(zoom !== undefined && { zoom }),
    ...(visiblePageRanges !== undefined && {
      visiblePageRanges: parseVisiblePageRanges(
        visiblePageRanges,
        currentPhysicalPage,
        scrollRatio,
      ),
    }),
  };
  if (chapterId !== undefined || chapterState !== undefined) {
    if (!validId(chapterId) || !object(chapterState))
      invalid('chapterId/chapterState');
    fields(chapterState, [
      'chapterGoal',
      'preReadingStatus',
      'checkpointStates',
      'postReadingMode',
      'postReadingStep',
    ]);
    const {
      chapterGoal,
      preReadingStatus,
      checkpointStates,
      postReadingMode,
      postReadingStep,
    } = chapterState;
    validateGoal(chapterGoal);
    if (
      preReadingStatus !== undefined &&
      preReadingStatus !== 'not_started' &&
      preReadingStatus !== 'completed' &&
      preReadingStatus !== 'skipped'
    )
      invalid('preReadingStatus');
    if (
      checkpointStates !== undefined &&
      !validCheckpointStates(checkpointStates)
    )
      invalid('checkpointStates');
    if (
      postReadingMode !== undefined &&
      postReadingMode !== 'full' &&
      postReadingMode !== 'fast'
    )
      invalid('postReadingMode');
    if (postReadingStep !== undefined && !stage(postReadingStep))
      invalid('postReadingStep');
    progress.chapterId = chapterId;
    progress.chapterState = {
      ...(chapterGoal !== undefined && { chapterGoal }),
      ...(preReadingStatus !== undefined && { preReadingStatus }),
      ...(checkpointStates !== undefined && { checkpointStates }),
      ...(postReadingMode !== undefined && { postReadingMode }),
      ...(postReadingStep !== undefined && { postReadingStep }),
    };
  }
  return progress;
}
export function parseLocalTime({ localDay, tzOffset }: Body) {
  if (
    localDay !== undefined &&
    (typeof localDay !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(localDay) ||
      !Number.isFinite(Date.parse(localDay)) ||
      new Date(localDay).toISOString().slice(0, 10) !== localDay)
  )
    invalid('localDay');
  if (
    tzOffset !== undefined &&
    (typeof tzOffset !== 'number' ||
      !Number.isInteger(tzOffset) ||
      Math.abs(tzOffset) > 840)
  )
    invalid('tzOffset');
  return { localDay, tzOffset };
}
export function parseSubmission(body: Body): SubmitPreReadingRequest {
  fields(body, [
    'action',
    'chapterGoal',
    'useBookGoal',
    'requestId',
    'stance',
    'answers',
    'localDay',
    'tzOffset',
    'sessionId',
  ]);
  const {
    action,
    chapterGoal,
    useBookGoal,
    requestId,
    stance,
    answers,
    sessionId,
  } = body;
  if (action !== 'submit' && action !== 'skip' && action !== 'stance')
    invalid('action');
  if (!validId(requestId)) invalid('requestId');
  if (sessionId !== undefined && !validId(sessionId)) invalid('sessionId');
  validateGoal(chapterGoal);
  if (useBookGoal !== undefined && typeof useBookGoal !== 'boolean')
    invalid('useBookGoal');
  const { localDay, tzOffset } = parseLocalTime(body);
  const submission: SubmitPreReadingRequest = {
    action,
    requestId,
    ...(chapterGoal !== undefined && { chapterGoal }),
    ...(useBookGoal !== undefined && { useBookGoal }),
    ...(localDay !== undefined && { localDay }),
    ...(tzOffset !== undefined && { tzOffset }),
    ...(sessionId !== undefined && { sessionId }),
  };
  if (stance !== undefined) {
    if (!object(stance)) invalid('stance');
    for (const key of Object.keys(stance))
      if (key !== 'key' && key !== 'reason') invalid('stance');
    const stanceKey = stance.key;
    if (stanceKey !== 'A' && stanceKey !== 'B' && stanceKey !== 'C')
      invalid('stance');
    if (
      stance.reason !== undefined &&
      (typeof stance.reason !== 'string' || stance.reason.length > 500)
    )
      invalid('stance');
    submission.stance = {
      key: stanceKey as PreReadingStanceKey,
      ...(stance.reason !== undefined && { reason: stance.reason }),
    };
  }
  if (answers !== undefined) {
    if (!Array.isArray(answers)) invalid('answers');
    submission.answers = answers.map((answer: unknown) => {
      if (
        !object(answer) ||
        !validId(answer.questionId) ||
        typeof answer.answerText !== 'string'
      )
        invalid('answers');
      fields(answer, ['questionId', 'answerText']);
      return { questionId: answer.questionId, answerText: answer.answerText };
    });
  }
  return submission;
}
