import { Send, Square } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import type { Dialogue } from './useDialogue.ts';

const primary =
  'inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)] disabled:opacity-40';
const panel =
  'shrink-0 space-y-3 border-t border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs';
function focusDrawer(control: HTMLElement) {
  control
    .closest<HTMLElement>('[data-dialogue-host]')
    ?.focus({ preventScroll: true });
}
function restoreFocusOnStopRemoval(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement === button) focusDrawer(button);
  };
}
export function DialogueComposer({
  dialogue,
  children,
  allowInput,
}: {
  dialogue: Dialogue;
  children: ReactNode;
  allowInput: boolean;
}) {
  const { busy, error, blocked, draft, focusDraftSeq, send, setDraft } =
    dialogue;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastFocusedSeqRef = useRef(0);
  const disabled = !!busy || !!blocked;
  useEffect(() => {
    if (!allowInput || disabled || focusDraftSeq <= lastFocusedSeqRef.current) {
      return;
    }
    lastFocusedSeqRef.current = focusDraftSeq;
    textareaRef.current?.focus();
  }, [allowInput, disabled, focusDraftSeq]);
  if (
    needsModelSetup(dialogue.free?.reason) ||
    (dialogue.free?.available && dialogue.models.length === 0)
  ) {
    return (
      <div className={panel}>
        {dialogue.kind === 'reflective_dialogue' && children}
        <AiUnavailableInlineCard />
      </div>
    );
  }
  return (
    <div className={panel}>
      {children}
      {error && (
        <p role="alert" className="text-[var(--qiandu-danger-text)]">
          {error}{' '}
          {dialogue.kind === 'free_chat' && dialogue.pending && (
            <span>
              · 重试范围：{dialogue.scope === 'library' ? '全书库' : '本书'}
              {dialogue.authorized && dialogue.retryPage
                ? ` · 第 ${dialogue.retryPage} 页`
                : ''}{' '}
            </span>
          )}
          <button
            type="button"
            className="underline"
            disabled={!!busy || (!!dialogue.pending && !!blocked)}
            onClick={(event) => {
              focusDrawer(event.currentTarget);
              dialogue.retry();
            }}
          >
            重试
          </button>
        </p>
      )}
      {blocked && !busy && (
        <p role="status" className="text-[var(--qiandu-warn-text)]">
          {blocked}{' '}
          <button
            type="button"
            className="underline"
            onClick={dialogue.refreshCapabilities}
          >
            重新检查权限
          </button>
        </p>
      )}
      {allowInput && (
        <textarea
          ref={textareaRef}
          aria-label="对话输入"
          rows={3}
          placeholder="写下想法或问题…"
          disabled={disabled}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (draft.trim()) focusDrawer(event.currentTarget);
              send();
            }
          }}
          className="block max-h-44 min-h-16 w-full rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-sm outline-[var(--qiandu-accent)]"
        />
      )}
      {busy === 'sending' ? (
        <button
          ref={restoreFocusOnStopRemoval}
          type="button"
          className={primary}
          onClick={(event) => {
            focusDrawer(event.currentTarget);
            dialogue.cancel();
          }}
        >
          <Square size={12} />
          停止生成
        </button>
      ) : (
        allowInput && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[var(--qiandu-muted)]">
              Enter 发送 · Shift+Enter 换行
            </span>
            <button
              type="button"
              className={primary}
              disabled={disabled || !draft.trim()}
              onClick={(event) => {
                focusDrawer(event.currentTarget);
                send();
              }}
            >
              <Send size={13} />
              发送
            </button>
          </div>
        )
      )}
    </div>
  );
}
