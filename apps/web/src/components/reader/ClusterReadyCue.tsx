import { useEffect } from 'react';
import type { ChapterCheckpoints } from './useChapterCheckpoints.ts';
import { checkpointPhase, consequences } from './checkpoint-ui-state.ts';

export function ClusterReadyCue({
  controller,
  open,
  sidebarOpen,
}: {
  controller: Pick<ChapterCheckpoints, 'ready' | 'busy' | 'errors' | 'run'>;
  open: (questionId: string) => void;
  sidebarOpen: boolean;
}) {
  const { ready, busy, errors, run } = controller;
  useEffect(() => {
    if (!ready) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.altKey &&
        (event.code === 'KeyC' || event.key.toLowerCase() === 'c') &&
        !event.isComposing &&
        !event.repeat
      ) {
        event.preventDefault();
        open(ready.questionId);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [ready, open]);
  if (!ready || sidebarOpen) return null;
  const pending = checkpointPhase(ready) === 'pending';
  return (
    <div className="fixed bottom-6 right-5 z-20 flex max-w-[90vw] flex-wrap items-center gap-2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 text-xs shadow-sm">
      <span role="status">{pending ? '检查点待确认' : '本簇检查点就绪'}</span>
      <button
        type="button"
        className="text-[var(--qiandu-accent)] hover:underline"
        aria-keyshortcuts="Alt+C"
        onClick={() => open(ready.questionId)}
      >
        {pending ? '继续确认' : '开始回顾'} (Alt+C)
      </button>
      {!pending && (
        <button
          type="button"
          className="text-[var(--qiandu-muted)] hover:underline"
          disabled={!!busy}
          title={consequences.later}
          onClick={() => void run(ready, 'later')}
        >
          稍后
        </button>
      )}
      {errors?.[ready.questionId] && (
        <p role="status">{errors[ready.questionId]?.message}</p>
      )}
    </div>
  );
}
