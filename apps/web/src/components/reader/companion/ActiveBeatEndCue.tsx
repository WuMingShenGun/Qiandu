import { useEffect, useState, type RefObject } from 'react';
import { X } from 'lucide-react';
import type { ActiveReadingBeat } from './active-beat.ts';

export function ActiveBeatEndCue({
  beat,
  currentPage,
  container,
  hidden,
}: {
  beat: ActiveReadingBeat;
  currentPage: number;
  container: RefObject<HTMLDivElement | null>;
  hidden: boolean;
}) {
  const [status, setStatus] = useState<'waiting' | 'visible' | 'dismissed'>(
    'waiting',
  );
  const endPage = beat.span.endPhysicalPage;
  useEffect(() => {
    const reader = container.current;
    if (!reader || status !== 'waiting') return;
    let lastTop = reader.scrollTop;
    function checkEnd() {
      if (!reader) return;
      const down = reader.scrollTop > lastTop;
      lastTop = reader.scrollTop;
      if (!down) return;
      const end = reader.querySelector(
        '[data-active-beat-highlight="end"], [data-active-beat-reflow][data-beat-end]',
      );
      const viewport = reader.getBoundingClientRect();
      if (end) {
        const bottom = end.getBoundingClientRect().bottom;
        if (bottom <= viewport.bottom + 1 && bottom >= viewport.top - 64)
          setStatus('visible');
      } else if (currentPage === endPage + 1) {
        setStatus('visible');
      }
    }
    reader.addEventListener('scroll', checkEnd, { passive: true });
    return () => reader.removeEventListener('scroll', checkEnd);
  }, [container, currentPage, endPage, status]);
  if (hidden || status !== 'visible') return null;
  return (
    <div
      data-active-beat-end-cue="true"
      className="absolute bottom-16 md:bottom-4 right-4 z-30 flex items-center gap-2 rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/95 pl-4 pr-1 py-1 font-sans text-xs shadow-md"
    >
      <span role="status" className="text-[var(--qiandu-muted)]">
        本段已读完
      </span>
      <button
        type="button"
        disabled={!beat.onMarkActiveBeatReadDone}
        onClick={beat.onMarkActiveBeatReadDone}
        className="rounded-full bg-[var(--qiandu-tint)] px-3 py-2 font-semibold text-[var(--qiandu-accent)] disabled:opacity-50"
      >
        我读完了
      </button>
      <button
        type="button"
        aria-label="关闭本段提示"
        className="rounded-full p-2 text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)]"
        onClick={() => setStatus('dismissed')}
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}
