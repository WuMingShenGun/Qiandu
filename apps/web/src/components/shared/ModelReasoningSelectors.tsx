import type { Ref } from 'react';
import type { ModelCatalogEntry, ReasoningLevel } from '@qiandu/shared';
import {
  formatModelOptionLabel,
  sortModelsByProvider,
  type ModelChoice,
  type ModelSelectorResolution,
} from './model-defaults.ts';
import { reasoningLabels } from './reasoning-labels.ts';

const control =
  'min-w-0 max-w-full grow shrink basis-36 truncate rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1.5 text-xs disabled:opacity-60';

interface ModelReasoningSelectorsProps {
  readonly choice: ModelChoice;
  readonly models: readonly ModelCatalogEntry[];
  readonly selector: ModelSelectorResolution;
  readonly busy: boolean;
  readonly modelAriaLabel: string;
  readonly reasoningAriaLabel: string;
  readonly modelSelectRef?: Ref<HTMLSelectElement>;
  readonly onChooseModel: (value: string) => void;
  readonly onChooseReasoning: (level: ReasoningLevel | undefined) => void;
}

export function ModelReasoningSelectors({
  choice,
  models,
  selector,
  busy,
  modelAriaLabel,
  reasoningAriaLabel,
  modelSelectRef,
  onChooseModel,
  onChooseReasoning,
}: ModelReasoningSelectorsProps) {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap gap-2">
      <select
        ref={modelSelectRef}
        aria-label={modelAriaLabel}
        className={control}
        disabled={busy}
        value={choice.model ?? ''}
        onChange={(event) => onChooseModel(event.target.value)}
      >
        <option value="">{selector.defaultModelLabel}</option>
        {choice.model && selector.unavailable && (
          <option disabled value={choice.model}>
            所选模型已不可用
          </option>
        )}
        {sortModelsByProvider(models).map((entry) => (
          <option key={entry.id} value={entry.id}>
            {formatModelOptionLabel(entry)}
          </option>
        ))}
      </select>
      <select
        aria-label={reasoningAriaLabel}
        className={control}
        disabled={busy || selector.reasoningLevels.length === 0}
        value={selector.reasoningLevel ?? ''}
        onChange={(event) =>
          onChooseReasoning(
            selector.reasoningLevels.find(
              (level) => level === event.target.value,
            ),
          )
        }
      >
        <option value="">{selector.defaultReasoningLabel}</option>
        {selector.reasoningLevels.map((level) => (
          <option key={level} value={level}>
            推理 · {reasoningLabels[level]}
          </option>
        ))}
      </select>
    </div>
  );
}
