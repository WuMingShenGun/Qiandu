import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CAPABILITY_LIMITS,
  DEFAULT_OCR_ENGINE,
  DEFAULT_PADDLEOCR_BASE_URL,
  type AiEnabledSettingResponse,
  type AuthMode,
  type CapabilitiesFeatures,
  type CapabilitiesLimits,
  type CapabilitiesResponse,
  type CapabilityModelSummary,
  type CapabilityReasonCode,
  type Clock,
  type FeatureCapability,
  type OcrEngineKind,
} from '@qiandu/shared';
import { createCognitiveSettingsService } from '../cognitive/cognitive-settings.ts';
import {
  isOcrEngineLocal,
  resolveOcrPolicy,
  type OcrEngineAvailabilityStatus,
} from '../ocr/ocr-privacy.ts';
import { createPrivacySettingsService } from './privacy-settings.ts';
import {
  embeddingConfigured,
  searchConfigured,
} from '../retrieval/service-config.ts';

export { DEFAULT_CAPABILITY_LIMITS };

export class CapabilitiesBookNotFoundError extends Error {
  readonly bookId: string;

  constructor(bookId: string) {
    super(`Book not found: ${bookId}`);
    this.name = 'CapabilitiesBookNotFoundError';
    this.bookId = bookId;
  }
}

interface RuntimeSettingsRow {
  readonly ai_enabled: number;
  readonly daily_new: number;
  readonly daily_total: number;
  readonly per_book_ratio: number;
  readonly prep_max_parallel: number;
  readonly updated_at: string;
  readonly allow_ai_read_notes?: number;
  readonly auto_classify_notes?: number;
  readonly research_enhanced_mode?: number;
}

interface CapabilitiesServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly authMode: AuthMode;
  readonly listConfiguredModels?: () => readonly CapabilityModelSummary[];
  readonly getOcrEngineStatus?: (
    kind: OcrEngineKind,
  ) => OcrEngineAvailabilityStatus;
}

function makeUniformFeatures(
  capability: FeatureCapability,
): CapabilitiesFeatures {
  return {
    ocr: { ...capability },
    prep: { ...capability },
    checkpoint: { ...capability },
    annotateClassify: { ...capability },
    review: { ...capability },
    freeChat: {
      ...capability,
      sub: {
        webSearch: { ...capability },
        noteSearch: { ...capability },
        semanticSearch: { ...capability },
        pageControl: { ...capability },
      },
    },
  };
}

function resolveModelAvailabilityReason(
  configuredModels: readonly CapabilityModelSummary[],
): CapabilityReasonCode | null {
  if (configuredModels.some((model) => model.available)) {
    return null;
  }
  if (configuredModels.length === 0) {
    return 'provider_not_configured';
  }
  if (configuredModels.every((model) => model.reason === 'acp_auth_required')) {
    return 'acp_auth_required';
  }
  return 'model_unavailable';
}

