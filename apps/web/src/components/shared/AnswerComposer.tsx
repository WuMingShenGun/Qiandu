import { useEffect, useRef, useState, type ReactNode } from 'react';

export function isSubmitShortcut(
  event: Pick<
    KeyboardEvent,
    'key' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'keyCode'
  >,
  composing: boolean,
) {
  return (
    !composing &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    event.key === 'Enter' &&
    (event.ctrlKey || event.metaKey)
  );
}

export async function submitOnce(
  lock: { current: boolean },
  submit: () => Promise<void>,
) {
  if (lock.current) return;
  lock.current = true;
  try {
    await submit();
  } finally {
    lock.current = false;
  }
}

export function blockPaste(
  event: { preventDefault(): void },
  allowPaste = false,
) {
  if (!allowPaste) event.preventDefault();
  return !allowPaste;
}

interface AnswerComposerProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => Promise<void>;
  allowPaste?: boolean;
  disabled?: boolean;
  footer?: ReactNode;
}

export function AnswerComposer({
  label,
  value,
  onChange,
  onSubmit,
  allowPaste = false,
  disabled = false,
  footer,
}: AnswerComposerProps) {
  const composing = useRef(false);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [pending, setPending] = useState(false);
  const [pasteBlocked, setPasteBlocked] = useState(false);
  const busy = pending || disabled;
  function submit() {
    if (busy || composing.current) return;
    void submitOnce(inFlightRef, async () => {
      setPending(true);
      try {
        await onSubmit();
      } finally {
        if (mountedRef.current) setPending(false);
      }
    }).catch(() => undefined);
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <textarea
        aria-label={label}
        placeholder="写下你的想法…"
        rows={3}
        disabled={busy}
        value={value}
        className="w-full resize-y rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-sm leading-relaxed focus:outline-[var(--qiandu-accent)]"
        onChange={(event) => {
          setPasteBlocked(false);
          onChange(event.target.value);
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onPaste={(event) => setPasteBlocked(blockPaste(event, allowPaste))}
        onKeyDown={(event) => {
          if (isSubmitShortcut(event.nativeEvent, composing.current)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {pasteBlocked && !allowPaste && (
        <p
          role="status"
          className="text-xs leading-relaxed text-[var(--qiandu-muted)]"
        >
          答题框默认禁止粘贴（可在「设置 → 访问与隐私」放开）
        </p>
      )}
      {footer ?? (
        <button type="submit" disabled={busy}>
          提交
        </button>
      )}
    </form>
  );
}
