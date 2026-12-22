import type { InputModality, ReasoningLevel } from '@qiandu/shared';

export interface ModelCapabilityCostHint {
  readonly inputPerMillion?: number;
  readonly outputPerMillion?: number;
}

export interface ModelCapabilityMetadata {
  readonly contextWindow: number;
  readonly maxOutput: number;
  readonly inputModalities: readonly InputModality[];
  readonly reasoningLevels: readonly ReasoningLevel[];
  readonly family?: string;
  readonly costHint?: ModelCapabilityCostHint;
}

export interface ModelCapabilityCatalogSnapshot {
  readonly source: 'cached' | 'bundled';
  readonly version: string;
  readonly updatedAt: string;
  readonly lastCheckedAt: string | null;
  readonly models: ReadonlyMap<string, ModelCapabilityMetadata>;
}
