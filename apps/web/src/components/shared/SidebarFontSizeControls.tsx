import { useSidebarFontSize } from '../../lib/sidebar-font-size.ts';

const button =
  'inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md px-1 text-xs leading-none text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';

export function SidebarFontSizeControls() {
  const { size, label, canDecrease, canIncrease, decrease, increase } =
    useSidebarFontSize();

  return (
    <div
      role="group"
      aria-label="阅读字号"
      data-sidebar-font-size-controls="true"
      data-sidebar-font-size-tier={size}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-0.5"
    >
      <button
        type="button"
        data-sidebar-font-size-action="decrease"
        aria-label={`减小字号（当前：${label}）`}
        title={`减小字号 · 当前：${label}`}
        disabled={!canDecrease}
        onClick={decrease}
        className={button}
      >
        A-
      </button>
      <span
        aria-live="polite"
        data-sidebar-font-size-label="true"
        title={`当前字号：${label}`}
        className="min-w-6 shrink-0 px-0.5 text-center text-2xs leading-none text-[var(--qiandu-muted)]"
      >
        {label}
      </span>
      <button
        type="button"
        data-sidebar-font-size-action="increase"
        aria-label={`增大字号（当前：${label}）`}
        title={`增大字号 · 当前：${label}`}
        disabled={!canIncrease}
        onClick={increase}
        className={button}
      >
        A+
      </button>
    </div>
  );
}
