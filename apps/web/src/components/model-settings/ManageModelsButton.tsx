import { ChevronDown, SlidersHorizontal } from 'lucide-react';

interface ManageModelsButtonProps {
  readonly providerName: string;
  readonly modelCount: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}

export function ManageModelsButton({
  providerName,
  modelCount,
  expanded,
  disabled,
  onToggle,
}: ManageModelsButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-expanded={expanded}
      aria-label={`管理模型 ${providerName}`}
      onClick={onToggle}
      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-accent)]/40 bg-[var(--qiandu-tint)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-accent)] transition hover:border-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
    >
      <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{expanded ? '收起模型' : `管理模型（${modelCount}）`}</span>
      <ChevronDown
        className={`h-3.5 w-3.5 shrink-0 transition-transform ${
          expanded ? 'rotate-180' : ''
        }`}
        aria-hidden="true"
      />
    </button>
  );
}
