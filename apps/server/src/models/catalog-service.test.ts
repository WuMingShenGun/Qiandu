import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  D9_MODEL_DEFAULTS,
  DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY,
  createManualClock,
} from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { DEFAULT_MIGRATIONS } from '../db/migrations.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { loadOrCreateMasterKey } from '../secrets/master-key.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createModelCatalogService } from './catalog-service.ts';
import { ModelServiceError } from './errors.ts';
import { BUILTIN_HTTP_PROVIDER_PRESETS } from './presets.ts';
import { createTaskModelResolver } from './task-model-resolver.ts';

const tempDirs: string[] = [];

function makeCatalogFixture(schemaVersion?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-catalog-'));
  tempDirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T10:00:00.000Z');
  const masterKey = loadOrCreateMasterKey({ dataDir });
  const cipher = createSecretCipher(masterKey.key);
  const redactor = createSecretRedactor();
  const database = openDatabase({
    dataDir,
    clock,
    migrations:
      schemaVersion === undefined
        ? undefined
        : DEFAULT_MIGRATIONS.slice(0, schemaVersion),
  });
  const catalog = createModelCatalogService({
    db: database.db,
    clock,
    cipher,
    redactor,
  });

  return { dataDir, clock, cipher, redactor, database, catalog };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('automatic image input routing', () => {
  function makeImageFixture() {
    const { database, clock, catalog } = makeCatalogFixture();
    const resolver = createTaskModelResolver({
      db: database.db,
      clock,
      catalogService: catalog,
    });
    const provider = catalog.createProvider({
      id: 'local',
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:9000/v1',
    });
    const defaults = {
      providerId: provider.id,
      contextWindow: 8192,
      maxOutput: 1024,
    };
    catalog.createModel({
      ...defaults,
      modelId: 'text-only',
      tier: 'fast',
      inputModalities: ['text'],
    });
    const image = catalog.createModel({
      ...defaults,
      modelId: 'multimodal',
      tier: 'deep',
      inputModalities: ['text', 'image'],
    });
    return { database, catalog, resolver, image };
  }

  it('maps the retired minimum level to minimal once for existing models and defaults', () => {
    const { database, catalog, resolver, image } = makeImageFixture();
    try {
      database.db
        .prepare(
          'UPDATE model_catalog SET reasoning_levels_json = ? WHERE id = ?',
        )
        .run(JSON.stringify(['minimum', 'minimal', 'xhigh']), image.id);
      database.db.exec(
        "UPDATE tier_model_defaults SET reasoning_level = 'minimum' WHERE tier = 'deep'",
      );
      expect(catalog.getModelById(image.id)?.reasoningLevels).toEqual([
        'minimal',
        'xhigh',
      ]);
      expect(
        resolver.getTierRoutingDefaults().find((slot) => slot.tier === 'deep')
          ?.reasoningLevel,
      ).toBe('minimal');
    } finally {
      database.close();
    }
  });

  it.each(['parse', 'chat'] as const)(
    'selects an image model across tiers for %s without a vision binding',
    (taskType) => {
      const { database, resolver, image } = makeImageFixture();
      try {
        const route = resolver.resolveModelForTask({
          taskType,
          requiresVision: true,
        });
        expect(route.model.id).toBe(image.id);
      } finally {
        database.close();
      }
    },
  );

  it('explains why image input is unavailable when the only image model is disabled', () => {
    const { database, catalog, resolver, image } = makeImageFixture();
    try {
      catalog.updateModel(image.id, { enabled: false });
      expect(() =>
        resolver.resolveModelForTask({
          taskType: 'parse',
          requestId: 'image-request',
          requiresVision: true,
        }),
      ).toThrow(
        expect.objectContaining({
          requestId: 'image-request',
          statusCode: 503,
          code: 'MODEL_UNAVAILABLE',
          reason: 'model_unavailable',
          message: expect.stringContaining('图片输入'),
        }),
      );
    } finally {
      database.close();
    }
  });
});

describe('HTTP provider presets and model catalog service', () => {
  it('preserves existing confirmed capabilities and tier bindings when upgrading', () => {
    const fixture = makeCatalogFixture(9);
    fixture.catalog.createProvider({
      id: 'legacy-provider',
      displayName: 'Legacy provider',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    const pending = fixture.catalog.createModel({
      providerId: 'legacy-provider',
      modelId: 'legacy-pending',
    });
    const created = fixture.catalog.createModel({
      providerId: 'legacy-provider',
      modelId: 'legacy-confirmed',
    });
    const confirmed = fixture.catalog.confirmModelCapabilities(created.id, {
      contextWindow: 32_771,
      maxOutput: 7_777,
      enable: true,
    });
    const resolver = createTaskModelResolver({
      db: fixture.database.db,
      clock: fixture.clock,
      catalogService: fixture.catalog,
    });
    const bindings = resolver.updateTierRoutingDefaults({
      slots: [
        { tier: 'deep', catalogModelId: confirmed.id, reasoningLevel: null },
      ],
    });
    fixture.database.close();

    const upgraded = openDatabase({
      dataDir: fixture.dataDir,
      clock: fixture.clock,
    });
    try {
      const catalog = createModelCatalogService({
        db: upgraded.db,
        clock: fixture.clock,
        cipher: fixture.cipher,
        redactor: fixture.redactor,
      });
      expect(catalog.getModelById(confirmed.id)).toEqual(confirmed);
      expect(catalog.getModelById(pending.id)).toEqual(pending);
      expect(
        createTaskModelResolver({
          db: upgraded.db,
          clock: fixture.clock,
          catalogService: catalog,
        }).getTierRoutingDefaults(),
      ).toEqual(bindings);
      const updated = catalog.updateModel(confirmed.id, {
        contextWindow: 40_000,
      });
      expect(updated.maxOutput).toBe(7_777);
    } finally {
      upgraded.close();
    }
  });

  it.each([
    {},
    { maxOutput: 512, capabilitySource: 'synced' as const, enabled: false },
  ])(
    'derives custom model output and source from its context length (%j)',
    (overrides) => {
      const fixture = makeCatalogFixture();
      try {
        fixture.catalog.createProvider({
          id: 'custom-provider',
          displayName: 'Custom provider',
          defaultProtocol: 'openai-chat',
          baseUrl: 'http://127.0.0.1:11434/v1',
        });
        const model = fixture.catalog.createModel({
          providerId: 'custom-provider',
          modelId: 'custom-reader',
          contextWindow: 32_771,
          ...overrides,
        });
        expect(model).toMatchObject({
          contextWindow: 32_771,
          maxOutput: 8_192,
          capabilitySource: 'user-confirmed',
          enabled: true,
        });
        expect(fixture.catalog.getModelById(model.id)).toEqual(model);
      } finally {
        fixture.database.close();
      }
    },
  );

  it.each([
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4o-2024-08-06',
    'gpt-4o-mini-2024-07-18',
    'chatgpt-4o-latest',
    'openai/gpt-4o',
    'auto/gpt-4o-mini',
    'group/anthropic/claude-sonnet-4',
    'opencode-go/gemini-2.0-flash',
    'claude-sonnet-4-20250514',
    'claude-sonnet-4-5',
    'claude-haiku-4-5-20251001',
    'claude-3-sonnet-20240229',
    'claude-3-5-sonnet-latest',
    'claude-3-7-sonnet-20250219',
    'claude-3-haiku-20240307',
    'claude-3-5-haiku-latest',
    'anthropic/claude-sonnet-4',
    'gemini-1.5-pro',
    'gemini-1.5-flash-8b-latest',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite-001',
    'google/gemini-2.0-flash',
  ])(
    'enables known model %s immediately without capability confirmation',
    (modelId) => {
      const fixture = makeCatalogFixture();
      try {
        fixture.catalog.createProvider({
          id: 'known-provider',
          displayName: 'Known provider',
          defaultProtocol: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
        });
        const model = fixture.catalog.createModel({
          providerId: 'known-provider',
          modelId,
          capabilitySource: 'default',
          enabled: false,
        });
        expect(model).toMatchObject({
          capabilitySource: 'known',
          enabled: true,
        });
        expect(fixture.catalog.getModelById(model.id)).toEqual(model);
      } finally {
        fixture.database.close();
      }
    },
  );

  it('exposes all 8 editable HTTP provider presets including opencode-go multi-protocol base URLs', () => {
    const ids = BUILTIN_HTTP_PROVIDER_PRESETS.map((preset) => preset.id);
    expect(ids).toEqual([
      'opencode-go',
      'deepseek',
      'openai',
      'anthropic',
      'gemini',
      'openrouter',
      'new-api',
      'ollama',
    ]);

    const opencode = BUILTIN_HTTP_PROVIDER_PRESETS.find(
      (preset) => preset.id === 'opencode-go',
    )!;
    expect(opencode.protocolBaseUrls?.['openai-chat']).toContain('/openai/v1');
    expect(opencode.protocolBaseUrls?.['anthropic-messages']).toContain(
      '/anthropic/v1',
    );
    expect(opencode.protocolBaseUrls?.gemini).toContain('/google/v1beta');

    const ollama = BUILTIN_HTTP_PROVIDER_PRESETS.find(
      (preset) => preset.id === 'ollama',
    )!;
    expect(ollama.requiresApiKey).toBe(false);
  });

  it('encrypts API keys at rest, exposes only hasApiKey + tail-4 mask, registers keys with redactor across restarts, and allows editing/deleting presets', () => {
    const fixture = makeCatalogFixture();
    const secretKey = 'sk-live-super-secret-key-9876';

    try {
      const created = fixture.catalog.createProvider({
        id: 'opencode-go',
        displayName: 'OpenCode Go',
        preset: 'opencode-go',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9000/openai/v1',
        protocolBaseUrls: {
          'anthropic-messages': '/anthropic/v1',
          gemini: '/google/v1beta',
        },
        apiKey: secretKey,
        allowFallback: true,
      });

      expect(created.hasApiKey).toBe(true);
      expect(created.apiKeyMasked).toBe('****9876');
      expect(created.maxConcurrency).toBe(
        DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY,
      );
      expect(created.allowFallback).toBe(true);
      expect(JSON.stringify(created)).not.toContain(secretKey);

      // Raw DB row stores ciphertext, never plaintext.
      const rawRow = fixture.database.db
        .prepare(
          'SELECT api_key_encrypted, api_key_masked FROM model_providers WHERE id = ?',
        )
        .get('opencode-go') as {
        api_key_encrypted: string;
        api_key_masked: string;
      };
      expect(rawRow.api_key_encrypted).toMatch(/^v1:/);
      expect(rawRow.api_key_encrypted).not.toContain(secretKey);
      expect(rawRow.api_key_masked).toBe('****9876');

      // Plaintext key was registered with redactor immediately.
      expect(
        fixture.redactor.redact(`upstream failed for ${secretKey}`),
      ).not.toContain(secretKey);

      // Re-instantiating catalog after restart re-registers stored secrets with a fresh redactor.
      const restartedRedactor = createSecretRedactor();
      const restartedCatalog = createModelCatalogService({
        db: fixture.database.db,
        clock: fixture.clock,
        cipher: fixture.cipher,
        redactor: restartedRedactor,
      });
      expect(restartedRedactor.redact(`leaked=${secretKey}`)).not.toContain(
        secretKey,
      );

      // Preset-backed provider can be modified, disabled, and deleted with zero hard lock.
      const updated = restartedCatalog.updateProvider('opencode-go', {
        displayName: 'My Custom OpenCode',
        enabled: false,
        maxConcurrency: 8,
      });
      expect(updated.displayName).toBe('My Custom OpenCode');
      expect(updated.enabled).toBe(false);
      expect(updated.hasApiKey).toBe(true);
      expect(updated.apiKeyMasked).toBe('****9876');
      expect(updated.maxConcurrency).toBe(8);

      expect(restartedCatalog.deleteProvider('opencode-go')).toBe(true);
      expect(restartedCatalog.listProviders()).toEqual([]);
    } finally {
      fixture.database.close();
    }
  });

  it('retains capability defaults for unconfirmed custom models and preserves manual updates', () => {
    const fixture = makeCatalogFixture();

    try {
      fixture.catalog.createProvider({
        id: 'prov-main',
        displayName: 'Main HTTP',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9100/v1',
      });

      const d9Model = fixture.catalog.createModel({
        providerId: 'prov-main',
        modelId: 'mystery-model',
      });
      expect(d9Model.id).toBe('prov-main/mystery-model');
      expect(d9Model.contextWindow).toBe(D9_MODEL_DEFAULTS.contextWindow);
      expect(d9Model.maxOutput).toBe(D9_MODEL_DEFAULTS.maxOutput);
      expect(d9Model.inputModalities).toEqual(
        D9_MODEL_DEFAULTS.inputModalities,
      );
      expect(d9Model.reasoningLevels).toEqual(
        D9_MODEL_DEFAULTS.reasoningLevels,
      );
      expect(d9Model.capabilitySource).toBe('default');
      expect(d9Model.enabled).toBe(false);
      expect(d9Model.effectiveProtocol).toBe('openai-chat');

      // Hard gate: attempting to enable while capabilitySource === 'default' throws 400 VALIDATION_ERROR.
      let enableErr: unknown;
      try {
        fixture.catalog.updateModel(d9Model.id, { enabled: true });
      } catch (err) {
        enableErr = err;
      }
      expect(enableErr).toBeInstanceOf(ModelServiceError);
      if (enableErr instanceof ModelServiceError) {
        expect(enableErr.statusCode).toBe(400);
        expect(enableErr.code).toBe('VALIDATION_ERROR');
      }

      // Syncing capabilities promotes default -> synced without altering tier/enabled/sortOrder.
      fixture.catalog.updateModel(d9Model.id, { tier: 'deep', sortOrder: 5 });
      const syncedCount = fixture.catalog.syncModelCapabilities('prov-main', [
        {
          id: 'mystery-model',
          displayName: 'Mystery Synced',
          contextWindow: 128_000,
          maxOutput: 16_384,
          inputModalities: ['text', 'image'],
        },
      ]);
      expect(syncedCount).toBe(1);

      const afterSync = fixture.catalog.getModelById(d9Model.id)!;
      expect(afterSync.capabilitySource).toBe('synced');
      expect(afterSync.contextWindow).toBe(128_000);
      expect(afterSync.maxOutput).toBe(16_384);
      expect(afterSync.inputModalities).toEqual(['text', 'image']);
      expect(afterSync.tier).toBe('deep');
      expect(afterSync.enabled).toBe(false);
      expect(afterSync.sortOrder).toBe(5);

      // Now synced model CAN be enabled!
      const enabledSynced = fixture.catalog.updateModel(d9Model.id, {
        enabled: true,
      });
      expect(enabledSynced.enabled).toBe(true);

      // Confirming capabilities promotes to 'manual' with custom overrides.
      const manualModel = fixture.catalog.confirmModelCapabilities(d9Model.id, {
        contextWindow: 200_000,
        maxOutput: 32_000,
        reasoningLevels: ['low', 'high'],
      });
      expect(manualModel.capabilitySource).toBe('manual');
      expect(manualModel.contextWindow).toBe(200_000);
      expect(manualModel.maxOutput).toBe(32_000);
      expect(manualModel.reasoningLevels).toEqual(['low', 'high']);

      // Subsequent sync MUST NOT overwrite manual capabilities, tier, enabled, or sortOrder!
      const syncedAgain = fixture.catalog.syncModelCapabilities('prov-main', [
        {
          id: 'mystery-model',
          displayName: 'Upstream Override Attempt',
          contextWindow: 32_000,
          maxOutput: 4_096,
          inputModalities: ['text'],
        },
      ]);
      expect(syncedAgain).toBe(0);

      const stillManual = fixture.catalog.getModelById(d9Model.id)!;
      expect(stillManual.capabilitySource).toBe('manual');
      expect(stillManual.contextWindow).toBe(200_000);
      expect(stillManual.maxOutput).toBe(32_000);
      expect(stillManual.tier).toBe('deep');
      expect(stillManual.enabled).toBe(true);
      expect(stillManual.sortOrder).toBe(5);
    } finally {
      fixture.database.close();
    }
  });

  it('hardens parseHttpUrl and validateProtocolBaseUrls against SSRF metadata IP, embedded credentials, query/hash, and protocol-relative overrides while keeping localhost and LAN IPs allowed', () => {
    const fixture = makeCatalogFixture();
    try {
      const expectValidationReject = (fn: () => unknown) => {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ModelServiceError);
        if (caught instanceof ModelServiceError) {
          expect(caught.statusCode).toBe(400);
          expect(caught.code).toBe('VALIDATION_ERROR');
        }
      };

      const badBaseUrls = [
        'https://user:pass@api.openai.com/v1',
        'https://token@api.openai.com/v1',
        'https://api.openai.com/v1?api_key=abc',
        'https://api.openai.com/v1?',
        'https://api.openai.com/v1#section',
        'http://169.254.169.254/latest/meta-data',
        'http://[::ffff:169.254.169.254]/v1',
        'http://0251.0376.0251.0376/v1',
      ];
      for (const badUrl of badBaseUrls) {
        expectValidationReject(() =>
          fixture.catalog.createProvider({
            displayName: 'Bad Provider',
            defaultProtocol: 'openai-chat',
            baseUrl: badUrl,
          }),
        );
      }

      const badProtocolOverrides = [
        '//evil.example.com/v1',
        '/\\evil.example.com/v1',
        '/anthropic/v1?leak=1',
        '/anthropic/v1#frag',
        'http://169.254.169.254/v1',
        'https://user:pass@evil.example.com/v1',
        'https://api.anthropic.com/v1?foo=bar',
      ];
      for (const badOverride of badProtocolOverrides) {
        expectValidationReject(() =>
          fixture.catalog.createProvider({
            displayName: 'Bad Override',
            defaultProtocol: 'openai-chat',
            baseUrl: 'https://api.openai.com/v1',
            protocolBaseUrls: { 'anthropic-messages': badOverride },
          }),
        );
      }

      // Localhost, loopback, and private LAN IPs remain allowed for Ollama / New API.
      const lanHost192 = ['192', '168', '1', '20'].join('.');
      const lanHost10 = ['10', '0', '0', '12'].join('.');
      const lanHost172 = ['172', '16', '0', '5'].join('.');
      const allowedUrls = [
        'http://127.0.0.1:11434/v1',
        'http://localhost:11434/v1',
        `http://${lanHost192}:3000/v1`,
        `http://${lanHost10}:3000/v1`,
        `http://${lanHost172}:3000/v1`,
      ];
      allowedUrls.forEach((baseUrl, idx) => {
        const created = fixture.catalog.createProvider({
          id: `allowed-${idx}`,
          displayName: `Allowed ${idx}`,
          defaultProtocol: 'openai-chat',
          baseUrl,
          protocolBaseUrls: {
            'anthropic-messages': '/anthropic/v1',
          },
        });
        expect(created.baseUrl).toBe(baseUrl);
      });
    } finally {
      fixture.database.close();
    }
  });

  it('promotes synced models to manual on any manual capability edit, blocks default->synced without both dimensions, wraps mutations in rollback-safe transactions, maps SQLITE_CONSTRAINT to 409, and reorders providers for candidate resolution', () => {
    const fixture = makeCatalogFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-a',
        displayName: 'Provider A',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9101/v1',
      });
      fixture.catalog.createProvider({
        id: 'prov-b',
        displayName: 'Provider B',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9102/v1',
      });

      // 1. Sync update missing contextWindow or maxOutput MUST NOT promote default -> synced.
      const d9Only = fixture.catalog.createModel({
        providerId: 'prov-a',
        modelId: 'd9-strict',
      });
      const partialSync1 = fixture.catalog.updateModel(d9Only.id, {
        capabilitySource: 'synced',
        inputModalities: ['text', 'image'],
      });
      expect(partialSync1.capabilitySource).toBe('default');

      const partialSync2 = fixture.catalog.updateModel(d9Only.id, {
        capabilitySource: 'synced',
        contextWindow: 128_000,
      });
      expect(partialSync2.capabilitySource).toBe('default');

      expect(() =>
        fixture.catalog.updateModel(d9Only.id, { enabled: true }),
      ).toThrow(ModelServiceError);

      // Supplying BOTH contextWindow and maxOutput promotes default -> synced.
      const fullSync = fixture.catalog.updateModel(d9Only.id, {
        capabilitySource: 'synced',
        contextWindow: 128_000,
        maxOutput: 16_384,
      });
      expect(fullSync.capabilitySource).toBe('synced');

      // Editing a non-capability field preserves 'synced'.
      const renamedSynced = fixture.catalog.updateModel(d9Only.id, {
        displayName: 'Renamed Synced',
        tier: 'deep',
      });
      expect(renamedSynced.capabilitySource).toBe('synced');

      // Manually editing ANY capability field (e.g. inputModalities / reasoningLevels / contextWindow / maxOutput) promotes synced -> manual!
      const manualEdited = fixture.catalog.updateModel(d9Only.id, {
        reasoningLevels: ['low', 'max'],
      });
      expect(manualEdited.capabilitySource).toBe('manual');

      // Future syncs must NEVER overwrite manual overrides!
      const postManualSyncCount = fixture.catalog.syncModelCapabilities(
        'prov-a',
        [
          {
            id: 'd9-strict',
            displayName: 'Upstream Overwrite',
            contextWindow: 32_000,
            maxOutput: 4_096,
            reasoningLevels: ['low'],
          },
        ],
      );
      expect(postManualSyncCount).toBe(0);
      expect(fixture.catalog.getModelById(d9Only.id)!.reasoningLevels).toEqual([
        'low',
        'max',
      ]);

      // 2. syncModelCapabilities executes atomically inside a transaction (rolls back on error).
      const batchM1 = fixture.catalog.createModel({
        providerId: 'prov-a',
        modelId: 'batch-1',
      });
      const batchM2 = fixture.catalog.createModel({
        providerId: 'prov-a',
        modelId: 'batch-2',
      });
      expect(() =>
        fixture.catalog.syncModelCapabilities('prov-a', [
          {
            id: 'batch-1',
            displayName: 'Batch 1',
            contextWindow: 64_000,
            maxOutput: 8_192,
          },
          {
            id: 'batch-2',
            displayName: 'Batch 2 Bad',
            contextWindow: -10,
            maxOutput: 8_192,
          },
        ]),
      ).toThrow(ModelServiceError);
      expect(fixture.database.db.isTransaction).toBe(false);
      // Because the transaction rolled back, batch-1 was NOT partially promoted!
      expect(fixture.catalog.getModelById(batchM1.id)!.capabilitySource).toBe(
        'default',
      );
      expect(fixture.catalog.getModelById(batchM2.id)!.capabilitySource).toBe(
        'default',
      );

      // 3. SQLITE_CONSTRAINT during INSERT maps cleanly to 409 SUBMISSION_CONFLICT and rolls back cleanly.
      fixture.database.db.exec(`
        CREATE TRIGGER test_block_provider_insert
        BEFORE INSERT ON model_providers
        WHEN NEW.id = 'constraint-boom'
        BEGIN
          SELECT RAISE(ABORT, 'SQLITE_CONSTRAINT: simulated conflict');
        END;
      `);
      let constraintErr: unknown;
      try {
        fixture.catalog.createProvider({
          id: 'constraint-boom',
          displayName: 'Constraint Boom',
          defaultProtocol: 'openai-chat',
          baseUrl: 'http://127.0.0.1:9109/v1',
        });
      } catch (err) {
        constraintErr = err;
      }
      expect(fixture.database.db.isTransaction).toBe(false);
      expect(constraintErr).toBeInstanceOf(ModelServiceError);
      if (constraintErr instanceof ModelServiceError) {
        expect(constraintErr.statusCode).toBe(409);
        expect(constraintErr.code).toBe('SUBMISSION_CONFLICT');
      }

      // 4. reorderProviders persists sortOrder and changes resolveCandidatesForInvocation priority!
      fixture.catalog.createModel({
        providerId: 'prov-a',
        modelId: 'shared-order-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });
      fixture.catalog.createModel({
        providerId: 'prov-b',
        modelId: 'shared-order-model',
        contextWindow: 128_000,
        maxOutput: 8_192,
      });

      const beforeReorder = fixture.catalog.resolveCandidatesForInvocation({
        model: 'shared-order-model',
      });
      expect(beforeReorder.map((c) => c.provider.summary.id)).toEqual([
        'prov-a',
        'prov-b',
      ]);

      const reorderedProviders = fixture.catalog.reorderProviders([
        'prov-b',
        'prov-a',
      ]);
      expect(reorderedProviders.map((p) => p.id)).toEqual(['prov-b', 'prov-a']);
      expect(reorderedProviders[0]!.sortOrder).toBe(0);
      expect(reorderedProviders[1]!.sortOrder).toBe(1);

      const afterReorder = fixture.catalog.resolveCandidatesForInvocation({
        model: 'shared-order-model',
      });
      expect(afterReorder.map((c) => c.provider.summary.id)).toEqual([
        'prov-b',
        'prov-a',
      ]);
    } finally {
      fixture.database.close();
    }
  });

  it('creates explicit synced models with verified dimensions and routes every creation through the unified resolver', () => {
    const fixture = makeCatalogFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-sync',
        displayName: 'Sync Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9100/v1',
      });

      const synced = fixture.catalog.createModel({
        providerId: 'prov-sync',
        modelId: 'gemini-4-neon',
        tier: 'deep',
        contextWindow: 1_048_576,
        maxOutput: 65_536,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
        capabilitySource: 'synced',
        enabled: true,
      });
      expect(synced).toMatchObject({
        capabilitySource: 'synced',
        enabled: true,
        tier: 'deep',
        contextWindow: 1_048_576,
        maxOutput: 65_536,
        inputModalities: ['text', 'image'],
        reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
      });

      const disabledSynced = fixture.catalog.createModel({
        providerId: 'prov-sync',
        modelId: 'claude-opus-5-5',
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        inputModalities: ['text', 'image'],
        capabilitySource: 'synced',
        enabled: false,
      });
      expect(disabledSynced).toMatchObject({
        capabilitySource: 'synced',
        enabled: false,
      });

      // The former ACP discovery shape now resolves through the unified Pi
      // matcher instead of the retired narrow legacy table.
      const formerlyShapeSniffed = fixture.catalog.createModel({
        providerId: 'prov-sync',
        modelId: 'gemini-4-carbon',
        inputModalities: ['text'],
        capabilitySource: 'default',
        enabled: false,
      });
      expect(formerlyShapeSniffed).toMatchObject({
        capabilitySource: 'known',
        enabled: true,
        contextWindow: 1_048_576,
        maxOutput: 32_768,
        inputModalities: ['text'],
      });

      // Explicit synced creation without the verified bundle keeps the
      // existing user-confirmed derivation contract.
      const userConfirmed = fixture.catalog.createModel({
        providerId: 'prov-sync',
        modelId: 'custom-reader-2',
        contextWindow: 32_771,
        capabilitySource: 'synced',
      });
      expect(userConfirmed).toMatchObject({
        capabilitySource: 'user-confirmed',
        enabled: true,
        maxOutput: 8_192,
      });
    } finally {
      fixture.database.close();
    }
  });
});
