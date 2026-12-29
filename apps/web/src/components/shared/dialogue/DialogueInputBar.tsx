import { Send, Square } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { AiUnavailableInlineCard } from '../../AiUnavailableInlineCard.tsx';

const primary =
  'inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)] disabled:opacity-40';
const panel =
  'shrink-0 space-y-3 border-t border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs';

export function isDialogueSendKey(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'isComposing'>,
): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing;
}

function focusHost(control: HTMLElement) {
  control
    .closest<HTMLElement>('[data-dialogue-host]')
    ?.focus({ preventScroll: true });
}

function restoreFocusOnStopRemoval(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    if (document.activeElement === button) focusHost(button);
  };
}

interface DialogueInputBarProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSend: () => void;
  readonly onCancel?: () => void;
  readonly busy?: boolean;
  readonly sending?: boolean;
  readonly allowInput?: boolean;
  readonly disabled?: boolean;
  readonly error?: string;
  readonly retryDetail?: ReactNode;
  readonly onRetry?: () => void;
  readonly retryDisabled?: boolean;
  readonly blocked?: string;
  readonly onRefreshBlocked?: () => void;
  readonly unavailable?: boolean;
  readonly unavailableCard?: ReactNode;
  readonly extraControls?: ReactNode;
  readonly unavailableControls?: ReactNode;
  readonly focusDraftSeq?: number;
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  readonly className?: string;
}

export function DialogueInputBar({
  value,
  onChange,
  onSend,
  onCancel,
  busy = false,
  sending,
  allowInput = true,
  disabled = false,
  error = '',
  retryDetail,
  onRetry,
  retryDisabled = false,
  blocked = '',
  onRefreshBlocked,
  unavailable = false,
  unavailableCard,
  extraControls,
  unavailableControls,
  focusDraftSeq = 0,
  ariaLabel = '对话输入',
  placeholder = '写下想法或问题…',
  className = panel,
}: DialogueInputBarProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastFocusedSeqRef = useRef(0);
  const inputDisabled = busy || disabled || !!blocked;
  const isSending = sending ?? busy;
  useEffect(() => {
    if (
      !allowInput ||
      inputDisabled ||
      focusDraftSeq <= lastFocusedSeqRef.current
    )
      return;
    lastFocusedSeqRef.current = focusDraftSeq;
    textareaRef.current?.focus();
  }, [allowInput, inputDisabled, focusDraftSeq]);
  if (unavailable) {
    return (
      <div className={className}>
        {unavailableControls}
        {unavailableCard ?? <AiUnavailableInlineCard />}
      </div>
    );
  }
  return (
    <div className={className}>
      {extraControls}
      {error && (
        <p role="alert" className="text-[var(--qiandu-danger-text)]">
          {error} {retryDetail}
          {onRetry && (
            <button
              type="button"
              className="underline"
              disabled={retryDisabled}
              onClick={(event) => {
                focusHost(event.currentTarget);
                onRetry();
              }}
            >
              重试
            </button>
          )}
        </p>
      )}
      {blocked && !busy && (
        <p role="status" className="text-[var(--qiandu-warn-text)]">
          {blocked}
          {onRefreshBlocked && (
            <>
              {' '}
              <button
                type="button"
                className="underline"
                onClick={onRefreshBlocked}
              >
                重新检查权限
              </button>
            </>
          )}
        </p>
      )}
      {allowInput && (
        <textarea
          ref={textareaRef}
          aria-label={ariaLabel}
          rows={3}
          placeholder={placeholder}
          disabled={inputDisabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              !isDialogueSendKey({
                key: event.key,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing,
              })
            )
              return;
            event.preventDefault();
            if (value.trim()) focusHost(event.currentTarget);
            onSend();
          }}
          className="block max-h-44 min-h-16 w-full rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-sm outline-[var(--qiandu-accent)]"
        />
      )}
      {isSending ? (
        <button
          ref={restoreFocusOnStopRemoval}
          type="button"
          className={primary}
          onClick={(event) => {
            focusHost(event.currentTarget);
            onCancel?.();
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
              disabled={inputDisabled || !value.trim()}
              onClick={(event) => {
                focusHost(event.currentTarget);
                onSend();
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
