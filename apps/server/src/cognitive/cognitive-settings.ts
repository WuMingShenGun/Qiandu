import type { DatabaseSync } from 'node:sqlite';
import {
  INTERACTIVE_IDLE_TIMEOUT_RANGE,
  PREP_HARD_TIMEOUT_RANGE,
  PREP_IDLE_TIMEOUT_RANGE,
  REASONING_LEVELS,
  type Clock,
  type CognitiveRuntimeSettings,
  type ReasoningLevel,
  type UpdateCognitiveSettingsRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';

function invalid(field: string): never {
  throw new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message: `Invalid cognitive setting: ${field}.`,
  });
}

function validTimezone(value: string) {
  if (!value || /^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function parseCognitiveSettings(
  body: Record<string, unknown>,
): UpdateCognitiveSettingsRequest {
  if (!Object.keys(body).length) invalid('empty patch');
  const patch: {
    -readonly [
      Field in keyof UpdateCognitiveSettingsRequest
    ]: UpdateCognitiveSettingsRequest[Field];
  } = {};
  for (const [field, value] of Object.entries(body)) {
    switch (field) {
      case 'prepMaxParallel':
      case 'dailyNew':
      case 'dailyTotal': {
        const minimum = field === 'prepMaxParallel' ? 1 : 5;
        const maximum =
          field === 'prepMaxParallel' ? 8 : field === 'dailyNew' ? 30 : 100;
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < minimum ||
          value > maximum
        )
          invalid(field);
        patch[field] = value;
        break;
      }
      case 'prepIdleTimeoutSeconds':
      case 'prepHardTimeoutSeconds':
      case 'interactiveIdleTimeoutSeconds': {
        const range =
          field === 'prepIdleTimeoutSeconds'
            ? PREP_IDLE_TIMEOUT_RANGE
            : field === 'prepHardTimeoutSeconds'
              ? PREP_HARD_TIMEOUT_RANGE
              : INTERACTIVE_IDLE_TIMEOUT_RANGE;
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < range.min ||
          value > range.max
        )
          invalid(field);
        patch[field] = value;
        break;
      }
      case 'prepReasoningLevel':
        if (
          typeof value !== 'string' ||
          !REASONING_LEVELS.includes(value as ReasoningLevel)
        )
          invalid(field);
        patch.prepReasoningLevel = value as ReasoningLevel;
        break;
      case 'allowAnswerPaste':
        if (typeof value !== 'boolean') invalid(field);
        patch.allowAnswerPaste = value;
        break;
      case 'timezone':
        if (typeof value !== 'string' || !validTimezone(value)) invalid(field);
        patch.timezone = value;
        break;
      case 'perBookRatio':
        if (typeof value !== 'number' || ![0.4, 0.75, 1].includes(value))
          invalid(field);
        patch.perBookRatio = value;
        break;
      case 'targetRetention':
        if (typeof value !== 'number' || !(value >= 0.75 && value <= 0.9))
          invalid(field);
        patch.targetRetention = value;
        break;
      default:
        invalid(field);
    }
  }
  return patch;
}

export function createCognitiveSettingsService(db: DatabaseSync, clock: Clock) {
  function getCognitiveSettings(): CognitiveRuntimeSettings {
    const row = db
      .prepare(
        `SELECT prep_max_parallel AS prepMaxParallel,
      prep_idle_timeout_seconds AS prepIdleTimeoutSeconds,
      prep_hard_timeout_seconds AS prepHardTimeoutSeconds,
      interactive_idle_timeout_seconds AS interactiveIdleTimeoutSeconds,
      prep_reasoning_level AS prepReasoningLevel,
      allow_answer_paste AS allowAnswerPaste,timezone,
      daily_new AS dailyNew,daily_total AS dailyTotal,per_book_ratio AS perBookRatio,target_retention AS targetRetention,
      vacation_paused_at AS vacationPausedAt,backlog_soft_landing_until_day AS backlogSoftLandingUntilDay,
      updated_at AS updatedAt FROM runtime_settings WHERE id=1`,
      )
      .get() as Omit<CognitiveRuntimeSettings, 'allowAnswerPaste'> & {
      allowAnswerPaste: number;
    };
    return { ...row, allowAnswerPaste: row.allowAnswerPaste === 1 };
  }
  function updateCognitiveSettings(patch: UpdateCognitiveSettingsRequest) {
    return withImmediateTransaction(db, () => {
      const settings = { ...getCognitiveSettings(), ...patch };
      db.prepare(
        `UPDATE runtime_settings SET prep_max_parallel=?,prep_idle_timeout_seconds=?,prep_hard_timeout_seconds=?,interactive_idle_timeout_seconds=?,prep_reasoning_level=?,allow_answer_paste=?,timezone=?,daily_new=?,daily_total=?,per_book_ratio=?,target_retention=?,updated_at=? WHERE id=1`,
      ).run(
        settings.prepMaxParallel,
        settings.prepIdleTimeoutSeconds,
        settings.prepHardTimeoutSeconds,
        settings.interactiveIdleTimeoutSeconds,
        settings.prepReasoningLevel,
        Number(settings.allowAnswerPaste),
        settings.timezone,
        settings.dailyNew,
        settings.dailyTotal,
        settings.perBookRatio,
        settings.targetRetention,
        clock.toIsoString(),
      );
      return getCognitiveSettings();
    });
  }
  return { getCognitiveSettings, updateCognitiveSettings };
}
