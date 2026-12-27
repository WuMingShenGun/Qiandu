import type { PrepStrategy } from '@qiandu/shared';

interface PrepStrategySwitchProps {
  readonly value: PrepStrategy;
  readonly disabled: boolean;
  readonly onChange: (strategy: PrepStrategy) => void;
}

export function PrepStrategySwitch({
  value,
  disabled,
  onChange,
}: PrepStrategySwitchProps) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-[var(--qiandu-muted)]">
      <span>备课策略</span>
      <select
        aria-label="备课策略"
        className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = event.currentTarget.value;
          if (next === 'progressive' || next === 'full_book') onChange(next);
        }}
      >
        <option value="progressive">渐进备课</option>
        <option value="full_book">全书备课</option>
      </select>
    </label>
  );
}

interface ReclassifyChaptersButtonProps {
  readonly disabled: boolean;
  readonly disabledReason?: string | null;
  readonly pending: boolean;
  readonly onClick: () => void;
}

export function ReclassifyChaptersButton({
  disabled,
  disabledReason,
  pending,
  onClick,
}: ReclassifyChaptersButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled || pending}
      title={disabledReason ?? undefined}
      onClick={onClick}
      className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 text-[11px] text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
    >
      {pending ? '归类中…' : '重新归类章节'}
    </button>
  );
}
