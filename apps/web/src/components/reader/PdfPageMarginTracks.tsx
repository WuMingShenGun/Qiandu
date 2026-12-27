import type { ComponentProps } from 'react';
import { OuterClusterTrack } from './OuterClusterTrack.tsx';
import type { PdfPageCanvasProps } from './PdfPageCanvas.tsx';
import type { buildMarginTrackTicks } from './reader-note-relocation.ts';

type PdfPageMarginTracksProps = ComponentProps<typeof OuterClusterTrack> &
  Pick<PdfPageCanvasProps, 'printedPage' | 'onSelectNote'> & {
    activeNoteId: string | null;
    marginTicks: ReturnType<typeof buildMarginTrackTicks>;
  };

export function PdfPageMarginTracks({
  printedPage,
  activeNoteId,
  onSelectNote,
  marginTicks,
  ...outerTrack
}: PdfPageMarginTracksProps) {
  return (
    <aside
      aria-label={`第 ${printedPage} 页页边双轨道`}
      className="ml-2 hidden shrink-0 items-stretch gap-2 sm:flex"
    >
      <div
        data-margin-track="inner"
        aria-label="页边笔记轨道"
        className="pointer-events-auto relative w-6 overflow-clip border-r border-dashed border-[var(--qiandu-border)]/50"
      >
        {marginTicks.map((tick) => {
          const firstNoteId = tick.noteIds[0]!;
          const isActive =
            activeNoteId !== null && tick.noteIds.includes(activeNoteId);
          return (
            <button
              key={tick.noteIds.join(',')}
              type="button"
              data-margin-tick={firstNoteId}
              data-margin-tick-count={tick.count}
              title={
                tick.count > 1
                  ? `此处有 ${tick.count} 条批注，点击查看`
                  : '点击查看此条批注'
              }
              aria-label={
                tick.count > 1
                  ? `第 ${printedPage} 页此处有 ${tick.count} 条批注`
                  : `第 ${printedPage} 页批注标记`
              }
              onClick={() => onSelectNote?.(firstNoteId)}
              style={{ top: `${tick.verticalFraction * 100}%` }}
              className="group absolute left-0 flex -translate-y-1/2 items-center gap-0.5 py-1 focus-visible:outline-2"
            >
              <span
                className={`block h-5 w-[3px] rounded-full transition ${
                  isActive
                    ? 'bg-[var(--qiandu-accent)] scale-y-110'
                    : 'bg-[var(--qiandu-accent)]/65 group-hover:bg-[var(--qiandu-accent)]'
                }`}
              />
              {tick.count > 1 && (
                <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--qiandu-tint)] px-1 font-sans text-[10px] font-semibold text-[var(--qiandu-accent)] tabular-nums">
                  {tick.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <OuterClusterTrack {...outerTrack} />
    </aside>
  );
}
