import { RotateCcw, X } from 'lucide-react';

export interface ReaderToastState {
  readonly id: number;
  readonly message: string;
  readonly tone: 'neutral' | 'warn';
  readonly undo?: {
    readonly noteId: string;
    readonly undoToken: string;
  };
}

interface ReaderToastBarProps {
  readonly toast: ReaderToastState | null;
  readonly busyUndo?: boolean;
  readonly onUndoDelete: () => void;
  readonly onDismiss: () => void;
}

export function ReaderToastBar({
  toast,
  busyUndo = false,
  onUndoDelete,
  onDismiss,
}: ReaderToastBarProps) {
  if (!toast) {
    return null;
  }

  const toneClass =
    toast.tone === 'warn'
      ? 'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
      : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-ink)]';

  return (
    <div
      role="status"
      aria-live="polite"
      data-reader-toast="true"
      className={`fixed bottom-16 left-1/2 z-50 flex max-w-[min(460px,92vw)] -translate-x-1/2 items-center gap-3 rounded-xl border px-4 py-2.5 font-sans text-xs shadow-[var(--qiandu-shadow)] ${toneClass}`}
    >
      <span className="leading-relaxed">{toast.message}</span>

      {toast.undo && (
        <button
          type="button"
          disabled={busyUndo}
          data-undo-delete="true"
          onClick={onUndoDelete}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--qiandu-accent)] px-2.5 py-1 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          <span>撤销</span>
        </button>
      )}

      <button
        type="button"
        onClick={onDismiss}
        aria-label="关闭提示"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
