import type { InputModality, ReasoningLevel } from '@qiandu/shared';
import { normalizeModelId } from './model-id-normalize.ts';
import type {
  ModelCapabilityCostHint,
  ModelCapabilityMetadata,
} from './model-capability-types.ts';

const PI_REASONING_ORDER: readonly ReasoningLevel[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const INPUT_MODALITIES: readonly InputModality[] = ['text', 'image'];

const DATA_FILE_PRIORITY: readonly string[] = [
  'anthropic.json',
  'openai.json',
  'google.json',
  'deepseek.json',
  'xai.json',
  'mistral.json',
  'meta.json',
  'minimax.json',
  'moonshotai.json',
  'zai.json',
  'groq.json',
  'together.json',
  'fireworks.json',
  'cerebras.json',
  'nvidia.json',
  'openai-codex.json',
  'kimi-coding.json',
  'qwen-token-plan.json',
  'huggingface.json',
  'azure.json',
  'amazon-bedrock.json',
  'google-vertex.json',
  'opencode-go.json',
  'opencode.json',
  'openrouter.json',
  'vercel-ai-gateway.json',
  'cloudflare-ai-gateway.json',
  'cloudflare-workers-ai.json',
  'baseten.json',
  'ant-ling.json',
  'radius.json',
  'typesafe.json',
  'minimax-cn.json',
  'moonshotai-cn.json',
  'zai-coding-cn.json',
  'qwen-token-plan-cn.json',
  'qwen-token-plan-individual.json',
  'qwen-token-plan-individual-cn.json',
  'xiaomi.json',
  'xiaomi-token-plan-cn.json',
  'xiaomi-token-plan-sgp.json',
  'xiaomi-token-plan-ams.json',
  'github-copilot.json',
];

const FILE_RANK = new Map(
  DATA_FILE_PRIORITY.map((name, index) => [name, index]),
);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function inferModelFamily(normalizedId: string): string {
  if (normalizedId.startsWith('claude')) return 'claude';
  if (normalizedId.startsWith('gemini')) return 'gemini';
  if (normalizedId.startsWith('gpt') || /^o\d+(?:-|$)/.test(normalizedId)) {
    return 'gpt';
  }
  if (normalizedId.startsWith('deepseek')) return 'deepseek';
  if (normalizedId.startsWith('minimax')) return 'minimax';
  if (normalizedId.startsWith('glm') || normalizedId.startsWith('zai')) {
    return 'glm';
  }
  if (normalizedId.startsWith('qwen')) return 'qwen';
  if (normalizedId.startsWith('kimi')) return 'kimi';
  if (normalizedId.startsWith('grok')) return 'grok';
  if (
    normalizedId.startsWith('llama') ||
    normalizedId.startsWith('meta-llama')
  ) {
    return 'llama';
  }
  if (
    normalizedId.startsWith('mistral') ||
    normalizedId.startsWith('codestral') ||
    normalizedId.startsWith('pixtral')
  ) {
    return 'mistral';
  }
  if (normalizedId.startsWith('amazon-nova')) return 'nova';
  if (normalizedId.startsWith('fable')) return 'fable';
  const first = normalizedId.split('-')[0];
  return first && first.length > 0 ? first : 'unknown';
}

function parseInputModalities(value: unknown): readonly InputModality[] {
  const list = Array.isArray(value) ? value : [];
  const selected = INPUT_MODALITIES.filter((modality) =>
    list.includes(modality),
  );
  return selected.length > 0 ? selected : ['text'];
}

function derivePiReasoningLevels(
  raw: Record<string, unknown>,
): readonly ReasoningLevel[] {
  if (raw.reasoning !== true) {
    return [];
  }
  const thinkingMap = asRecord(raw.thinkingLevelMap);
  if (!thinkingMap) {
    return PI_REASONING_ORDER.filter(
      (level) => level !== 'xhigh' && level !== 'max',
    );
  }
  return PI_REASONING_ORDER.filter((level) => {
    const hasMapping = Object.prototype.hasOwnProperty.call(thinkingMap, level);
    const mapped = thinkingMap[level];
    if (mapped === null || mapped === false) {
      return false;
    }
    if (level === 'xhigh' || level === 'max') {
      return hasMapping && mapped !== undefined;
    }
    return true;
  });
}

function parseCostHint(
  raw: Record<string, unknown>,
): ModelCapabilityCostHint | undefined {
  const cost = asRecord(raw.cost);
  if (!cost) {
    return undefined;
  }
  const inputPerMillion = positiveNumber(cost.input);
  const outputPerMillion = positiveNumber(cost.output);
  if (inputPerMillion === undefined && outputPerMillion === undefined) {
    return undefined;
  }
  return {
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function buildPiCapabilityMetadata(
  raw: Record<string, unknown>,
  normalizedId: string,
): ModelCapabilityMetadata | null {
  if (raw.type !== undefined && raw.type !== 'chat') {
    return null;
  }
  const contextWindow = positiveInteger(raw.contextWindow);
  const maxOutput = positiveInteger(raw.maxTokens);
  if (contextWindow === null || maxOutput === null) {
    return null;
  }
  const costHint = parseCostHint(raw);
  return {
    contextWindow,
    maxOutput,
    inputModalities: parseInputModalities(raw.input),
    reasoningLevels: derivePiReasoningLevels(raw),
    family: inferModelFamily(normalizedId),
    ...(costHint ? { costHint } : {}),
  };
}

interface PiProviderDataEntry {
  readonly normalizedId: string;
  readonly metadata: ModelCapabilityMetadata;
}

function parsePiProviderDataObject(parsed: unknown): {
  readonly entries: readonly PiProviderDataEntry[];
} {
  const root = asRecord(parsed);
  if (!root) {
    throw new Error('Pi provider data must be a JSON object.');
  }
  const entries: PiProviderDataEntry[] = [];
  for (const [apiKey, section] of Object.entries(root)) {
    const models = asRecord(section);
    if (!models) {
      throw new Error(
        `Pi provider data section "${apiKey}" must be an object of models.`,
      );
    }
    for (const [key, raw] of Object.entries(models)) {
      const model = asRecord(raw);
      if (!model) {
        continue;
      }
      if (model.type !== undefined && model.type !== 'chat') {
        continue;
      }
      const rawId =
        typeof model.id === 'string' && model.id.trim().length > 0
          ? model.id.trim()
          : key.replace(/^(?:chat|image|classifier):/, '');
      const normalizedId = normalizeModelId(rawId);
      if (!normalizedId) {
        continue;
      }
      const metadata = buildPiCapabilityMetadata(model, normalizedId);
      if (!metadata) {
        continue;
      }
      entries.push({ normalizedId, metadata });
    }
  }
  return { entries };
}

export interface PiProviderDataFile {
  readonly filename: string;
  readonly parsed: unknown;
}

function fileRank(filename: string): number {
  const known = FILE_RANK.get(filename);
  return known ?? DATA_FILE_PRIORITY.length + 1;
}

function richnessScore(metadata: ModelCapabilityMetadata): number {
  return (
    metadata.reasoningLevels.length * 100 +
    metadata.inputModalities.length * 10 +
    (metadata.costHint ? 1 : 0)
  );
}

/**
 * Builds one normalized model capability index from Pi provider data files.
 * Preferred canonical provider files win over aggregator copies, and richer
 * metadata wins ties within the same file.
 */
export function buildPiCatalogFromProviderFiles(
  files: readonly PiProviderDataFile[],
): {
  readonly models: Map<string, ModelCapabilityMetadata>;
} {
  const sorted = [...files].sort((left, right) => {
    const rankDiff = fileRank(left.filename) - fileRank(right.filename);
    return rankDiff !== 0
      ? rankDiff
      : left.filename.localeCompare(right.filename);
  });
  const ranked = new Map<
    string,
    { rank: number; metadata: ModelCapabilityMetadata }
  >();

  for (const file of sorted) {
    const parsed = parsePiProviderDataObject(file.parsed);
    const rank = fileRank(file.filename);
    for (const entry of parsed.entries) {
      const existing = ranked.get(entry.normalizedId);
      if (!existing) {
        ranked.set(entry.normalizedId, { rank, metadata: entry.metadata });
        continue;
      }
      if (rank < existing.rank) {
        ranked.set(entry.normalizedId, { rank, metadata: entry.metadata });
        continue;
      }
      if (
        rank === existing.rank &&
        richnessScore(entry.metadata) > richnessScore(existing.metadata)
      ) {
        ranked.set(entry.normalizedId, { rank, metadata: entry.metadata });
      }
    }
  }

  return {
    models: new Map(
      [...ranked.entries()].map(([id, value]) => [id, value.metadata]),
    ),
  };
}
