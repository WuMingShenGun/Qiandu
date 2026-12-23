import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';

type ThoughtBlockAction = 'streaming' | 'finished' | 'toggle';

export function thoughtBlockOpen(
  open: boolean,
  action: ThoughtBlockAction,
): boolean {
  if (action === 'streaming') return true;
  if (action === 'finished') return false;
  return !open;
}

/**
 * Shared collapsible reasoning display used by dialogue messages and
 * reading checkpoints. While streaming it starts expanded and keeps the
 * live content scrolled to the bottom; once generation finishes (or for
 * persisted history) it collapses to a single summary row. Readers can
 * toggle it at any time.
 */
export function ThoughtBlock({
  thought,
  streaming = false,
  subtle = false,
}: {
  thought?: string | null;
  streaming?: boolean;
  subtle?: boolean;
}) {
  const [open, setOpen] = useState(streaming);
  const [previousStreaming, setPreviousStreaming] = useState(streaming);
  const regionId = useId();
  const body = useRef<HTMLDivElement>(null);
  if (previousStreaming !== streaming) {
    setPreviousStreaming(streaming);
    setOpen((value) =>
      thoughtBlockOpen(value, streaming ? 'streaming' : 'finished'),
    );
  }
  useEffect(() => {
    if (!streaming || !open) return;
    const element = body.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [thought, streaming, open]);
  if (!thought || !thought.trim()) return null;
  return (
    <div className="space-y-1" data-thought-block="">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => thoughtBlockOpen(value, 'toggle'))}
        className={
          subtle
            ? 'flex w-full items-center gap-1 rounded-md border border-[var(--qiandu-border)]/70 bg-transparent px-2 py-1 text-left text-2xs text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-surface)]/60'
            : 'flex w-full items-center gap-1.5 rounded-lg bg-[var(--qiandu-wash)] px-2.5 py-1.5 text-left text-xs text-[var(--qiandu-muted)]'
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={`${subtle ? 'h-3 w-3' : 'h-3.5 w-3.5'} shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        <span>思考过程</span>
      </button>
      {open && (
        <div
          ref={body}
          id={regionId}
          className="scroll-smooth max-h-56 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-xs leading-relaxed text-[var(--qiandu-muted)]"
        >
          {thought}
        </div>
      )}
    </div>
  );
}
