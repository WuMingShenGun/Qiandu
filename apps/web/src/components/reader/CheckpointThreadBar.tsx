import type { CheckpointItemView } from '@qiandu/shared';

export function CheckpointThreadBar({
  item,
  activeThreadId,
  busy,
  allowSelect = false,
  onSelect,
  onCreate,
  onDelete,
}: {
  item: CheckpointItemView;
  activeThreadId: string | null;
  busy: boolean;
  allowSelect?: boolean;
  onSelect: (threadId: string) => void;
  onCreate: () => void;
  onDelete: (threadId: string) => void;
}) {
  const threads = item.threads ?? [];
  return (
    <div
      data-checkpoint-threads=""
      className="flex flex-wrap items-center gap-1.5 text-xs"
    >
      {threads.map((thread) => (
        <div
          key={thread.id}
          data-checkpoint-thread={thread.id}
          className={`inline-flex items-center overflow-hidden rounded-lg border ${
            thread.id === activeThreadId
              ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-wash)]'
              : 'border-[var(--qiandu-border)]'
          }`}
        >
          <button
            type="button"
            aria-pressed={thread.id === activeThreadId}
            disabled={busy && !allowSelect}
            className="px-2.5 py-1 text-[var(--qiandu-ink)] disabled:opacity-50 aria-pressed:text-[var(--qiandu-accent)]"
            onClick={() => onSelect(thread.id)}
          >
            {thread.title}
          </button>
          {thread.isConfirmed && (
            <span
              data-thread-confirmed=""
              className="px-1.5 py-1 text-[10px] text-[var(--qiandu-sage)]"
            >
              已确认
            </span>
          )}
          {!thread.isConfirmed && (
            <button
              type="button"
              aria-label={`删除 ${thread.title}`}
              disabled={busy}
              className="border-l border-[var(--qiandu-border)] px-2 py-1 text-[var(--qiandu-muted)] hover:text-[var(--qiandu-warn-text)] disabled:opacity-50"
              onClick={() => onDelete(thread.id)}
            >
              删除
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        disabled={busy}
        className="rounded-lg border border-dashed border-[var(--qiandu-border)] px-2.5 py-1 text-[var(--qiandu-accent)] disabled:opacity-50"
        onClick={onCreate}
      >
        + 新开对话
      </button>
    </div>
  );
}
