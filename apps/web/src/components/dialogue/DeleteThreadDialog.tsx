import type { ChatThreadRecord } from '@qiandu/shared';
import { ConfirmDeleteThreadDialog } from '../shared/dialogue/ConfirmDeleteThreadDialog.tsx';

interface DeleteThreadDialogProps {
  readonly thread: ChatThreadRecord | null;
  readonly busy?: boolean;
  readonly error?: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function DeleteThreadDialog({
  thread,
  busy = false,
  error = '',
  onCancel,
  onConfirm,
}: DeleteThreadDialogProps) {
  return (
    <ConfirmDeleteThreadDialog
      open={thread !== null}
      title="确认删除这条对话？"
      description="删除会话及其聊天记录，不会影响已保存的体悟卡。"
      detail={
        thread && (
          <p className="mt-3 line-clamp-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-xs text-[var(--qiandu-ink)]">
            {thread.title}
          </p>
        )
      }
      busy={busy}
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
