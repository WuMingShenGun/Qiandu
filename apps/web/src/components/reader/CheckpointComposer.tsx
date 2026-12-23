import { useEffect, useRef, type ReactNode } from 'react';
import { AnswerComposer } from '../shared/AnswerComposer.tsx';

export function CheckpointComposer({
  mode,
  label,
  value,
  allowPaste,
  busy,
  submitDisabled,
  onChange,
  onSubmit,
  onRegrade,
  focusSignal,
  hintFooter,
}: {
  mode: 'answer' | 'verdict';
  label: string;
  value: string;
  allowPaste: boolean;
  busy: boolean;
  submitDisabled: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void | Promise<void>;
  onRegrade?: () => void;
  focusSignal?: number;
  hintFooter?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (focusSignal === undefined || busy || focused.current === focusSignal)
      return;
    const area = root.current?.querySelector('textarea');
    if (!(area instanceof HTMLTextAreaElement)) return;
    focused.current = focusSignal;
    area.focus();
    const end = area.value.length;
    try {
      area.setSelectionRange(end, end);
    } catch {
      // Selection may be unsupported.
    }
  }, [focusSignal, busy]);
  return (
    <div ref={root} data-checkpoint-composer={mode}>
      <AnswerComposer
        label={label}
        allowPaste={allowPaste}
        disabled={busy}
        value={value}
        onChange={onChange}
        onSubmit={async () => {
          await onSubmit();
        }}
        footer={
          mode === 'verdict' ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                data-checkpoint-reply-hint=""
                className="text-xs text-[var(--qiandu-muted)]"
              >
                直接回复不改动上方判定
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={submitDisabled}
                  className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2 text-sm disabled:opacity-50"
                  onClick={() => onRegrade?.()}
                >
                  补充并重判
                </button>
                <button
                  type="submit"
                  disabled={submitDisabled}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-sm text-[var(--qiandu-contrast)] disabled:opacity-50"
                >
                  发送回复
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {hintFooter}
              <button
                type="submit"
                disabled={submitDisabled}
                className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-sm text-[var(--qiandu-contrast)] disabled:opacity-50"
              >
                提交回答
              </button>
            </div>
          )
        }
      />
    </div>
  );
}
