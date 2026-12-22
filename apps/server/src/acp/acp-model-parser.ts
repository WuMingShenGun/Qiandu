import {
  REASONING_LEVELS,
  type AcpDiscoveredModel,
  type GatewayMessage,
  type ReasoningLevel,
} from '@qiandu/shared';
import type { PartialObservedUsage } from '../models/token-estimator.ts';

export interface ParsedAcpSessionModels {
  readonly models: readonly AcpDiscoveredModel[];
  readonly configOptionsSupported: boolean;
  readonly modelOptionId: string | null;
  readonly thoughtLevelOptionId: string | null;
  readonly rawThoughtValues: Readonly<Partial<Record<ReasoningLevel, string>>>;
}

interface RawSelectOption {
  readonly value: string;
  readonly name: string;
}

const levelPattern = REASONING_LEVELS.join('|');
const PREFIX_VARIANT_REGEX = new RegExp(
  `^(?:thinking[-_])?(${levelPattern})/(.+)$`,
  'i',
);
const SUFFIX_VARIANT_REGEX = new RegExp(`^(.+?)[-:](${levelPattern})$`, 'i');
const VARIANT_NAME_SUFFIX = new RegExp(
  String.raw`\s*\((?:${levelPattern})\)\s*$`,
  'i',
);

function normalizeReasoningLevel(raw: string): ReasoningLevel | null {
  const lower = raw.trim().toLowerCase();
  if (lower === 'med') return 'medium';
  return REASONING_LEVELS.find((level) => level === lower) ?? null;
}

function sortReasoningLevels(
  levels: Iterable<ReasoningLevel>,
): ReasoningLevel[] {
  const supported = new Set(levels);
  return REASONING_LEVELS.filter((level) => supported.has(level));
}

function flattenSelectOptions(rawOptions: unknown): RawSelectOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const results: RawSelectOption[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      results.push(...flattenSelectOptions(rec.options));
      continue;
    }
    if (typeof rec.value === 'string' && rec.value.trim().length > 0) {
      results.push({
        value: rec.value.trim(),
        name:
          typeof rec.name === 'string' && rec.name.trim().length > 0
            ? rec.name.trim()
            : rec.value.trim(),
      });
    }
  }
  return results;
}

function stripVariantNameSuffix(name: string): string {
  return name.replace(VARIANT_NAME_SUFFIX, '').trim();
}

function extractVariant(
  rawId: string,
): { readonly baseId: string; readonly level: ReasoningLevel } | null {
  const prefixMatch = rawId.match(PREFIX_VARIANT_REGEX);
  if (prefixMatch) {
    const level = normalizeReasoningLevel(prefixMatch[1]!);
    if (level) {
      return { baseId: prefixMatch[2]!.trim(), level };
    }
  }
  const suffixMatch = rawId.match(SUFFIX_VARIANT_REGEX);
  if (suffixMatch) {
    const level = normalizeReasoningLevel(suffixMatch[2]!);
    if (level) {
      return { baseId: suffixMatch[1]!.trim(), level };
    }
  }
  return null;
}

function foldFlatModelVariants(
  entries: readonly { readonly id: string; readonly name: string }[],
): AcpDiscoveredModel[] {
  const grouped = new Map<
    string,
    {
      displayName: string;
      levels: Set<ReasoningLevel>;
      variantMapping: Partial<Record<ReasoningLevel, string>>;
    }
  >();

  for (const entry of entries) {
    const variant = extractVariant(entry.id);
    if (variant) {
      let group = grouped.get(variant.baseId);
      if (!group) {
        group = {
          displayName: stripVariantNameSuffix(entry.name) || variant.baseId,
          levels: new Set<ReasoningLevel>(),
          variantMapping: {},
        };
        grouped.set(variant.baseId, group);
      }
      group.levels.add(variant.level);
      group.variantMapping[variant.level] = entry.id;
    } else {
      let group = grouped.get(entry.id);
      if (!group) {
        group = {
          displayName: entry.name || entry.id,
          levels: new Set<ReasoningLevel>(),
          variantMapping: {},
        };
        grouped.set(entry.id, group);
      } else {
        group.displayName = entry.name || group.displayName;
      }
    }
  }

  return Array.from(grouped.entries()).map(([modelId, group]) => ({
    modelId,
    displayName: group.displayName,
    reasoningLevels: sortReasoningLevels(group.levels),
    configOptionSupported: false,
    ...(Object.keys(group.variantMapping).length > 0
      ? { variantMapping: group.variantMapping }
      : {}),
  }));
}