export function createCapabilitiesService(options: CapabilitiesServiceOptions) {
  const { db, clock, authMode } = options;
  const privacySettings = createPrivacySettingsService(db, clock);

  function readRuntimeSettings(): {
    readonly aiEnabled: boolean;
    readonly limits: CapabilitiesLimits;
    readonly updatedAt: string;
    readonly allowAiReadNotes: boolean;
    readonly autoClassifyNotes: boolean;
    readonly researchEnhancedMode: boolean;
  } {
    const row = db
      .prepare(
        `SELECT ai_enabled, daily_new, daily_total, per_book_ratio, prep_max_parallel, updated_at,
                allow_ai_read_notes, auto_classify_notes, research_enhanced_mode
         FROM runtime_settings WHERE id = 1`,
      )
      .get() as RuntimeSettingsRow | undefined;

    if (!row) {
      return {
        aiEnabled: true,
        limits: { ...DEFAULT_CAPABILITY_LIMITS },
        updatedAt: clock.toIsoString(),
        allowAiReadNotes: false,
        autoClassifyNotes: true,
        researchEnhancedMode: false,
      };
    }

    return {
      aiEnabled: row.ai_enabled === 1,
      limits: {
        dailyNew: row.daily_new,
        dailyTotal: row.daily_total,
        perBookRatio: row.per_book_ratio,
        prepMaxParallel: row.prep_max_parallel,
      },
      updatedAt: row.updated_at,
      allowAiReadNotes: row.allow_ai_read_notes === 1,
      autoClassifyNotes: row.auto_classify_notes !== 0,
      researchEnhancedMode: row.research_enhanced_mode === 1,
    };
  }

  function setAiEnabled(aiEnabled: boolean): AiEnabledSettingResponse {
    const updatedAt = clock.toIsoString();
    const flag = aiEnabled ? 1 : 0;

    db.prepare(
      `INSERT INTO runtime_settings
        (id, ai_enabled, daily_new, daily_total, per_book_ratio, prep_max_parallel, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         ai_enabled = excluded.ai_enabled,
         updated_at = excluded.updated_at`,
    ).run(
      flag,
      DEFAULT_CAPABILITY_LIMITS.dailyNew,
      DEFAULT_CAPABILITY_LIMITS.dailyTotal,
      DEFAULT_CAPABILITY_LIMITS.perBookRatio,
      DEFAULT_CAPABILITY_LIMITS.prepMaxParallel,
      updatedAt,
    );

    return { aiEnabled, updatedAt };
  }

  function readBookPolicy(bookId: string) {
    if (!hasTable(db, 'books')) return null;

    const row = db
      .prepare(
        `SELECT allow_outbound_content, reading_mode
         FROM books
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(bookId);

    if (!row) {
      return null;
    }
    return {
      authorized: row.allow_outbound_content === 1,
      reflective: row.reading_mode === 'reflective',
    };
  }

  function readOcrSettingsMeta(): {
    readonly enabled: boolean;
    readonly primaryEngine: OcrEngineKind;
    readonly fallbackEngine: OcrEngineKind | null;
    readonly visionModelId: string | null;
    readonly paddleConfigured: boolean;
    readonly mineruConfigured: boolean;
  } {
    if (!hasTable(db, 'ocr_settings')) {
      return {
        enabled: true,
        primaryEngine: DEFAULT_OCR_ENGINE,
        fallbackEngine: null,
        visionModelId: null,
        paddleConfigured: false,
        mineruConfigured: false,
      };
    }

    const row = db
      .prepare(
        `SELECT enabled, engine, fallback_engine, base_url, api_key_encrypted,
                mineru_base_url, mineru_api_key_encrypted, vision_model_id
         FROM ocr_settings
         WHERE id = 1`,
      )
      .get() as
      | {
          readonly enabled: number;
          readonly engine: OcrEngineKind;
          readonly fallback_engine: OcrEngineKind | null;
          readonly base_url: string;
          readonly api_key_encrypted: string | null;
          readonly mineru_base_url: string;
          readonly mineru_api_key_encrypted: string | null;
          readonly vision_model_id: string | null;
        }
      | undefined;

    if (!row) {
      return {
        enabled: true,
        primaryEngine: DEFAULT_OCR_ENGINE,
        fallbackEngine: null,
        visionModelId: null,
        paddleConfigured: false,
        mineruConfigured: false,
      };
    }

    const effectivePaddleUrl =
      row.base_url.trim().length > 0
        ? row.base_url.trim()
        : DEFAULT_PADDLEOCR_BASE_URL;

    return {
      enabled: row.enabled === 1,
      primaryEngine: row.engine,
      fallbackEngine: row.fallback_engine ?? null,
      visionModelId: row.vision_model_id ?? null,
      paddleConfigured:
        effectivePaddleUrl.length > 0 &&
        row.api_key_encrypted !== null &&
        row.api_key_encrypted.length > 0,
      mineruConfigured:
        row.mineru_base_url.trim().length > 0 &&
        row.mineru_api_key_encrypted !== null &&
        row.mineru_api_key_encrypted.length > 0,
    };
  }

  function resolveOcrFeatureCapability(
    aiEnabled: boolean,
    bookAuthorized: boolean | null,
  ): FeatureCapability {
    const meta = readOcrSettingsMeta();
    const policy = resolveOcrPolicy({
      aiEnabled,
      enabled: meta.enabled,
      primaryEngine: meta.primaryEngine,
      fallbackEngine: meta.fallbackEngine,
      bookAuthorized,
      getEngineStatus: (kind) => {
        if (options.getOcrEngineStatus) {
          return options.getOcrEngineStatus(kind);
        }
        return {
          configured:
            kind === 'paddleocr'
              ? meta.paddleConfigured
              : kind === 'mineru'
                ? meta.mineruConfigured
                : false,
          isLocal: isOcrEngineLocal(db, kind, meta.visionModelId),
        };
      },
    });
    if (!policy.allowed) {
      return { available: false, reason: policy.reason };
    }
    return { available: true, reason: null };
  }

  function getCapabilities(input: {
    readonly authenticated: boolean;
    readonly bookId?: string;
  }): CapabilitiesResponse {
    const generatedAt = clock.toIsoString();

    if (authMode === 'password' && !input.authenticated) {
      return {
        generatedAt,
        authMode,
        aiEnabled: false,
        features: makeUniformFeatures({
          available: false,
          reason: 'auth_missing',
        }),
        models: [],
        limits: { ...DEFAULT_CAPABILITY_LIMITS },
      };
    }

    const settings = readRuntimeSettings();

    const trimmedBookId = input.bookId?.trim();
    const policy = trimmedBookId ? readBookPolicy(trimmedBookId) : null;
    if (trimmedBookId && !policy) {
      throw new CapabilitiesBookNotFoundError(trimmedBookId);
    }
    const bookAuthorized = policy?.authorized ?? null;

    if (!settings.aiEnabled) {
      const features = makeUniformFeatures({
        available: false,
        reason: 'ai_off',
      });
      // Pure local OCR stays available even when global AI toggle is off;
      // otherwise preserve global 'ai_off' reason code precedence.
      const ocrCap = resolveOcrFeatureCapability(false, bookAuthorized);
      if (ocrCap.available) {
        features.ocr = ocrCap;
      }
      return {
        generatedAt,
        authMode,
        aiEnabled: false,
        features,
        models: [],
        limits: settings.limits,
      };
    }

    const configuredModels = options.listConfiguredModels
      ? [...options.listConfiguredModels()]
      : [];

    const ocrCapability = resolveOcrFeatureCapability(true, bookAuthorized);
    const otherCapability: FeatureCapability =
      bookAuthorized === false
        ? { available: false, reason: 'book_not_authorized' }
        : (() => {
            const reason = resolveModelAvailabilityReason(configuredModels);
            return { available: reason === null, reason };
          })();

    const features = makeUniformFeatures(otherCapability);
    features.ocr = ocrCapability;
    if (bookAuthorized !== false) {
      const reason = resolveTierModelAvailabilityReason(
        db,
        configuredModels,
        'standard',
      );
      features.review = { available: reason === null, reason };
    }
    if (otherCapability.available && policy?.reflective) {
      features.checkpoint = { available: false, reason: 'feature_disabled' };
    }
    if (settings.allowAiReadNotes && settings.autoClassifyNotes) {
      if (bookAuthorized === false)
        features.annotateClassify = {
          available: false,
          reason: 'book_not_authorized',
        };
      else {
        const reason = resolveTierModelAvailabilityReason(
          db,
          configuredModels,
          'fast',
        );
        features.annotateClassify = { available: reason === null, reason };
      }
    } else if (!settings.allowAiReadNotes || !settings.autoClassifyNotes) {
      features.annotateClassify = {
        available: false,
        reason: 'feature_disabled',
      };
    }

    const chatReason = resolveModelAvailabilityReason(configuredModels);
    const chatCapability: FeatureCapability =
      chatReason === null
        ? { available: true, reason: null }
        : { available: false, reason: chatReason };
    features.freeChat = {
      ...chatCapability,
      sub: {
        noteSearch:
          chatCapability.available && settings.allowAiReadNotes
            ? { available: true, reason: null }
            : chatCapability.available
              ? { available: false, reason: 'feature_disabled' }
              : { ...chatCapability },
        pageControl: { ...chatCapability },
        semanticSearch: chatCapability.available
          ? semanticSearchCapability(db)
          : { ...chatCapability },
        webSearch: chatCapability.available
          ? webSearchCapability(db)
          : { ...chatCapability },
      },
    };

    return {
      generatedAt,
      authMode,
      aiEnabled: true,
      features,
      models: configuredModels,
      limits: settings.limits,
    };
  }

  return {
    ...createCognitiveSettingsService(db, clock),
    getCapabilities,
    setAiEnabled,
    readRuntimeSettings,
    getPrivacyReadingSettings: privacySettings.read,
    updatePrivacyReadingSettings: privacySettings.update,
  };
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== undefined
  );
}

function resolveTierModelAvailabilityReason(
  db: DatabaseSync,
  configuredModels: readonly CapabilityModelSummary[],
  tier: 'standard' | 'fast',
): CapabilityReasonCode | null {
  if (!hasTable(db, 'tier_model_defaults'))
    return resolveModelAvailabilityReason(configuredModels);
  const slot = db
    .prepare(
      `SELECT explicit_binding, catalog_model_id
       FROM tier_model_defaults WHERE tier = ?`,
    )
    .get(tier) as
    | {
        readonly explicit_binding: number;
        readonly catalog_model_id: string | null;
      }
    | undefined;
  if (slot?.explicit_binding === 1) {
    if (slot.catalog_model_id === null) return 'model_unavailable';
    const model = configuredModels.find(
      (entry) => entry.id === slot.catalog_model_id,
    );
    return model?.available ? null : (model?.reason ?? 'model_unavailable');
  }
  const tierCatalogIds = hasTable(db, 'model_catalog')
    ? new Set(
        (
          db
            .prepare('SELECT id FROM model_catalog WHERE tier = ?')
            .all(tier) as Array<{ readonly id: string }>
        ).map((row) => row.id),
      )
    : new Set<string>();
  const tierModels = configuredModels.filter(
    (model) => model.tier === tier || tierCatalogIds.has(model.id),
  );
  if (tierModels.length > 0) return resolveModelAvailabilityReason(tierModels);
  if (configuredModels.length === 0) return 'provider_not_configured';
  if (configuredModels.every((model) => model.reason === 'acp_auth_required'))
    return 'acp_auth_required';
  return 'model_unavailable';
}

function semanticSearchCapability(db: DatabaseSync): FeatureCapability {
  if (!hasTable(db, 'embedding_settings'))
    return { available: false, reason: 'provider_not_configured' };
  const row = db
    .prepare(
      'SELECT enabled, base_url, api_key_encrypted, is_local FROM embedding_settings WHERE id = 1',
    )
    .get() as
    | {
        enabled: number;
        base_url: string;
        api_key_encrypted: string | null;
        is_local: number;
      }
    | undefined;
  const configured =
    !!row &&
    embeddingConfigured(
      row.base_url,
      !!row.api_key_encrypted,
      row.is_local === 1,
    );
  if (!configured)
    return { available: false, reason: 'provider_not_configured' };
  return row?.enabled === 1
    ? { available: true, reason: null }
    : { available: false, reason: 'feature_disabled' };
}

function webSearchCapability(db: DatabaseSync): FeatureCapability {
  if (!hasTable(db, 'web_search_providers'))
    return { available: false, reason: 'provider_not_configured' };
  const rows = db
    .prepare(
      'SELECT enabled, base_url, api_key_encrypted, preset FROM web_search_providers',
    )
    .all() as Array<{
    enabled: number;
    base_url: string;
    api_key_encrypted: string | null;
    preset: string;
  }>;
  const configuredRows = rows.filter((row) =>
    searchConfigured(row.base_url, !!row.api_key_encrypted, row.preset),
  );
  if (configuredRows.some((row) => row.enabled === 1))
    return { available: true, reason: null };
  return configuredRows.length > 0
    ? { available: false, reason: 'feature_disabled' }
    : { available: false, reason: 'provider_not_configured' };
}

export type CapabilitiesService = ReturnType<typeof createCapabilitiesService>;
