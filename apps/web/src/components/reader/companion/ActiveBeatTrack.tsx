import type { CSSProperties } from 'react';
import type { CompanionActiveBeatSpan } from '@qiandu/shared';
import { activeBeatLabel } from './active-beat.ts';

export function ActiveBeatTrack({
  span,
  starts,
  ends,
  style,
  onJump,
  disabled,
}: {
  span: CompanionActiveBeatSpan;
  starts: boolean;
  ends: boolean;
  style: CSSProperties;
  onJump: () => void;
  disabled?: boolean;
}) {
  const label = activeBeatLabel(span);
  return (
    <button
      type="button"
      data-active-beat-track="true"
      title={label + '，跳转起点'}
      aria-label={label + '，跳转起点'}
      disabled={disabled}
      onClick={onJump}
      style={style}
      className="absolute right-0 hidden w-14 text-[var(--qiandu-accent)] hover:text-[var(--qiandu-ink)] md:block"
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-0 w-[3px] rounded-full bg-current"
      />
      <span
        aria-label={starts ? '本段起点' : '接上页'}
        className={
          starts
            ? 'absolute top-0 left-0 h-[3px] w-3 bg-current'
            : 'absolute left-0 top-0 size-2 -translate-x-[30%] -translate-y-1/2 rotate-45 border-l-2 border-t-2 border-current'
        }
      />
      <span
        aria-label={ends ? '本段终点' : '续下页'}
        className={
          ends
            ? 'absolute bottom-0 left-0 h-[3px] w-3 bg-current'
            : 'absolute left-0 bottom-0 size-2 -translate-x-[30%] translate-y-1/2 rotate-45 border-b-2 border-r-2 border-current'
        }
      />
      <span className="absolute top-0 right-0 w-12 -translate-y-1/2 rounded-lg bg-[var(--qiandu-tint)] py-1 font-sans text-[10px] font-semibold leading-snug shadow-sm">
        {span.clusterIndex !== null && (
          <span className="block">论点 {span.clusterIndex}</span>
        )}
        第 {span.beatIndex}/{span.beatTotal} 段
      </span>
    </button>
  );
}
