import { REFLECTIVE_SUB_GENRES, type ReflectiveSubGenre } from '@qiandu/shared';
const SUB_GENRE_LABELS: Readonly<Record<ReflectiveSubGenre, string>> = {
  biography: '传记',
  memoir: '回忆录',
  philosophy: '哲学经典',
  literature: '文学散文',
  undecided: '不确定',
};
export function SubGenreSelect({
  value,
  onChange,
  disabled = false,
}: {
  value: ReflectiveSubGenre;
  onChange: (genre: ReflectiveSubGenre) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex flex-wrap items-center gap-2">
      体悟子体裁
      <select
        aria-label="体悟子体裁"
        className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const genre = REFLECTIVE_SUB_GENRES.find(
            (item) => item === event.currentTarget.value,
          );
          if (genre) onChange(genre);
        }}
      >
        {REFLECTIVE_SUB_GENRES.map((genre) => (
          <option key={genre} value={genre}>
            {SUB_GENRE_LABELS[genre]}
          </option>
        ))}
      </select>
    </label>
  );
}