export function parseAcpSessionModels(
  sessionNewResult: unknown,
): ParsedAcpSessionModels {
  const obj =
    sessionNewResult &&
    typeof sessionNewResult === 'object' &&
    !Array.isArray(sessionNewResult)
      ? (sessionNewResult as Record<string, unknown>)
      : {};

  const rawConfigOptions = Array.isArray(obj.configOptions)
    ? (obj.configOptions as Array<Record<string, unknown>>)
    : [];

  let modelOption: Record<string, unknown> | null = null;
  let thoughtOption: Record<string, unknown> | null = null;

  for (const opt of rawConfigOptions) {
    if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
      continue;
    }
    const id = typeof opt.id === 'string' ? opt.id : '';
    const category = typeof opt.category === 'string' ? opt.category : '';
    if (!modelOption && (id === 'model' || category === 'model')) {
      modelOption = opt;
    }
    if (
      !thoughtOption &&
      (id === 'thought_level' ||
        category === 'thought_level' ||
        id === 'reasoning_effort' ||
        category === 'reasoning_effort')
    ) {
      thoughtOption = opt;
    }
  }

  const modelOptionId =
    modelOption && typeof modelOption.id === 'string' ? modelOption.id : null;
  const thoughtLevelOptionId =
    thoughtOption && typeof thoughtOption.id === 'string'
      ? thoughtOption.id
      : null;

  const rawThoughtValues: Partial<Record<ReasoningLevel, string>> = {};
  const decoupledLevels: ReasoningLevel[] = [];
  if (thoughtOption) {
    for (const opt of flattenSelectOptions(thoughtOption.options)) {
      const normalized = normalizeReasoningLevel(opt.value);
      if (normalized && !rawThoughtValues[normalized]) {
        rawThoughtValues[normalized] = opt.value;
        decoupledLevels.push(normalized);
      }
    }
  }

  const sortedThoughtLevels = sortReasoningLevels(decoupledLevels);
  const configOptionsSupported = modelOptionId !== null;

  if (modelOption) {
    const modelEntries = flattenSelectOptions(modelOption.options).map((o) => ({
      id: o.value,
      name: o.name,
    }));
    if (thoughtLevelOptionId !== null) {
      return {
        models: modelEntries.map((entry) => ({
          modelId: entry.id,
          displayName: entry.name,
          reasoningLevels:
            sortedThoughtLevels.length > 0
              ? sortedThoughtLevels
              : [...REASONING_LEVELS],
          configOptionSupported: true,
        })),
        configOptionsSupported: true,
        modelOptionId,
        thoughtLevelOptionId,
        rawThoughtValues,
      };
    }

    return {
      models: foldFlatModelVariants(modelEntries).map((item) => ({
        ...item,
        configOptionSupported: true,
      })),
      configOptionsSupported: true,
      modelOptionId,
      thoughtLevelOptionId: null,
      rawThoughtValues,
    };
  }

  const modelsField =
    obj.models && typeof obj.models === 'object' && !Array.isArray(obj.models)
      ? (obj.models as Record<string, unknown>)
      : null;
  const rawAvailable = Array.isArray(modelsField?.availableModels)
    ? (modelsField.availableModels as Array<Record<string, unknown>>)
    : Array.isArray(obj.availableModels)
      ? (obj.availableModels as Array<Record<string, unknown>>)
      : [];

  const availableEntries: Array<{
    readonly id: string;
    readonly name: string;
  }> = [];
  for (const item of rawAvailable) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const id =
      typeof item.modelId === 'string'
        ? item.modelId.trim()
        : typeof item.id === 'string'
          ? item.id.trim()
          : '';
    if (!id) {
      continue;
    }
    const name =
      typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim()
        : id;
    availableEntries.push({ id, name });
  }

  return {
    models: foldFlatModelVariants(availableEntries),
    configOptionsSupported,
    modelOptionId,
    thoughtLevelOptionId,
    rawThoughtValues,
  };
}

export function messagesToAcpPromptBlocks(
  messages: readonly GatewayMessage[],
): Array<Record<string, unknown>> {
  if (
    messages.length === 1 &&
    messages[0]!.role === 'user' &&
    typeof messages[0]!.content === 'string'
  ) {
    return [{ type: 'text', text: messages[0]!.content }];
  }

  const blocks: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    const prefix =
      msg.role === 'system'
        ? '[System]\n'
        : msg.role === 'assistant'
          ? '[Assistant]\n'
          : messages.length > 1
            ? '[User]\n'
            : '';

    if (typeof msg.content === 'string') {
      blocks.push({ type: 'text', text: `${prefix}${msg.content}` });
      continue;
    }

    if (prefix) {
      blocks.push({ type: 'text', text: prefix.trimEnd() });
    }
    for (const part of msg.content) {
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && part.dataBase64) {
        blocks.push({
          type: 'image',
          mimeType: part.mimeType,
          data: part.dataBase64,
        });
      } else if (part.type === 'image' && part.url) {
        blocks.push({ type: 'text', text: `[Image URL: ${part.url}]` });
      }
    }
  }
  return blocks;
}

export function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      return rec.text;
    }
  }
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join('');
  }
  return '';
}

function readOptionalNonNegative(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

export function mergeObservedAcpUsage(
  target: PartialObservedUsage,
  rawUsage: unknown,
): void {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return;
  }
  const rec = rawUsage as Record<string, unknown>;
  const inputTokens = readOptionalNonNegative(rec, [
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  ]);
  const outputTokens = readOptionalNonNegative(rec, [
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const cacheHitTokens = readOptionalNonNegative(rec, [
    'cachedReadTokens',
    'cacheHitTokens',
    'cache_read_tokens',
    'cache_read_input_tokens',
  ]);
  const cacheWriteTokens = readOptionalNonNegative(rec, [
    'cachedWriteTokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cache_creation_input_tokens',
  ]);

  if (inputTokens !== undefined) {
    target.inputTokens = inputTokens;
  }
  if (outputTokens !== undefined) {
    target.outputTokens = outputTokens;
  }
  if (cacheHitTokens !== undefined) {
    target.cacheHitTokens = cacheHitTokens;
  }
  if (cacheWriteTokens !== undefined) {
    target.cacheWriteTokens = cacheWriteTokens;
  }
}
