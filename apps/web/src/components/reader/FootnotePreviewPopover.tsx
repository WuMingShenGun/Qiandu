import { useEffect, useRef, useState } from 'react';
export function FootnotePreviewPopover({
  logicalKey,
  label,
  text,
}: {
  logicalKey: string;
  label: string;
  text: string | null;
}) {
  const [open, setOpen] = useState(false),
    root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open]);
  return (
    <span ref={root} className="relative inline-block align-super">
      <button
        type="button"
        aria-label={'脚注 ' + label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="text-xs text-[var(--qiandu-accent)]"
      >
        {label}
      </button>
      {open && (
        <span
          role="dialog"
          aria-label={'脚注 ' + label}
          data-footnote-key={logicalKey}
          className="absolute bottom-full left-1/2 z-40 mb-2 w-64 -translate-x-1/2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-sm shadow-xl"
        >
          {text || '脚注内容暂不可用'}
        </span>
      )}
    </span>
  );
}
