export function BackJumpPill({
  physicalPage,
  onReturn,
}: {
  readonly physicalPage: number;
  readonly onReturn: () => void;
}) {
  const page = '第 ' + physicalPage + ' 页';
  return (
    <button
      type="button"
      aria-label={'返回原阅读处，' + page}
      onClick={onReturn}
      className="pointer-events-auto absolute right-4 bottom-36 z-10 inline-flex items-center gap-2 rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 text-sm text-[var(--qiandu-ink)] shadow-md hover:bg-[var(--qiandu-tint)]"
    >
      ↩ 返回原阅读处
      <span className="text-xs text-[var(--qiandu-muted)]">{page}</span>
    </button>
  );
}
