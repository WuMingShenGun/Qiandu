import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  AcpAccountSummary,
  AcpProviderSummary,
  AcpUsageResponse,
  ModelCatalogEntry,
  ModelProviderSummary,
} from '@qiandu/shared';
import { REASONING_LEVELS } from '@qiandu/shared';
import { reasoningLabels } from '../shared/reasoning-labels.ts';
import { ApiClientError } from '../../lib/auth-client.ts';
import {
  computeReorderedIds,
  isSwitchableModelUnavailableError,
} from './constants.ts';
import { CapabilityCatalogSection } from './CapabilityCatalogSection.tsx';
import { ModelCatalogSection } from './ModelCatalogSection.tsx';
import type { ModelFormState } from './ModelFormFields.tsx';
import { ModelSettingsPanel } from './ModelSettingsPanel.tsx';
import { AcpAccountList, acpAccountDisplayName } from './AcpAccountList.tsx';
import { AcpAccountPoolSection } from './AcpAccountPoolSection.tsx';
import { AcpProviderCard } from './AcpProviderCard.tsx';
import { AcpSingleProviderGuidance } from './AcpSingleProviderGuidance.tsx';
import { AcpProviderForm } from './AcpProviderForm.tsx';
import { AcpProviderSection } from './AcpProviderSection.tsx';
import { AcpUsageSection } from './AcpUsagePanel.tsx';
import { ModelUnavailableBanner } from './ModelTrial.tsx';
import { ProviderListSection } from './ProviderListSection.tsx';

