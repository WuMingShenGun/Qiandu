import type {
  ApplyGraphCorrectionRequest,
  GraphCorrectionLayer,
  ResolveMergeCorrectionRequest,
} from '@qiandu/shared';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import { validId } from './cognitive-session-input.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireLayer(value: unknown): GraphCorrectionLayer {
  if (value === 'l1' || value === 'l2') return value;
  sessionError(400, 'targetLayer must be "l1" or "l2".');
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !validId(value))
    sessionError(400, `Invalid ${field}.`);
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string') sessionError(400, `Invalid ${field}.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) sessionError(400, `Invalid ${field}.`);
  return trimmed;
}

function hasOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) sessionError(400, `Unexpected field: ${key}.`);
  }
}

export function parseApplyGraphCorrection(
  body: unknown,
): ApplyGraphCorrectionRequest {
  if (!isRecord(body)) sessionError(400, 'Request body must be an object.');
  const kind = body.kind;
  if (kind === 'hide_node') {
    hasOnlyKeys(body, ['kind', 'targetLayer', 'targetId', 'cascadeChildren']);
    if (
      body.cascadeChildren !== undefined &&
      typeof body.cascadeChildren !== 'boolean'
    )
      sessionError(400, 'cascadeChildren must be a boolean.');
    return {
      kind,
      targetLayer: requireLayer(body.targetLayer),
      targetId: requireId(body.targetId, 'targetId'),
      ...(body.cascadeChildren !== undefined
        ? { cascadeChildren: body.cascadeChildren }
        : {}),
    };
  }
  if (kind === 'restore_node') {
    hasOnlyKeys(body, ['kind', 'correctionId', 'targetLayer', 'targetId']);
    const hasCorrectionId = body.correctionId !== undefined;
    const hasTargetLayer = body.targetLayer !== undefined;
    const hasTargetId = body.targetId !== undefined;
    if (!hasCorrectionId && (!hasTargetLayer || !hasTargetId))
      sessionError(
        400,
        'restore_node requires correctionId or both targetLayer and targetId.',
      );
    if (hasTargetLayer !== hasTargetId)
      sessionError(400, 'targetLayer and targetId must be provided together.');
    return {
      kind,
      ...(hasCorrectionId
        ? { correctionId: requireId(body.correctionId, 'correctionId') }
        : {}),
      ...(hasTargetLayer
        ? {
            targetLayer: requireLayer(body.targetLayer),
            targetId: requireId(body.targetId, 'targetId'),
          }
        : {}),
    };
  }
  if (kind === 'deactivate_object' || kind === 'activate_object') {
    hasOnlyKeys(body, ['kind', 'objectId']);
    return {
      kind,
      objectId: requireId(body.objectId, 'objectId'),
    };
  }
  if (kind === 'delete_edge') {
    hasOnlyKeys(body, [
      'kind',
      'targetLayer',
      'fromId',
      'toId',
      'relationType',
    ]);
    return {
      kind,
      targetLayer: requireLayer(body.targetLayer),
      fromId: requireId(body.fromId, 'fromId'),
      toId: requireId(body.toId, 'toId'),
      relationType: requireNonEmptyString(body.relationType, 'relationType'),
    };
  }
  if (kind === 'restore_edge') {
    hasOnlyKeys(body, ['kind', 'correctionId']);
    return {
      kind,
      correctionId: requireId(body.correctionId, 'correctionId'),
    };
  }
  if (kind === 'merge_node') {
    hasOnlyKeys(body, ['kind', 'targetLayer', 'primaryId', 'secondaryId']);
    const primaryId = requireId(body.primaryId, 'primaryId');
    const secondaryId = requireId(body.secondaryId, 'secondaryId');
    if (primaryId === secondaryId)
      sessionError(400, 'primaryId and secondaryId must be different.');
    return {
      kind,
      targetLayer: requireLayer(body.targetLayer),
      primaryId,
      secondaryId,
    };
  }
  sessionError(400, 'Unsupported graph correction kind.');
}

export function parseResolveMergeCorrection(
  body: unknown,
): ResolveMergeCorrectionRequest {
  if (!isRecord(body)) sessionError(400, 'Request body must be an object.');
  hasOnlyKeys(body, ['decision']);
  if (body.decision !== 'confirm' && body.decision !== 'cancel')
    sessionError(400, 'decision must be "confirm" or "cancel".');
  return { decision: body.decision };
}
