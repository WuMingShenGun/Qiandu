import type { DatabaseSync } from 'node:sqlite';
import type { CapabilityReasonCode, OcrEngineKind } from '@qiandu/shared';
import { localEndpoint } from '../retrieval/outbound.ts';

function hasTable(db: DatabaseSync, table: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined
  );
}

function isLocalHttpBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return false;
  }
  try {
    return localEndpoint(new URL(baseUrl.trim()));
  } catch {
    return false;
  }
}

function hasImageModality(rawJson: string | null | undefined): boolean {
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return Array.isArray(parsed) && parsed.includes('image');
  } catch {
    return false;
  }
}

/**
 * Checks whether the resolved Vision OCR model points to a local HTTP endpoint
 * (loopback / private LAN, matching the local embedding endpoint policy).
 */
function isVisionModelLocal(
  db: DatabaseSync,
  explicitModelId: string | null | undefined,
): boolean {
  if (!hasTable(db, 'model_catalog') || !hasTable(db, 'model_providers')) {
    return false;
  }

  const trimmedId = explicitModelId?.trim() ?? '';
  if (trimmedId.length > 0) {
    const row = db
      .prepare(
        `SELECT p.kind, p.base_url, c.input_modalities_json
         FROM model_catalog c
         INNER JOIN model_providers p ON p.id = c.provider_id
         WHERE (c.id = ? OR c.model_id = ?)
           AND c.enabled = 1
           AND p.enabled = 1
         ORDER BY CASE WHEN c.id = ? THEN 0 ELSE 1 END ASC, p.sort_order ASC, c.sort_order ASC
         LIMIT 1`,
      )
      .get(trimmedId, trimmedId, trimmedId) as
      | {
          readonly kind: string;
          readonly base_url: string | null;
          readonly input_modalities_json: string;
        }
      | undefined;

    if (
      !row ||
      row.kind !== 'http' ||
      !hasImageModality(row.input_modalities_json)
    ) {
      return false;
    }
    return isLocalHttpBaseUrl(row.base_url);
  }

  // No explicit override: inspect default `vision` tier slot first.
  if (hasTable(db, 'tier_model_defaults')) {
    const slot = db
      .prepare(
        `SELECT explicit_binding, catalog_model_id
         FROM tier_model_defaults
         WHERE tier = 'vision'`,
      )
      .get() as
      | {
          readonly explicit_binding: number;
          readonly catalog_model_id: string | null;
        }
      | undefined;
    if (slot?.explicit_binding === 1) {
      if (!slot.catalog_model_id) {
        return false;
      }
      return isVisionModelLocal(db, slot.catalog_model_id);
    }
  }

  const visionRows = db
    .prepare(
      `SELECT p.kind, p.base_url, c.input_modalities_json
       FROM model_catalog c
       INNER JOIN model_providers p ON p.id = c.provider_id
       WHERE c.enabled = 1
         AND p.enabled = 1
       ORDER BY p.sort_order ASC, c.sort_order ASC`,
    )
    .all() as Array<{
    readonly kind: string;
    readonly base_url: string | null;
    readonly input_modalities_json: string;
  }>;

  const firstImageCapable = visionRows.find((row) =>
    hasImageModality(row.input_modalities_json),
  );
  if (!firstImageCapable || firstImageCapable.kind !== 'http') {
    return false;
  }
  return isLocalHttpBaseUrl(firstImageCapable.base_url);
}

export function isOcrEngineLocal(
  db: DatabaseSync,
  kind: OcrEngineKind,
  visionModelId: string | null | undefined,
): boolean {
  switch (kind) {
    case 'local_ppocr':
      return true;
    case 'paddleocr':
    case 'mineru':
      return false;
    case 'vision':
      return isVisionModelLocal(db, visionModelId);
  }
}

export interface OcrEngineAvailabilityStatus {
  readonly configured: boolean;
  readonly isLocal: boolean;
}

type OcrPolicyResolution =
  | {
      readonly allowed: true;
      readonly effectiveEngine: OcrEngineKind;
      readonly fallbackEngine: OcrEngineKind | null;
      readonly autoSelectedLocalFallback: boolean;
      readonly fallbackFrom: OcrEngineKind | null;
      readonly isLocal: boolean;
    }
  | {
      readonly allowed: false;
      readonly reason: CapabilityReasonCode;
    };