const SAMPLE_PROVIDERS: readonly ModelProviderSummary[] = [
  {
    id: 'prov-1',
    kind: 'http',
    displayName: 'Primary Provider',
    defaultProtocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    protocolBaseUrls: {},
    hasApiKey: true,
    apiKeyMasked: '****1234',
    preset: 'openai',
    allowFallback: true,
    maxConcurrency: 20,
    enabled: true,
    sortOrder: 0,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'prov-2',
    kind: 'http',
    displayName: 'Backup Provider',
    defaultProtocol: 'anthropic-messages',
    baseUrl: 'https://backup.example.com/v1',
    protocolBaseUrls: {},
    hasApiKey: true,
    apiKeyMasked: '****5678',
    preset: 'anthropic',
    allowFallback: false,
    maxConcurrency: 10,
    enabled: true,
    sortOrder: 1,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

const SAMPLE_MODELS: readonly ModelCatalogEntry[] = [
  {
    id: 'prov-2/claude-sonnet-4',
    providerId: 'prov-2',
    providerKind: 'http',
    providerDisplayName: 'Backup Provider',
    providerSortOrder: 1,
    modelId: 'claude-sonnet-4',
    displayName: 'Claude Sonnet 4',
    protocol: 'anthropic-messages',
    effectiveProtocol: 'anthropic-messages',
    tier: 'deep',
    contextWindow: 200_000,
    maxOutput: 16_384,
    inputModalities: ['text', 'image'],
    reasoningLevels: ['low', 'medium', 'high'],
    capabilitySource: 'manual',
    unitPrice: null,
    enabled: true,
    sortOrder: 0,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

describe('model-settings modular components and state helpers', () => {
  it('distinguishes every reasoning option in model order', () => {
    expect(REASONING_LEVELS.map((level) => reasoningLabels[level])).toEqual([
      '极低',
      '低',
      '中',
      '高',
      '极高',
      '最高',
    ]);
  });

  it('computes reordered provider IDs cleanly and renders move up/down reorder buttons', () => {
    expect(computeReorderedIds(['prov-1', 'prov-2'], 1, -1)).toEqual([
      'prov-2',
      'prov-1',
    ]);
    expect(computeReorderedIds(['prov-1', 'prov-2'], 0, 1)).toEqual([
      'prov-2',
      'prov-1',
    ]);
    expect(computeReorderedIds(['prov-1', 'prov-2'], 0, -1)).toBeNull();
    expect(computeReorderedIds(['prov-1', 'prov-2'], 1, 1)).toBeNull();

    const html = renderToStaticMarkup(
      createElement(ProviderListSection, {
        acpList: (renderHttp) => SAMPLE_PROVIDERS.map(renderHttp),
        expandedId: null,
        onExpand: () => undefined,
        renderCatalog: () => null,
        modelCountByProvider: { 'prov-1': 2, 'prov-2': 0 },
        providers: SAMPLE_PROVIDERS,
        loading: false,
        busy: true,
        testResults: {},
        upstreamModelsByProvider: {
          'prov-2': Array.from({ length: 37 }, (_, index) => ({
            id: 'choice-' + index,
            displayName: 'Choice ' + index,
          })),
        },
        onMoveProvider: () => undefined,
        onTestProvider: () => undefined,
        onSyncCapabilities: () => undefined,
        onEditProvider: () => undefined,
        onToggleProvider: () => undefined,
        onDeleteProvider: () => undefined,
        onPickDiscoveredModel: () => undefined,
      }),
    );

    expect(html).toContain('上移接入点 Primary Provider');
    expect(html).toContain('下移接入点 Primary Provider');
    expect(html).toContain('上移接入点 Backup Provider');
    expect(html).toContain('下移接入点 Backup Provider');
    expect(html).toContain('拉取并同步能力');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>\+ choice-36<\/button>/);
  });

  it('renders prominent manage-models toggle buttons with counts, icons, semantic accent styling, and expanded state', () => {
    const collapsedHtml = renderToStaticMarkup(
      createElement(ProviderListSection, {
        acpList: (renderHttp) => SAMPLE_PROVIDERS.map(renderHttp),
        expandedId: null,
        onExpand: () => undefined,
        renderCatalog: () => null,
        modelCountByProvider: { 'prov-1': 3 },
        providers: SAMPLE_PROVIDERS,
        loading: false,
        busy: false,
        testResults: {},
        upstreamModelsByProvider: {},
        onMoveProvider: () => undefined,
        onTestProvider: () => undefined,
        onSyncCapabilities: () => undefined,
        onEditProvider: () => undefined,
        onToggleProvider: () => undefined,
        onDeleteProvider: () => undefined,
        onPickDiscoveredModel: () => undefined,
      }),
    );

    expect(collapsedHtml).toContain('aria-label="管理模型 Primary Provider"');
    expect(collapsedHtml).toContain('管理模型（3）');
    expect(collapsedHtml).toContain('aria-label="管理模型 Backup Provider"');
    expect(collapsedHtml).toContain('管理模型（0）');
    const primaryBtnMatch = collapsedHtml.match(
      /<button[^>]*aria-label="管理模型 Primary Provider"[^>]*>.*?<\/button>/,
    );
    expect(primaryBtnMatch).not.toBeNull();
    expect(primaryBtnMatch![0]).toContain('aria-expanded="false"');
    expect(primaryBtnMatch![0]).toContain('bg-[var(--qiandu-tint)]');
    expect(primaryBtnMatch![0]).toContain('border');
    expect(primaryBtnMatch![0]).toContain('<svg');
    expect(primaryBtnMatch![0]).not.toContain('rotate-180');

    const expandedHtml = renderToStaticMarkup(
      createElement(ProviderListSection, {
        acpList: (renderHttp) => SAMPLE_PROVIDERS.map(renderHttp),
        expandedId: 'prov-1',
        onExpand: () => undefined,
        renderCatalog: () => null,
        modelCountByProvider: { 'prov-1': 3 },
        providers: SAMPLE_PROVIDERS,
        loading: false,
        busy: false,
        testResults: {},
        upstreamModelsByProvider: {},
        onMoveProvider: () => undefined,
        onTestProvider: () => undefined,
        onSyncCapabilities: () => undefined,
        onEditProvider: () => undefined,
        onToggleProvider: () => undefined,
        onDeleteProvider: () => undefined,
        onPickDiscoveredModel: () => undefined,
      }),
    );

    const expandedBtnMatch = expandedHtml.match(
      /<button[^>]*aria-label="管理模型 Primary Provider"[^>]*>.*?<\/button>/,
    );
    expect(expandedBtnMatch).not.toBeNull();
    expect(expandedBtnMatch![0]).toContain('aria-expanded="true"');
    expect(expandedBtnMatch![0]).toContain('收起模型');
    expect(expandedBtnMatch![0]).toContain('rotate-180');
  });

  it('collapses top add-model form by default and renders inline accordion edit/confirm forms inside the target model card', () => {
    const provider = SAMPLE_PROVIDERS[1]!;
    const secondModel: ModelCatalogEntry = {
      ...SAMPLE_MODELS[0]!,
      id: 'prov-2/custom-unverified',
      modelId: 'custom-unverified',
      displayName: 'Custom Unverified',
      capabilitySource: 'default',
      enabled: false,
      sortOrder: 1,
    };
    const twoModels = [SAMPLE_MODELS[0]!, secondModel];
    const baseForm: ModelFormState = {
      editingModelCatalogId: null,
      confirmingCapabilities: false,
      providerId: provider.id,
      modelIdInput: '',
      displayName: '',
      protocolOverride: '',
      tier: 'standard',
      contextWindow: '',
      maxOutput: '',
      modalities: ['text'],
      reasoningLevels: ['low', 'medium', 'high'],
    };
    const renderCatalog = (overrides: {
      addFormOpen: boolean;
      form?: Partial<ModelFormState>;
    }) =>
      renderToStaticMarkup(
        createElement(ModelCatalogSection, {
          provider,
          available: SAMPLE_MODELS,
          models: twoModels,
          form: { ...baseForm, ...overrides.form },
          addFormOpen: overrides.addFormOpen,
          busy: false,
          onChangeField: () => undefined,
          onToggleModality: () => undefined,
          onToggleReasoning: () => undefined,
          onOpenAddForm: () => undefined,
          onCancelEdit: () => undefined,
          onSubmit: () => undefined,
          onMoveModel: () => undefined,
          onEditModel: () => undefined,
          onConfirmCapabilities: () => undefined,
          onToggleModel: () => undefined,
          onDeleteModel: () => undefined,
        }),
      );

    // 1. Default collapsed state: no form at all, + 添加模型 button visible
    const collapsed = renderCatalog({ addFormOpen: false });
    expect(collapsed).toContain('+ 添加模型');
    expect(collapsed).not.toContain('<form');
    expect(collapsed).toContain('Claude Sonnet 4');
    expect(collapsed).toContain('Custom Unverified');

    // 2. Expanded top add form: form renders before <ul>, no duplicate 添加模型 toggle
    const adding = renderCatalog({
      addFormOpen: true,
      form: { modelIdInput: 'gpt-5-mini', displayName: 'GPT-5 Mini' },
    });
    expect(adding).toContain('<form');
    expect(adding.indexOf('<form')).toBeLessThan(adding.indexOf('<ul'));
    expect(adding).not.toContain('+ 添加模型');
    expect(adding).toContain('value="gpt-5-mini"');
    expect(adding).toContain('添加模型');

    // 3. Inline edit on first model: no top form, form inside first <li> only
    const editingFirst = renderCatalog({
      addFormOpen: false,
      form: {
        editingModelCatalogId: SAMPLE_MODELS[0]!.id,
        modelIdInput: SAMPLE_MODELS[0]!.modelId,
        displayName: SAMPLE_MODELS[0]!.displayName,
      },
    });
    expect(editingFirst.indexOf('<ul')).toBeLessThan(
      editingFirst.indexOf('<form'),
    );
    const listItems = editingFirst.match(/<li[^>]*>[\s\S]*?<\/li>/g) ?? [];
    expect(listItems).toHaveLength(2);
    expect(listItems[0]).toContain('<form');
    expect(listItems[0]).toContain('保存模型修改');
    expect(listItems[0]).toContain('取消编辑');
    expect(listItems[1]).not.toContain('<form');

    // 4. Inline confirm capabilities on unverified second model: form inside second <li> only
    const confirmingSecond = renderCatalog({
      addFormOpen: false,
      form: {
        editingModelCatalogId: secondModel.id,
        confirmingCapabilities: true,
        modelIdInput: secondModel.modelId,
        displayName: secondModel.displayName,
      },
    });
    const confirmItems =
      confirmingSecond.match(/<li[^>]*>[\s\S]*?<\/li>/g) ?? [];
    expect(confirmItems).toHaveLength(2);
    expect(confirmItems[0]).not.toContain('<form');
    expect(confirmItems[1]).toContain('<form');
    expect(confirmItems[1]).toContain('确认并启用');
    expect(confirmItems[1]).toContain('取消编辑');

    // 5. Added models filter bar renders when models exist and hides when empty
    expect(collapsed).toContain('type="search"');
    expect(collapsed).toContain(
      `aria-label="筛选 ${provider.displayName} 已添加的模型"`,
    );
    expect(collapsed).toContain('placeholder="按模型 ID 或名称筛选"');
    expect(collapsed).toContain('2 / 2');

    const emptyCatalog = renderToStaticMarkup(
      createElement(ModelCatalogSection, {
        provider,
        available: [],
        models: [],
        form: baseForm,
        addFormOpen: false,
        busy: false,
        onChangeField: () => undefined,
        onToggleModality: () => undefined,
        onToggleReasoning: () => undefined,
        onOpenAddForm: () => undefined,
        onCancelEdit: () => undefined,
        onSubmit: () => undefined,
        onMoveModel: () => undefined,
        onEditModel: () => undefined,
        onConfirmCapabilities: () => undefined,
        onToggleModel: () => undefined,
        onDeleteModel: () => undefined,
      }),
    );
    expect(emptyCatalog).not.toContain('type="search"');
  });

  it('surfaces 「换一个模型」 action when MODEL_UNAVAILABLE has canSwitchModel=true and omits it when canSwitchModel=false', () => {
    const switchableError = new ApiClientError({
      status: 503,
      code: 'MODEL_UNAVAILABLE',
      category: 'model_unavailable',
      message: 'Model "gpt-4o" failed on provider "Primary Provider".',
      canSwitchModel: true,
    });
    const aiOffError = new ApiClientError({
      status: 503,
      code: 'MODEL_UNAVAILABLE',
      category: 'model_unavailable',
      message: 'Global AI switch is currently disabled (ai_off).',
      canSwitchModel: false,
    });
    const validationError = new ApiClientError({
      status: 400,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: 'Invalid payload.',
    });

    expect(isSwitchableModelUnavailableError(switchableError)).toBe(true);
    expect(isSwitchableModelUnavailableError(aiOffError)).toBe(false);
    expect(isSwitchableModelUnavailableError(validationError)).toBe(false);

    const switchableHtml = renderToStaticMarkup(
      createElement(ModelUnavailableBanner, {
        error: switchableError,
        alternativeModels: SAMPLE_MODELS,
        onSwitchModel: () => undefined,
      }),
    );
    expect(switchableHtml).toContain('换一个模型');

    const aiOffHtml = renderToStaticMarkup(
      createElement(ModelUnavailableBanner, {
        error: aiOffError,
        alternativeModels: SAMPLE_MODELS,
        onSwitchModel: () => undefined,
      }),
    );
    expect(aiOffHtml).not.toContain('换一个模型');
  });
});

it('shows routing defaults before supplier management alongside other AI services', () => {
  const html = renderToStaticMarkup(createElement(ModelSettingsPanel));
  expect(html).toMatch(/>默认模型<.*>AI 供应商管理</s);
  for (const label of [
    'AI 助手',
    '添加 HTTP 接入点',
    '添加 ACP 接入点',
    '向量语义检索',
    '联网搜索',
    '扫描页 OCR 设置',
    '前往 OCR 设置',
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain('正在加载 OCR 配置');
  expect(html).not.toContain('OCR 扫描识别配置');
  expect(html).not.toMatch(/开始连接|高级设置|D9/);
});

it('renders capability catalog version, timestamps, and manual refresh action', () => {
  const html = renderToStaticMarkup(
    createElement(CapabilityCatalogSection, {
      status: {
        version: '1.9.0',
        source: 'cached',
        updatedAt: '2026-12-20T01:00:00.000Z',
        lastCheckedAt: '2026-12-20T02:00:00.000Z',
        modelCount: 613,
      },
      refreshing: false,
      busy: false,
      errorMessage: null,
      onRefresh: () => undefined,
    }),
  );
  expect(html).toContain('模型能力库');
  expect(html).toContain('v1.9.0');
  expect(html).toContain('运行期热更新缓存');
  expect(html).toContain('上次更新');
  expect(html).toContain('上次检查');
  expect(html).toContain('共 613 个模型');
  expect(html).toContain('更新模型能力库');
  expect(html).not.toContain('disabled=""');

  const refreshingHtml = renderToStaticMarkup(
    createElement(CapabilityCatalogSection, {
      status: null,
      refreshing: true,
      busy: true,
      errorMessage: '网络异常，已保留现有能力库。',
      onRefresh: () => undefined,
    }),
  );
  expect(refreshingHtml).toContain('正在读取模型能力库状态');
  expect(refreshingHtml).toContain('正在更新模型能力库');
  expect(refreshingHtml).toContain('网络异常，已保留现有能力库。');
  expect(refreshingHtml).toMatch(/<button[^>]*disabled/);

  const failedHtml = renderToStaticMarkup(
    createElement(CapabilityCatalogSection, {
      status: null,
      refreshing: false,
      busy: false,
      errorMessage: '读取模型能力库状态失败。',
      onRefresh: () => undefined,
    }),
  );
  expect(failedHtml).toContain('模型能力库状态读取失败');
  expect(failedHtml).toContain('读取模型能力库状态失败。');
  expect(failedHtml).not.toContain('正在读取模型能力库状态');
});

it('renders the ACP provider section around agy only without legacy driver options or copy', () => {
  const html = renderToStaticMarkup(
    createElement(AcpProviderSection, {
      formVersion: 0,
      ordered: [],
      expandedId: null,
      onExpand: () => undefined,
      renderHttp: () => null,
      renderCatalog: () => null,
      onMove: () => undefined,
      showForm: true,
      onEdit: () => undefined,
      onClose: () => undefined,
      reloadTick: 0,
      busy: false,
      onBusyChange: () => undefined,
      onNotice: () => undefined,
      onError: () => undefined,
      onCatalogChanged: () => undefined,
    }),
  );
  expect(html).toContain('Antigravity CLI (agy)');
  expect(html).toContain('例如：agy');
  expect(html).not.toContain('ACP 驱动');
  expect(html).not.toContain('<select');
  expect(html).not.toContain('gemini-cli');
  expect(html).not.toContain('custom-acp');
});

it('renders ACP card and form states with semantic theme tokens only', () => {
  const baseProvider: AcpProviderSummary = {
    id: 'acp-provider-1',
    kind: 'acp',
    displayName: 'Antigravity CLI (agy)',
    driver: 'agy',
    command: 'agy',
    args: ['acp', '--agent', 'qiandu-chat'],
    authHome: '/var/lib/qiandu/secrets/acp/acp-provider-1',
    authHomeExternal: false,
    authStatus: 'logged_in',
    accountLabel: 'reader@example.test',
    envKeys: ['HTTP_PROXY'],
    envHash: 'abc123',
    pureChat: true,
    idleTimeoutMs: 900_000,
    allowFallback: false,
    maxConcurrency: 4,
    enabled: true,
    sortOrder: 0,
    running: false,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
  const renderCard = (
    overrides: Partial<AcpProviderSummary>,
    options: { testOk?: boolean; accountPool?: React.ReactNode } = {},
  ) =>
    renderToStaticMarkup(
      createElement(AcpProviderCard, {
        controls: null,
        catalog: null,
        accountPool: options.accountPool,
        provider: { ...baseProvider, ...overrides },
        busy: false,
        activeLogin: {
          sessionId: 'login-session-1',
          providerId: baseProvider.id,
          authUrl: 'https://accounts.example.test/oauth',
          status: 'logging_in',
          message: '等待完成登录',
        },
        callbackInput: '',
        verifyPath: '',
        testResult: {
          ok: options.testOk ?? true,
          providerId: baseProvider.id,
          latencyMs: 12,
          authStatus: 'logged_in',
          toolCallCount: 0,
          permissionRequestCount: 1,
          blockedMethodCount: 2,
          message: 'pong',
        },
        usageReloadToken: 0,
        onChangeCallbackInput: () => undefined,
        onChangeVerifyPath: () => undefined,
        onStartLogin: () => undefined,
        onCompleteLogin: () => undefined,
        onVerifyExisting: () => undefined,
        onLogout: () => undefined,
        onTest: () => undefined,
        onRefreshModels: () => undefined,
        onEdit: () => undefined,
        onToggle: () => undefined,
        onDelete: () => undefined,
      }),
    );
  const formHtml = renderToStaticMarkup(
    createElement(AcpProviderForm, {
      presets: [],
      form: {
        editingId: 'acp-provider-1',
        driver: 'agy',
        displayName: 'Antigravity CLI (agy)',
        command: 'agy',
        argsText: 'acp --agent qiandu-chat',
        authHome: '',
        maxConcurrency: '4',
        allowFallback: false,
        envRaw: '',
        clearEnv: true,
      },
      busy: false,
      onApplyPreset: () => undefined,
      onChangeField: () => undefined,
      onToggleClearEnv: () => undefined,
      onSubmit: () => undefined,
    }),
  );
  const loggedInHtml = renderCard(
    { authStatus: 'logged_in' },
    { testOk: true },
  );
  const pooledLoggedInHtml = renderCard(
    { authStatus: 'logged_in' },
    {
      testOk: true,
      accountPool: createElement(
        'section',
        { 'aria-label': 'AGY 账号池' },
        'AGY 账号池',
      ),
    },
  );
  const combined = [
    loggedInHtml,
    renderCard({ authStatus: 'logging_in' }, { testOk: false }),
    renderCard({ authStatus: 'expired' }),
    renderCard({ authStatus: 'logged_out' }),
    formHtml,
  ].join('\n');

  expect(loggedInHtml).toContain('账号额度');
  expect(loggedInHtml).toContain('正在加载账号额度');
  expect(pooledLoggedInHtml).toContain('AGY 账号池');
  expect(pooledLoggedInHtml).not.toContain('账号额度');
  expect(pooledLoggedInHtml).not.toContain('aria-label="账号额度"');
  expect(renderCard({ authStatus: 'logged_out' })).not.toContain('账号额度');

  for (const forbidden of [
    'bg-white',
    'bg-emerald-50',
    'text-emerald-800',
    'bg-amber-100',
    'text-amber-900',
    'bg-red-50',
    'text-red-800',
    'hover:bg-[#f3ece2]',
    'text-amber-800',
    'hover:bg-amber-50',
    'text-red-700',
    'hover:bg-red-50',
    'border-amber-200',
    'bg-amber-50/70',
    'text-amber-950',
    'text-white',
  ]) {
    expect(combined).not.toContain(forbidden);
  }
  for (const token of [
    'var(--qiandu-ok-bg)',
    'var(--qiandu-ok-text)',
    'var(--qiandu-warn-bg)',
    'var(--qiandu-warn-text)',
    'var(--qiandu-danger-bg)',
    'var(--qiandu-danger-text)',
    'var(--qiandu-wash)',
    'var(--qiandu-contrast)',
    'var(--qiandu-paper)',
  ]) {
    expect(combined).toContain(token);
  }
});

it('renders AGY account pool rows with display priority, badges, and all manual actions', () => {
  expect(
    acpAccountDisplayName({ nickname: ' 主号 ', accountLabel: 'cli-main' }),
  ).toBe('主号');
  expect(
    acpAccountDisplayName({ nickname: null, accountLabel: 'cli-backup' }),
  ).toBe('cli-backup');
  expect(acpAccountDisplayName({ nickname: '', accountLabel: null })).toBe(
    '默认账号',
  );

  const accounts: readonly AcpAccountSummary[] = [
    {
      id: 'acct-active',
      providerId: 'acp-provider-1',
      nickname: '主号',
      accountLabel: 'cli-main@example.test',
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-active',
      isManagedAuthHome: true,
      authStatus: 'logged_in',
      isActive: true,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:00:00.000Z',
      updatedAt: '2026-12-19T09:00:00.000Z',
    },
    {
      id: 'acct-backup',
      providerId: 'acp-provider-1',
      nickname: null,
      accountLabel: 'backup@example.test',
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-backup',
      isManagedAuthHome: true,
      authStatus: 'logged_in',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:05:00.000Z',
      updatedAt: '2026-12-19T09:05:00.000Z',
    },
    {
      id: 'acct-expired',
      providerId: 'acp-provider-1',
      nickname: null,
      accountLabel: null,
      authHome: '/srv/external-agy-home',
      isManagedAuthHome: false,
      authStatus: 'expired',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:10:00.000Z',
      updatedAt: '2026-12-19T09:10:00.000Z',
    },
    {
      id: 'acct-logging',
      providerId: 'acp-provider-1',
      nickname: '登录中号',
      accountLabel: 'logging@example.test',
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-logging',
      isManagedAuthHome: true,
      authStatus: 'logging_in',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:15:00.000Z',
      updatedAt: '2026-12-19T09:15:00.000Z',
    },
    {
      id: 'acct-logged-out',
      providerId: 'acp-provider-1',
      nickname: '未登录号',
      accountLabel: null,
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-logged-out',
      isManagedAuthHome: true,
      authStatus: 'logged_out',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:20:00.000Z',
      updatedAt: '2026-12-19T09:20:00.000Z',
    },
  ];

  const renderList = (
    overrides: Partial<React.ComponentProps<typeof AcpAccountList>> = {},
  ) =>
    renderToStaticMarkup(
      createElement(AcpAccountList, {
        accounts,
        busy: false,
        loading: false,
        loginSessions: {},
        callbackInputs: {},
        renamingId: null,
        renameValue: '',
        editingAuthHomeId: null,
        editAuthHome: '',
        onActivate: () => undefined,
        onStartLogin: () => undefined,
        onChangeCallbackInput: () => undefined,
        onCompleteLogin: () => undefined,
        onVerifyExisting: () => undefined,
        onStartRename: () => undefined,
        onChangeRenameValue: () => undefined,
        onSaveRename: () => undefined,
        onCancelRename: () => undefined,
        onStartEditAuthHome: () => undefined,
        onChangeEditAuthHome: () => undefined,
        onSaveAuthHome: () => undefined,
        onCancelEditAuthHome: () => undefined,
        onTest: () => undefined,
        onLogout: () => undefined,
        onRequestDelete: () => undefined,
        ...overrides,
      }),
    );

  const html = renderList();
  expect(html).toContain('aria-label="AGY 账号池列表"');
  expect(html).toContain('data-account-id="acct-active"');
  expect(html).toContain('主号');
  expect(html).toContain('当前使用');
  expect(html).toContain('已登录');
  expect(html).toContain('CLI 标识：cli-main@example.test');
  expect(html).toContain('受管隔离目录');
  expect(html).toContain('backup@example.test');
  expect(html).toContain('默认账号');
  expect(html).toContain('登录已过期');
  expect(html).toContain('外部挂载目录');
  expect(html).toContain('aria-label="重命名账号 主号"');
  expect(html).toContain('aria-label="重命名账号 默认账号"');
  expect(html).toContain('aria-label="修改凭据目录 默认账号"');
  expect(html).toContain('修改目录');
  expect(html).not.toContain('编辑备注');
  for (const action of [
    '设为当前使用',
    'OAuth 登录',
    '校验已有目录',
    '测试',
    '登出',
    '删除',
  ]) {
    expect(html).toContain(action);
  }
  expect(html).toMatch(
    /<button[^>]*disabled=""[^>]*aria-label="设为当前使用 主号"/,
  );
  expect(html).toMatch(
    /<button[^>]*aria-label="设为当前使用 backup@example\.test"/,
  );
  expect(html).not.toMatch(
    /<button[^>]*disabled=""[^>]*aria-label="设为当前使用 backup@example\.test"/,
  );

  expect((html.match(/aria-label="设为当前使用 /g) ?? []).length).toBe(5);
  const activateButton = (label: string) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = html.match(
      new RegExp(`<button[^>]*aria-label="${escaped}"[^>]*>`),
    );
    if (!match) {
      throw new Error(`Missing activate button for ${label}`);
    }
    return match[0];
  };

  const activeButton = activateButton('设为当前使用 主号');
  expect(activeButton).toContain('disabled=""');
  expect(activeButton).toContain('title="当前正在使用此账号。"');

  const backupButton = activateButton('设为当前使用 backup@example.test');
  expect(backupButton).not.toContain('disabled=""');
  expect(backupButton).toContain('title="点击将此账号设为当前使用。"');

  const expiredMessage =
    '该账号登录已过期，请先重新完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
  const expiredButton = activateButton('设为当前使用 默认账号');
  expect(expiredButton).toContain('disabled=""');
  expect(expiredButton).toContain(`title="${expiredMessage}"`);
  expect(expiredButton).toContain(
    'aria-describedby="acp-account-activate-hint-acct-expired"',
  );
  expect(html).toContain('id="acp-account-activate-hint-acct-expired"');
  expect(html).toContain(expiredMessage);

  const loggingMessage =
    '该账号正在 OAuth 登录中，请先完成当前登录后再设为当前使用。';
  const loggingButton = activateButton('设为当前使用 登录中号');
  expect(loggingButton).toContain('disabled=""');
  expect(loggingButton).toContain(`title="${loggingMessage}"`);
  expect(loggingButton).toContain(
    'aria-describedby="acp-account-activate-hint-acct-logging"',
  );
  expect(html).toContain('id="acp-account-activate-hint-acct-logging"');
  expect(html).toContain(loggingMessage);

  const loggedOutMessage =
    '该账号未登录，请先完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
  const loggedOutButton = activateButton('设为当前使用 未登录号');
  expect(loggedOutButton).toContain('disabled=""');
  expect(loggedOutButton).toContain(`title="${loggedOutMessage}"`);
  expect(loggedOutButton).toContain(
    'aria-describedby="acp-account-activate-hint-acct-logged-out"',
  );
  expect(html).toContain('id="acp-account-activate-hint-acct-logged-out"');
  expect(html).toContain(loggedOutMessage);

  const renamingHtml = renderList({
    renamingId: 'acct-backup',
    renameValue: '备用号',
  });
  expect(renamingHtml).toContain('aria-label="账号名称 backup@example.test"');
  expect(renamingHtml).toContain('value="备用号"');
  expect(renamingHtml).toContain(
    'aria-label="保存账号名称 backup@example.test"',
  );
  expect(renamingHtml).toContain('aria-label="取消重命名 backup@example.test"');

  const authHomeEditingHtml = renderList({
    editingAuthHomeId: 'acct-expired',
    editAuthHome: '/srv/external-agy-home',
  });
  expect(authHomeEditingHtml).toContain('凭据目录（留空保持当前目录');
  expect(authHomeEditingHtml).toContain('aria-label="凭据目录 默认账号"');
  expect(authHomeEditingHtml).toContain('value="/srv/external-agy-home"');
  expect(authHomeEditingHtml).toContain('保存目录');
  expect(authHomeEditingHtml).toContain('取消');

  const loginHtml = renderList({
    loginSessions: {
      'acct-backup': {
        sessionId: 's-acct',
        providerId: 'acp-provider-1',
        accountId: 'acct-backup',
        authUrl: 'https://accounts.example.test/oauth',
        status: 'logging_in',
        message: '等待回调',
      },
    },
    callbackInputs: { 'acct-backup': '' },
  });
  expect(loginHtml).toContain('通道 A（无头 OAuth）');
  expect(loginHtml).toContain('https://accounts.example.test/oauth');
  expect(loginHtml).toContain('完成登录');
  expect(loginHtml).toMatch(/<button[^>]*disabled=""[^>]*>完成登录<\/button>/);

  expect(renderList({ accounts: [], loading: true })).toContain(
    '正在加载 AGY 账号池',
  );
  expect(renderList({ accounts: [], loading: false })).toContain(
    '暂无 AGY 账号',
  );
  expect(html).not.toContain('bg-white');
  expect(html).not.toContain('confirm(');
});

it('renders single-AGY guidance directing duplicate provider attempts to the account pool', () => {
  const html = renderToStaticMarkup(
    createElement(AcpSingleProviderGuidance, {
      providerName: 'Antigravity CLI (agy)',
      onDismiss: () => undefined,
    }),
  );
  expect(html).toContain('role="status"');
  expect(html).toContain('系统仅支持一个逻辑 AGY 接入点');
  expect(html).toContain('AGY');
  expect(html).toContain('账号池');
  expect(html).toContain('知道了');
  expect(html).not.toContain('<form');
});

it('renders the embedded AGY account pool section with manual-switch guidance and add controls', () => {
  const provider: AcpProviderSummary = {
    id: 'acp-provider-1',
    kind: 'acp',
    displayName: 'Antigravity CLI (agy)',
    driver: 'agy',
    command: 'agy',
    args: ['acp', '--agent', 'qiandu-chat'],
    authHome: 'secrets/acp/acp-provider-1',
    authHomeExternal: false,
    authStatus: 'logged_in',
    accountLabel: 'reader@example.test',
    envKeys: [],
    envHash: '',
    pureChat: true,
    idleTimeoutMs: 900_000,
    allowFallback: false,
    maxConcurrency: 4,
    enabled: true,
    sortOrder: 0,
    running: false,
    createdAt: '2026-12-19T09:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
  };
  const html = renderToStaticMarkup(
    createElement(AcpAccountPoolSection, {
      provider,
      busy: false,
      reloadToken: 0,
      onBusyChange: () => undefined,
      onNotice: () => undefined,
      onError: () => undefined,
      onReloadProvider: () => undefined,
    }),
  );
  expect(html).toContain('aria-label="AGY 账号池"');
  expect(html).toContain('AGY 账号池');
  expect(html).toContain('添加 AGY 账号');
  expect(html).toContain('不会自动切换');
  expect(html).toContain('正在加载 AGY 账号池');
  expect(html).not.toContain('confirm(');
  expect(html).not.toContain('window.alert');
});

it('renders persisted per-account usage snapshots, refresh times, placeholders, and manual refresh buttons', () => {
  const accounts: readonly AcpAccountSummary[] = [
    {
      id: 'acct-active',
      providerId: 'acp-provider-1',
      nickname: '主号',
      accountLabel: 'cli-main@example.test',
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-active',
      isManagedAuthHome: true,
      authStatus: 'logged_in',
      isActive: true,
      usageSnapshot: {
        status: 'ok',
        message: '已获取账号额度。',
        fetchedAt: '2026-12-20T09:30:00.000Z',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 系列模型配额',
            buckets: [
              {
                window: '5h',
                remainingFraction: 0.82,
                resetTime: '2026-12-20T15:00:00.000Z',
                description: '5 小时滚动窗口',
              },
              {
                window: 'weekly',
                remainingFraction: 0.45,
                resetTime: '2026-12-25T00:00:00.000Z',
                description: '每周配额',
              },
            ],
          },
        ],
      },
      usageUpdatedAt: '2026-12-20T09:30:00.000Z',
      createdAt: '2026-12-19T09:00:00.000Z',
      updatedAt: '2026-12-20T09:30:00.000Z',
    },
    {
      id: 'acct-backup',
      providerId: 'acp-provider-1',
      nickname: '备用号',
      accountLabel: 'backup@example.test',
      authHome:
        '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-backup',
      isManagedAuthHome: true,
      authStatus: 'logged_in',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:05:00.000Z',
      updatedAt: '2026-12-19T09:05:00.000Z',
    },
    {
      id: 'acct-expired',
      providerId: 'acp-provider-1',
      nickname: '过期号',
      accountLabel: null,
      authHome: '/srv/external-agy-home',
      isManagedAuthHome: false,
      authStatus: 'expired',
      isActive: false,
      usageSnapshot: null,
      usageUpdatedAt: null,
      createdAt: '2026-12-19T09:10:00.000Z',
      updatedAt: '2026-12-19T09:10:00.000Z',
    },
  ];
  const html = renderToStaticMarkup(
    createElement(AcpAccountList, {
      accounts,
      busy: false,
      loading: false,
      loginSessions: {},
      callbackInputs: {},
      renamingId: null,
      renameValue: '',
      editingAuthHomeId: null,
      editAuthHome: '',
      onActivate: () => undefined,
      onStartLogin: () => undefined,
      onChangeCallbackInput: () => undefined,
      onCompleteLogin: () => undefined,
      onVerifyExisting: () => undefined,
      onStartRename: () => undefined,
      onChangeRenameValue: () => undefined,
      onSaveRename: () => undefined,
      onCancelRename: () => undefined,
      onStartEditAuthHome: () => undefined,
      onChangeEditAuthHome: () => undefined,
      onSaveAuthHome: () => undefined,
      onCancelEditAuthHome: () => undefined,
      onTest: () => undefined,
      onLogout: () => undefined,
      onRequestDelete: () => undefined,
    }),
  );
  expect(html).toContain('aria-label="账号额度 主号"');
  expect(html).toContain('aria-label="刷新额度 主号"');
  expect(html).toContain('5 小时剩余');
  expect(html).toContain('每周剩余');
  expect(html).toContain('82%');
  expect(html).toContain('45%');
  expect(html).toContain('刷新时间：');
  expect(html).toContain('上次刷新时间：');
  expect(html).toContain('<time dateTime="2026-12-20T09:30:00.000Z">');
  expect(html).toContain('aria-label="刷新额度 备用号"');
  expect(html).toContain('aria-label="账号额度 备用号"');
  expect(html).toContain('尚未刷新额度，点击「刷新额度」获取最新数据。');
  expect(html).not.toContain('aria-label="刷新额度 过期号"');
  expect(html).toContain('aria-label="账号额度 过期号"');
  expect(html).not.toContain('bg-white');
});

it('hides manual usage refresh for logged_out accounts and allows it for the active expired account', () => {
  const baseAccount: AcpAccountSummary = {
    id: 'acct-base',
    providerId: 'acp-provider-1',
    nickname: '基础号',
    accountLabel: null,
    authHome: '/var/lib/qiandu/secrets/acp/acp-provider-1/accounts/acct-base',
    isManagedAuthHome: true,
    authStatus: 'logged_in',
    isActive: false,
    usageSnapshot: null,
    usageUpdatedAt: null,
    createdAt: '2026-12-19T09:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
  };
  const renderList = (accounts: readonly AcpAccountSummary[]) =>
    renderToStaticMarkup(
      createElement(AcpAccountList, {
        accounts,
        busy: false,
        loading: false,
        loginSessions: {},
        callbackInputs: {},
        renamingId: null,
        renameValue: '',
        editingAuthHomeId: null,
        editAuthHome: '',
        onActivate: () => undefined,
        onStartLogin: () => undefined,
        onChangeCallbackInput: () => undefined,
        onCompleteLogin: () => undefined,
        onVerifyExisting: () => undefined,
        onStartRename: () => undefined,
        onChangeRenameValue: () => undefined,
        onSaveRename: () => undefined,
        onCancelRename: () => undefined,
        onStartEditAuthHome: () => undefined,
        onChangeEditAuthHome: () => undefined,
        onSaveAuthHome: () => undefined,
        onCancelEditAuthHome: () => undefined,
        onTest: () => undefined,
        onLogout: () => undefined,
        onRequestDelete: () => undefined,
      }),
    );
  const loggedOutActive: AcpAccountSummary = {
    ...baseAccount,
    id: 'acct-logged-out-active',
    nickname: '未登录主号',
    authStatus: 'logged_out',
    isActive: true,
  };
  const expiredActive: AcpAccountSummary = {
    ...baseAccount,
    id: 'acct-expired-active',
    nickname: '过期主号',
    authStatus: 'expired',
    isActive: true,
  };
  const expiredInactive: AcpAccountSummary = {
    ...baseAccount,
    id: 'acct-expired-inactive',
    nickname: '过期备用',
    authStatus: 'expired',
    isActive: false,
  };
  const loggedOutHtml = renderList([loggedOutActive]);
  expect(loggedOutHtml).toContain('aria-label="账号额度 未登录主号"');
  expect(loggedOutHtml).not.toContain('aria-label="刷新额度 未登录主号"');
  const expiredHtml = renderList([expiredActive, expiredInactive]);
  expect(expiredHtml).toContain('aria-label="刷新额度 过期主号"');
  expect(expiredHtml).not.toContain('aria-label="刷新额度 过期备用"');
});

it('renders unrefreshed placeholder state without progress bars or automatic data', () => {
  const html = renderToStaticMarkup(
    createElement(AcpUsageSection, {
      usage: {
        providerId: 'acp-provider-1',
        status: 'not_fetched',
        message: '尚未刷新额度，点击「刷新额度」获取最新数据。',
        fetchedAt: null,
        cached: true,
        groups: [],
      },
      loading: false,
      error: null,
      onRefresh: () => undefined,
    }),
  );
  expect(html).toContain('尚未刷新额度，点击「刷新额度」获取最新数据。');
  expect(html).toContain('刷新额度');
  expect(html).not.toContain('progressbar');
  expect(html).not.toContain('上次刷新');
});

it('renders ACP usage percentages, local reset times, full-quota 满额, and degraded prompts with semantic tokens', () => {
  const baseUsage: AcpUsageResponse = {
    providerId: 'acp-provider-1',
    status: 'ok',
    message: '已获取账号额度。',
    fetchedAt: '2026-12-19T10:00:00.000Z',
    cached: true,
    groups: [
      {
        name: 'Gemini Models',
        description: 'Gemini 系列模型配额',
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.82,
            resetTime: '2026-12-19T15:00:00.000Z',
            description: '5 小时滚动窗口',
          },
          {
            window: 'weekly',
            remainingFraction: 0.45,
            resetTime: '2026-12-25T00:00:00.000Z',
            description: '每周配额',
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        description: 'Claude 与 GPT 模型配额',
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.15,
            resetTime: '2026-12-19T16:30:00.000Z',
            description: '5 小时滚动窗口',
          },
          {
            window: 'weekly',
            remainingFraction: 1,
            resetTime: null,
            description: '每周配额',
          },
        ],
      },
    ],
  };
  const normalHtml = renderToStaticMarkup(
    createElement(AcpUsageSection, {
      usage: baseUsage,
      loading: false,
      error: null,
      onRefresh: () => undefined,
    }),
  );
  expect(normalHtml).toContain('账号额度');
  expect(normalHtml).toContain('Gemini Models');
  expect(normalHtml).toContain('5 小时剩余');
  expect(normalHtml).toContain('82%');
  expect(normalHtml).toContain('每周剩余');
  expect(normalHtml).toContain('45%');
  expect(normalHtml).toContain('15%');
  expect(normalHtml).toContain('100%');
  expect(normalHtml).toContain('刷新时间：');
  expect(normalHtml).toContain('满额');
  expect(normalHtml).toContain('刷新额度');
  expect(normalHtml).toContain('上次刷新：');
  expect(normalHtml).toContain('（缓存）');
  expect(normalHtml).toContain('aria-valuenow="82"');
  expect(normalHtml).toContain('style="width:82%"');
  expect(normalHtml).toContain('5 小时滚动窗口');
  expect(normalHtml).not.toContain('2026-12-19T15:00:00.000Z');
  expect(normalHtml).not.toContain('2026-12-25T00:00:00.000Z');

  const fullUsage: AcpUsageResponse = {
    ...baseUsage,
    cached: false,
    groups: [
      {
        name: 'Gemini Models',
        description: null,
        buckets: [
          {
            window: '5h',
            remainingFraction: 1,
            resetTime: null,
            description: null,
          },
          {
            window: 'weekly',
            remainingFraction: 1,
            resetTime: null,
            description: null,
          },
        ],
      },
    ],
  };
  const fullHtml = renderToStaticMarkup(
    createElement(AcpUsageSection, {
      usage: fullUsage,
      loading: false,
      error: null,
      onRefresh: () => undefined,
    }),
  );
  expect(fullHtml.match(/满额/g)).toHaveLength(2);
  expect(fullHtml).not.toContain('刷新时间未知');

  const timeoutHtml = renderToStaticMarkup(
    createElement(AcpUsageSection, {
      usage: {
        providerId: 'acp-provider-1',
        status: 'timeout',
        message: '额度查询超时（1000ms），请稍后点击「刷新额度」重试。',
        fetchedAt: '2026-12-19T10:00:00.000Z',
        cached: false,
        groups: [],
      },
      loading: false,
      error: null,
      onRefresh: () => undefined,
    }),
  );
  expect(timeoutHtml).toContain('role="alert"');
  expect(timeoutHtml).toContain('额度查询超时');
  expect(timeoutHtml).not.toContain('progressbar');
  expect(timeoutHtml).not.toContain('disabled=""');

  const errorHtml = renderToStaticMarkup(
    createElement(AcpUsageSection, {
      usage: null,
      loading: false,
      error: '账号额度加载失败。',
      onRefresh: () => undefined,
    }),
  );
  expect(errorHtml).toContain('role="alert"');
  expect(errorHtml).toContain('账号额度加载失败。');
  expect(errorHtml).not.toContain('disabled=""');

  const combinedUsage = [normalHtml, fullHtml, timeoutHtml, errorHtml].join(
    '\n',
  );
  for (const forbidden of [
    'bg-white',
    'text-emerald-800',
    'bg-emerald-50',
    'bg-amber-100',
    'text-amber-900',
    'bg-red-50',
    'text-red-800',
    'text-white',
    'hover:bg-[#f3ece2]',
  ]) {
    expect(combinedUsage).not.toContain(forbidden);
  }
  for (const token of [
    'var(--qiandu-sage)',
    'var(--qiandu-warn-text)',
    'var(--qiandu-danger-text)',
    'var(--qiandu-wash)',
    'var(--qiandu-ink)',
    'var(--qiandu-muted)',
    'var(--qiandu-surface)',
    'var(--qiandu-border)',
    'var(--qiandu-accent)',
    'var(--qiandu-warn-bg)',
    'var(--qiandu-warn-border)',
    'var(--qiandu-danger-bg)',
    'var(--qiandu-danger-border)',
  ]) {
    expect(combinedUsage).toContain(token);
  }
});
