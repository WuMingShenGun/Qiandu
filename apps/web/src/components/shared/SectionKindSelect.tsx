import type { SectionKind } from '@qiandu/shared';
import { SECTION_KIND_OPTIONS } from '../../lib/section-kind.ts';

interface SectionKindSelectProps {
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly value: SectionKind;
  readonly disabled?: boolean;
  readonly onChange: (chapterId: string, sectionKind: SectionKind) => void;
}

export function SectionKindSelect({
  chapterId,
  chapterTitle,
  value,
  disabled = false,
  onChange,
}: SectionKindSelectProps) {
  return (
    <select
      aria-label={`章节归类：${chapterTitle}`}
      className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1.5 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
      value={value}
      disabled={disabled}
      onChange={(event) =>
        onChange(chapterId, event.currentTarget.value as SectionKind)
      }
    >
      {SECTION_KIND_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