export function resolveOcrPolicy(params: {
  readonly aiEnabled: boolean;
  readonly enabled: boolean;
  readonly primaryEngine: OcrEngineKind;
  readonly fallbackEngine: OcrEngineKind | null;
  readonly bookAuthorized: boolean | null;
  readonly overrideEngine?: OcrEngineKind | null;
  readonly getEngineStatus: (
    kind: OcrEngineKind,
  ) => OcrEngineAvailabilityStatus;
}): OcrPolicyResolution {
  const {
    aiEnabled,
    enabled,
    primaryEngine,
    fallbackEngine,
    bookAuthorized,
    overrideEngine,
    getEngineStatus,
  } = params;

  if (!enabled) {
    return { allowed: false, reason: 'feature_disabled' };
  }

  const cloudDisallowed = !aiEnabled || bookAuthorized === false;
  const blockedCloudReason: CapabilityReasonCode = !aiEnabled
    ? 'ai_off'
    : 'book_not_authorized';

  // Transient per-retry engine override (never writes to ocr_settings).
  if (overrideEngine) {
    const status = getEngineStatus(overrideEngine);
    if (!status.isLocal && cloudDisallowed) {
      return { allowed: false, reason: blockedCloudReason };
    }
    if (!status.configured) {
      return { allowed: false, reason: 'provider_not_configured' };
    }
    const candidateFallback =
      fallbackEngine && fallbackEngine !== overrideEngine
        ? fallbackEngine
        : null;
    const fallbackStatus = candidateFallback
      ? getEngineStatus(candidateFallback)
      : null;
    const allowedFallback =
      candidateFallback &&
      fallbackStatus?.configured &&
      (!cloudDisallowed || fallbackStatus.isLocal)
        ? candidateFallback
        : null;

    return {
      allowed: true,
      effectiveEngine: overrideEngine,
      fallbackEngine: allowedFallback,
      autoSelectedLocalFallback: false,
      fallbackFrom: null,
      isLocal: status.isLocal,
    };
  }

  const primaryStatus = getEngineStatus(primaryEngine);
  const fallbackStatus = fallbackEngine
    ? getEngineStatus(fallbackEngine)
    : null;

  if (cloudDisallowed) {
    if (primaryStatus.isLocal) {
      if (primaryStatus.configured) {
        const localFallback =
          fallbackEngine && fallbackStatus?.isLocal && fallbackStatus.configured
            ? fallbackEngine
            : null;
        return {
          allowed: true,
          effectiveEngine: primaryEngine,
          fallbackEngine: localFallback,
          autoSelectedLocalFallback: false,
          fallbackFrom: null,
          isLocal: true,
        };
      }
      if (
        fallbackEngine &&
        fallbackStatus?.isLocal &&
        fallbackStatus.configured
      ) {
        return {
          allowed: true,
          effectiveEngine: fallbackEngine,
          fallbackEngine: null,
          autoSelectedLocalFallback: true,
          fallbackFrom: primaryEngine,
          isLocal: true,
        };
      }
      return { allowed: false, reason: 'provider_not_configured' };
    }

    // Cloud primary with privacy restriction or global AI switch off:
    // auto-select ready pure-local fallback engine without outbound transfer.
    if (
      fallbackEngine &&
      fallbackStatus?.isLocal &&
      fallbackStatus.configured
    ) {
      return {
        allowed: true,
        effectiveEngine: fallbackEngine,
        fallbackEngine: null,
        autoSelectedLocalFallback: true,
        fallbackFrom: primaryEngine,
        isLocal: true,
      };
    }

    return { allowed: false, reason: blockedCloudReason };
  }

  // Cloud allowed: normal primary (+ optional configured fallback).
  if (!primaryStatus.configured) {
    return { allowed: false, reason: 'provider_not_configured' };
  }

  const activeFallback =
    fallbackEngine && fallbackStatus?.configured ? fallbackEngine : null;

  return {
    allowed: true,
    effectiveEngine: primaryEngine,
    fallbackEngine: activeFallback,
    autoSelectedLocalFallback: false,
    fallbackFrom: null,
    isLocal: primaryStatus.isLocal,
  };
}
