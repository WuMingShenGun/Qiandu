import type { DatabaseSync } from 'node:sqlite';
import type {
  Clock,
  PrivacyReadingSettings,
  UpdatePrivacyReadingSettingsRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';

function invalid(field: string): never {
  throw new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message: `Invalid privacy setting: ${field}.`,
  });
}

export function parsePrivacyReadingSettings(
  value: unknown,
): UpdatePrivacyReadingSettingsRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('expected a settings object');
  const patch: {
    -readonly [
      Field in keyof UpdatePrivacyReadingSettingsRequest
    ]: UpdatePrivacyReadingSettingsRequest[Field];
  } = {};
  const body = value as Record<string, unknown>;
  const fields = Object.keys(body);
  if (fields.length === 0) invalid('empty patch');
  for (const [field, fieldValue] of Object.entries(body)) {
    if (
      field !== 'allowAiReadNotes' &&
      field !== 'autoClassifyNotes' &&
      field !== 'researchEnhancedMode'
    )
      invalid(field);
    if (typeof fieldValue !== 'boolean') invalid(field);
    patch[field] = fieldValue;
  }
  return patch;
}

interface PrivacySettingsRow {
  readonly allow_ai_read_notes: number;
  readonly auto_classify_notes: number;
  readonly research_enhanced_mode: number;
  readonly updated_at: string;
}

export function createPrivacySettingsService(db: DatabaseSync, clock: Clock) {
  function read(): PrivacyReadingSettings {
    const row = db
      .prepare(
        `SELECT allow_ai_read_notes, auto_classify_notes,
          research_enhanced_mode, updated_at
         FROM runtime_settings WHERE id = 1`,
      )
      .get() as PrivacySettingsRow | undefined;
    return {
      allowAiReadNotes: row?.allow_ai_read_notes === 1,
      autoClassifyNotes: row?.auto_classify_notes !== 0,
      researchEnhancedMode: row?.research_enhanced_mode === 1,
      updatedAt: row?.updated_at ?? clock.toIsoString(),
    };
  }

  function update(input: UpdatePrivacyReadingSettingsRequest) {
    return withImmediateTransaction(db, () => {
      const current = read();
      const next = {
        allowAiReadNotes: input.allowAiReadNotes ?? current.allowAiReadNotes,
        autoClassifyNotes: input.autoClassifyNotes ?? current.autoClassifyNotes,
        researchEnhancedMode:
          input.researchEnhancedMode ?? current.researchEnhancedMode,
      };
      const updatedAt = clock.toIsoString();
      db.prepare(
        `INSERT INTO runtime_settings
          (id, ai_enabled, daily_new, daily_total, per_book_ratio,
           prep_max_parallel, updated_at, allow_ai_read_notes,
           auto_classify_notes, research_enhanced_mode)
         SELECT 1, ai_enabled, daily_new, daily_total, per_book_ratio,
           prep_max_parallel, ?, ?, ?, ?
         FROM runtime_settings WHERE id = 1
         ON CONFLICT(id) DO UPDATE SET
           allow_ai_read_notes = excluded.allow_ai_read_notes,
           auto_classify_notes = excluded.auto_classify_notes,
           research_enhanced_mode = excluded.research_enhanced_mode,
           updated_at = excluded.updated_at`,
      ).run(
        updatedAt,
        Number(next.allowAiReadNotes),
        Number(next.autoClassifyNotes),
        Number(next.researchEnhancedMode),
      );
      return read();
    });
  }

  return { read, update };
}
