import type { ReviewSession } from '@qiandu/shared';

interface Props {
  session: ReviewSession | null;
  hasCurrentQuestion: boolean;
  groupCount: number;
  busy: boolean;
  isOffline: boolean;
  onStart: () => void;
  onNext: () => void;
  onExit: () => void;
  onClose: () => void;
}

export function ReviewSessionControls({
  session,
  hasCurrentQuestion,
  groupCount,
  busy,
  isOffline,
  onStart,
  onNext,
  onExit,
  onClose,
}: Props) {
  return (
    <>
      {!session && !isOffline && (
        <button
          disabled={busy || !groupCount}
          onClick={onStart}
          className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
        >
          开始复习
        </button>
      )}
      {session &&
        !hasCurrentQuestion &&
        !session.closedAt &&
        groupCount > 0 && (
          <>
            <button disabled={busy} onClick={onNext}>
              下一题
            </button>
            <button disabled={busy} onClick={onExit}>
              结束复习
            </button>
          </>
        )}
      {session && !hasCurrentQuestion && groupCount === 0 && (
        <section className="space-y-3">
          <p role="status">本次复习已完成</p>
          {!session.closedAt && (
            <button disabled={busy} onClick={onClose}>
              结束复习
            </button>
          )}
        </section>
      )}
      {session?.closedAt && !isOffline && (
        <button disabled={busy || !groupCount} onClick={onStart}>
          继续复习
        </button>
      )}
    </>
  );
}
