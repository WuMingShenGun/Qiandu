import { consequences } from './checkpoint-ui-state.ts';

const link = 'text-[var(--qiandu-accent)] hover:underline disabled:opacity-50';

/** 稍后 / 跳过 controls shown under a checkpoint answer composer. */
export function CheckpointConsequenceControls({
  busy,
  onChoose,
}: {
  busy: boolean;
  onChoose: (action: 'later' | 'skip') => void;
}) {
  return (
    <div className="space-y-2 border-t border-[var(--qiandu-border)] pt-3 text-[var(--qiandu-muted)]">
      {(['later', 'skip'] as const).map((action) => (
        <div key={action} className="flex items-baseline gap-2">
          <button
            type="button"
            disabled={busy}
            className={`${link} shrink-0`}
            onClick={() => onChoose(action)}
          >
            {action === 'later' ? '稍后' : '跳过'}
          </button>
          <span>{consequences[action]}</span>
        </div>
      ))}
    </div>
  );
}
