const toneStyles = {
  gray: 'border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] text-[var(--qiandu-muted)]',
  red: 'border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]',
  yellow:
    'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]',
  green:
    'border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]',
} as const;
const dotStyles = {
  gray: 'bg-[var(--qiandu-muted)]',
  red: 'bg-[var(--qiandu-danger-text)]',
  yellow: 'bg-[var(--qiandu-warn-text)]',
  green: 'bg-[var(--qiandu-sage)]',
} as const;
const colorLabels = {
  gray: '未评估',
  red: '需复习',
  yellow: '接近阈值',
  green: '掌握良好',
} as const;
type MasteryColor = keyof typeof toneStyles;

export function MasteryBadge({
  score,
  color = 'gray',
  label,
}: {
  score: number | null | undefined;
  color?: MasteryColor;
  label?: string;
}) {
  const unassessed =
    label === undefined && (score === null || score === undefined);
  const tone: MasteryColor = unassessed ? 'gray' : color;
  const text = label ?? (unassessed ? '未评估' : `${score} 分`);
  return (
    <span
      data-mastery-color={tone}
      title={`掌握度：${text} · ${colorLabels[tone]}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${toneStyles[tone]}`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-2 w-2 shrink-0 rounded-full ${dotStyles[tone]}`}
      />
      <span>{text}</span>
    </span>
  );
}
