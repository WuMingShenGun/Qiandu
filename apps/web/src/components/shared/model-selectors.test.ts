import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  CheckpointItemView,
  ModelCatalogEntry,
  QuoteAnchor,
  ReasoningLevel,
  TierModelDefaultSlot,
} from '@qiandu/shared';
import { DialogueDrawerProvider } from '../dialogue/DialogueDrawerProvider.tsx';
import { DialogueThreadHeader } from '../dialogue/DialogueThreadHeader.tsx';
import { CheckpointPanel } from '../reader/CheckpointPanel.tsx';
import { PostReadingModelPicker } from '../reader/PostReadingPanel.tsx';
import { resolveModelSelector, type ModelChoice } from './model-defaults.ts';

function model(
  overrides: Partial<ModelCatalogEntry> & { readonly id: string },
): ModelCatalogEntry {
  return {
    providerId: 'prov-1',
    providerKind: 'acp',
    providerDisplayName: 'Antigravity ACP',
    providerSortOrder: 0,
    modelId: overrides.id,
    displayName: overrides.id,
    protocol: null,
    effectiveProtocol: null,
    tier: 'standard',
    contextWindow: 128_000,
    maxOutput: 8_192,
    inputModalities: ['text'],
    reasoningLevels: ['low', 'medium', 'high'],
    capabilitySource: 'synced',
    unitPrice: null,
    enabled: true,
    sortOrder: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function slot(
  tier: TierModelDefaultSlot['tier'],
  catalogModelId: string | null,
  reasoningLevel: ReasoningLevel | null,
  missingBoundModelId: string | null = null,
): TierModelDefaultSlot {
  return {
    tier,
    catalogModelId,
    missingBoundModelId,
    reasoningLevel,
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

const helium = model({
  id: 'helium',
  displayName: 'Gemini Helium',
  tier: 'standard',
});
const depth = model({
  id: 'depth',
  displayName: 'Gemini Depth',
  tier: 'deep',
});
const defaultSlots = [
  slot('standard', helium.id, 'medium'),
  slot('deep', depth.id, 'high'),
];
const defaultModels = [helium, depth];

const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 2,
  printedPage: '2',
  layerType: 'native',
  startOffset: 0,
  endOffset: 4,
  quote: '证据原文',
  contextBefore: '',
  contextAfter: '',
};
const item: CheckpointItemView = {
  questionId: 'q-1',
  questionType: 'cluster_checkpoint',
  clusterId: 'cluster-1',
  clusterClaim: 'claim',
  stale: false,
  status: 'answering',
  unitIds: [],
  startAnchor: anchor,
  endAnchor: anchor,
  stem: '如何理解？',
  coverageObjects: [
    {
      objectId: 'object-1',
      statement: '要点',
      objectType: 'claim',
      status: 'candidate',
      anchors: [],
      lastVerdict: null,
      lastRating: null,
      dueAt: null,
    },
  ],
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: '我的回答',
  pendingVerdict: null,
  confirmedSummary: null,
  rescueExplanation: null,
  threads: [],
  activeThreadId: null,
  confirmedThreadId: null,
};

function selectTag(html: string, label: string) {
  const match = new RegExp(`<select[^>]*aria-label="${label}"[^>]*>`).exec(
    html,
  );
  if (!match) throw new Error(`missing select ${label}: ${html}`);
  return match[0];
}

function selectDisabled(html: string, label: string) {
  return /\sdisabled(?:=""|(?=\s|>))/.test(selectTag(html, label));
}

function checkpointHtml(
  choice: ModelChoice,
  slots: readonly TierModelDefaultSlot[] | null = defaultSlots,
  models: readonly ModelCatalogEntry[] = defaultModels,
) {
  const selector = resolveModelSelector({
    task: 'learn',
    choice,
    slots,
    models,
  });
  return renderToStaticMarkup(
    createElement(CheckpointPanel, {
      controller: {
        bookId: 'book-1',
        items: [item],
        models,
        choice,
        selector,
        chooseModel: () => undefined,
        chooseReasoning: () => undefined,
        run: async () => false,
        edit: () => undefined,
        errors: {},
        busy: null,
        drafts: {},
      },
      item,
      allowPaste: false,
      onJump: () => undefined,
      onClose: () => undefined,
    }),
  );
}

function postPickerHtml(
  choice: ModelChoice,
  slots: readonly TierModelDefaultSlot[] | null = defaultSlots,
  models: readonly ModelCatalogEntry[] = defaultModels,
) {
  const selector = resolveModelSelector({
    task: 'post',
    choice,
    slots,
    models,
  });
  const props: Parameters<typeof PostReadingModelPicker>[0] = {
    post: {
      choice,
      models,
      selector,
      chooseModel: () => undefined,
      chooseReasoning: () => undefined,
      busy: false,
    },
  };
  return renderToStaticMarkup(createElement(PostReadingModelPicker, props));
}

function dialogueHeaderHtml(
  choice: ModelChoice,
  slots: readonly TierModelDefaultSlot[] | null = defaultSlots,
  models: readonly ModelCatalogEntry[] = defaultModels,
) {
  const selector = resolveModelSelector({
    task: 'chat',
    choice,
    slots,
    models,
  });
  const props: Parameters<typeof DialogueThreadHeader>[0] = {
    dialogue: {
      thread: undefined,
      threads: [],
      threadFilter: 'all',
      setThreadFilter: () => undefined,
      hasBookFilter: false,
      kind: 'free_chat',
      models,
      selector,
      choice,
      busy: null,
      messages: [],
      draft: '',
      partial: '',
      pending: undefined,
      selection: undefined,
      choose: () => undefined,
      setReasoning: () => undefined,
      newChat: () => undefined,
      openThread: () => undefined,
    },
    onRequestDelete: () => undefined,
  };
  return renderToStaticMarkup(
    createElement(DialogueDrawerProvider, {
      offline: false,
      children: createElement(DialogueThreadHeader, props),
    }),
  );
}

describe('transparent model and reasoning selectors', () => {
  it('shows the resolved checkpoint default model and Chinese reasoning labels', () => {
    const html = checkpointHtml({});
    expect(html).toContain('默认 · Antigravity ACP · Gemini Helium');
    expect(html).toContain('>Antigravity ACP · Gemini Helium</option>');
    expect(html).toContain('>Antigravity ACP · Gemini Depth</option>');
    expect(html).not.toContain('Gemini Helium · acp');
    expect(html).not.toContain('Gemini Helium · http');
    expect(html).toContain('推理 · 默认（中）');
    expect(html).toContain('推理 · 低');
    expect(html).toContain('推理 · 中');
    expect(html).toContain('推理 · 高');
    expect(html).not.toContain('学习默认模型');
    expect(html).not.toContain('默认推理');
    expect(html).not.toContain('>medium<');
    expect(html).not.toContain('>low<');
    expect(html).not.toContain('>high<');
    expect(selectDisabled(html, '判定模型')).toBe(false);
    expect(selectDisabled(html, '推理强度')).toBe(false);
    expect(html).toContain('flex-wrap');
    expect(html).toContain('min-w-0');
  });

  it('keeps reasoning editable with the default model and clamps unsupported forced reasoning', () => {
    const override = checkpointHtml({ reasoningLevel: 'high' });
    expect(override).toContain('默认 · Antigravity ACP · Gemini Helium');
    expect(override).toContain('推理 · 默认（中）');
    expect(override).toMatch(/<option value="high" selected="">/);
    expect(selectDisabled(override, '推理强度')).toBe(false);

    const plain = model({
      id: 'plain',
      displayName: 'Plain Model',
      reasoningLevels: [],
    });
    const explicitPlain = checkpointHtml({ model: 'plain' }, defaultSlots, [
      ...defaultModels,
      plain,
    ]);
    expect(explicitPlain).toContain('推理 · 默认');
    expect(selectDisabled(explicitPlain, '判定模型')).toBe(false);
    expect(selectDisabled(explicitPlain, '推理强度')).toBe(true);
  });

  it('shows an unavailable placeholder and disables reasoning when the checkpoint default model is missing', () => {
    const html = checkpointHtml(
      {},
      [slot('standard', null, 'medium', 'deleted-model'), defaultSlots[1]!],
      defaultModels,
    );
    expect(html).toContain('默认 · 默认模型不可用');
    expect(html).toContain('推理 · 默认');
    expect(selectDisabled(html, '推理强度')).toBe(true);
  });

  it('shows the unresolved placeholder and keeps reasoning locked until routing defaults load', () => {
    const checkpoint = checkpointHtml({}, null);
    expect(checkpoint).toContain('默认 · 暂无可用默认模型');
    expect(checkpoint).toContain('推理 · 默认');
    expect(selectDisabled(checkpoint, '推理强度')).toBe(true);

    const post = postPickerHtml({}, null);
    expect(post).toContain('默认 · 暂无可用默认模型');
    expect(selectDisabled(post, '推理强度')).toBe(true);

    const dialogue = dialogueHeaderHtml({}, null);
    expect(dialogue).toContain('默认 · 暂无可用默认模型');
    expect(selectDisabled(dialogue, '推理强度')).toBe(true);
  });

  it('shows the deep-tier default model and Chinese reasoning labels on the post-reading picker', () => {
    const html = postPickerHtml({});
    expect(html).toContain('默认 · Antigravity ACP · Gemini Depth');
    expect(html).toContain('>Antigravity ACP · Gemini Depth</option>');
    expect(html).not.toContain('Gemini Depth · acp');
    expect(html).toContain('推理 · 默认（高）');
    expect(html).toContain('推理 · 低');
    expect(html).toContain('推理 · 中');
    expect(html).toContain('推理 · 高');
    expect(html).not.toContain('读后默认模型');
    expect(html).not.toContain('默认推理');
    expect(html).not.toMatch(/>\s*(?:low|medium|high|minimal|xhigh|max)\s*</);
    expect(selectDisabled(html, '读后模型')).toBe(false);
    expect(selectDisabled(html, '推理强度')).toBe(false);
    expect(html).toContain('flex-wrap');
    expect(html).toContain('min-w-0');
  });

  it('disables reasoning for an unsupported explicit post-reading model and surfaces missing defaults', () => {
    const plain = model({
      id: 'plain',
      reasoningLevels: [],
    });
    const explicit = postPickerHtml({ model: 'plain' }, defaultSlots, [
      ...defaultModels,
      plain,
    ]);
    expect(explicit).toContain('推理 · 默认');
    expect(selectDisabled(explicit, '推理强度')).toBe(true);

    const missing = postPickerHtml(
      {},
      [defaultSlots[0]!, slot('deep', null, 'high', 'gone')],
      defaultModels,
    );
    expect(missing).toContain('默认 · 默认模型不可用');
    expect(selectDisabled(missing, '推理强度')).toBe(true);
  });

  it('unifies dialogue header labels, Chinese reasoning options and unlocked state', () => {
    const html = dialogueHeaderHtml({});
    expect(html).toContain('默认 · Antigravity ACP · Gemini Helium');
    expect(html).toContain('>Antigravity ACP · Gemini Helium</option>');
    expect(html).not.toContain('Gemini Helium · acp');
    expect(html).toContain('推理 · 默认（中）');
    expect(html).toContain('推理 · 低');
    expect(html).toContain('推理 · 中');
    expect(html).toContain('推理 · 高');
    expect(html).not.toContain('标准档默认');
    expect(html).not.toContain('思考 · 默认');
    expect(html).not.toContain('思考 · 中');
    expect(html).not.toContain('思考档位');
    expect(html).not.toMatch(/>medium</);
    expect(selectDisabled(html, '对话模型')).toBe(false);
    expect(selectDisabled(html, '推理强度')).toBe(false);
    expect(html).toContain('flex-wrap');
    expect(html).toContain('min-w-0');
  });

  it('disables dialogue reasoning when the resolved model has no reasoning levels or is missing', () => {
    const plain = model({ id: 'plain', reasoningLevels: [] });
    const explicit = dialogueHeaderHtml({ model: 'plain' }, defaultSlots, [
      ...defaultModels,
      plain,
    ]);
    expect(explicit).toContain('推理 · 默认');
    expect(selectDisabled(explicit, '对话模型')).toBe(false);
    expect(selectDisabled(explicit, '推理强度')).toBe(true);

    const missing = dialogueHeaderHtml(
      {},
      [slot('standard', null, 'medium', 'deleted-model'), defaultSlots[1]!],
      defaultModels,
    );
    expect(missing).toContain('默认 · 默认模型不可用');
    expect(selectDisabled(missing, '推理强度')).toBe(true);
  });

  it('formats provider-first labels without raw protocol kinds and aggregates options by provider then model sortOrder across all scenes', () => {
    const interleaved = [
      model({
        id: 'beta-1',
        providerId: 'prov-beta',
        providerKind: 'http',
        providerDisplayName: 'OpenRouter',
        providerSortOrder: 1,
        displayName: 'Claude Sonnet 4',
        sortOrder: 0,
      }),
      model({
        id: 'alpha-2',
        providerId: 'prov-alpha',
        providerKind: 'acp',
        providerDisplayName: 'Gemini CLI',
        providerSortOrder: 0,
        displayName: 'Gemini Flash',
        sortOrder: 3,
      }),
      model({
        id: 'beta-2',
        providerId: 'prov-beta',
        providerKind: 'http',
        providerDisplayName: 'OpenRouter',
        providerSortOrder: 1,
        displayName: 'GPT-4o',
        sortOrder: 2,
      }),
      model({
        id: 'alpha-1',
        providerId: 'prov-alpha',
        providerKind: 'acp',
        providerDisplayName: 'Gemini CLI',
        providerSortOrder: 0,
        displayName: 'Gemini Pro',
        sortOrder: 1,
      }),
    ];
    const slots = [
      slot('standard', 'beta-1', 'medium'),
      slot('deep', 'alpha-1', 'high'),
    ];
    const extractOptionLabels = (html: string, label: string) => {
      const selectMatch = new RegExp(
        `<select[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</select>`,
      ).exec(html);
      if (!selectMatch) throw new Error(`missing select ${label}`);
      return [
        ...selectMatch[1]!.matchAll(/<option[^>]*>([^<]+)<\/option>/g),
      ].map((match) => match[1]!);
    };

    const expectedOptions = [
      'Gemini CLI · Gemini Pro',
      'Gemini CLI · Gemini Flash',
      'OpenRouter · Claude Sonnet 4',
      'OpenRouter · GPT-4o',
    ];

    expect(
      extractOptionLabels(
        dialogueHeaderHtml({}, slots, interleaved),
        '对话模型',
      ),
    ).toEqual(['默认 · OpenRouter · Claude Sonnet 4', ...expectedOptions]);
    expect(
      extractOptionLabels(checkpointHtml({}, slots, interleaved), '判定模型'),
    ).toEqual(['默认 · OpenRouter · Claude Sonnet 4', ...expectedOptions]);
    expect(
      extractOptionLabels(postPickerHtml({}, slots, interleaved), '读后模型'),
    ).toEqual(['默认 · Gemini CLI · Gemini Pro', ...expectedOptions]);
  });
});
