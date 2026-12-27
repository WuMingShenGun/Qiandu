interface BannerProps {
  readonly pendingChapterId: string | null;
  readonly pendingTitle: string;
  readonly companionTitle: string;
  readonly reason?: string;
  readonly acceptPending: () => void;
  readonly dismissPending: () => void;
}
export function ChapterSyncBanner({
  pendingChapterId,
  pendingTitle,
  companionTitle,
  reason,
  acceptPending,
  dismissPending,
}: BannerProps) {
  if (pendingChapterId === null) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="space-y-2 rounded-xl bg-[var(--qiandu-tint)] p-3 text-sm text-[var(--qiandu-ink)]"
    >
      <p>
        已翻到《{pendingTitle}》，伴读仍停在《{companionTitle}》
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          className="rounded-full bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-surface)]"
          onClick={acceptPending}
        >
          切到本章
        </button>
        <button
          type="button"
          className="py-2 text-[var(--qiandu-accent)] underline"
          onClick={dismissPending}
        >
          继续留在《{companionTitle}》
        </button>
        {reason && <span className="text-[var(--qiandu-muted)]">{reason}</span>}
      </div>
    </div>
  );
}
