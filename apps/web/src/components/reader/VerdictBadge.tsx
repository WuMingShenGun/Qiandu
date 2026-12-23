import { Check, Minus, X } from 'lucide-react';
import type { PointVerdict } from '@qiandu/shared';

type VerdictTone = PointVerdict | 'neutral';

const toneClasses: Record<VerdictTone, string> = {
  hit: 'border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]',
  partial:
    'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]',
  missed:
    'border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]',
  neutral:
    'border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] text-[var(--qiandu-muted)]',
};

const defaultLabels: Record<PointVerdict, string> = {
  hit: '命中',
  partial: '部分',
  missed: '未命中',
};

function VerdictIcon({ tone }: { tone: VerdictTone }) {
  if (tone === 'hit') {
    return (
      <Check
        className="h-3 w-3 shrink-0"
        strokeWidth={2.5}
        aria-hidden="true"
      />
    );
  }
  if (tone === 'partial') {
    return (
      <Minus
        className="h-3 w-3 shrink-0"
        strokeWidth={2.5}
        aria-hidden="true"
      />
    );
  }
  if (tone === 'missed') {
    return (
      <X className="h-3 w-3 shrink-0" strokeWidth={2.5} aria-hidden="true" />
    );
  }
  return null;
}

export function VerdictBadge({
  verdict,
  label,
}: {
  verdict: PointVerdict | null;
  label?: string;
}) {
  const tone: VerdictTone = verdict ?? 'neutral';
  const text = label ?? (verdict ? defaultLabels[verdict] : '跳过/未评');
  return (
    <span
      data-verdict-tone={tone}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold leading-4 ${toneClasses[tone]}`}
    >
      <VerdictIcon tone={tone} />
      <span>{text}</span>
    </span>
  );
}
