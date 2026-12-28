import { TermHint } from '../shared/TermHint.tsx';
import { PreReadingMapCard } from './PreReadingMapCard.tsx';
import type { useCompanionLearning } from './useCognitiveSession.ts';

type Learning = ReturnType<typeof useCompanionLearning>;
const link =
  'shrink-0 text-xs text-[var(--qiandu-accent)] hover:underline disabled:opacity-50';

export function ReaderLearningCue({
  learning,
  showPreReading,
  open,
}: {
  learning: Learning;
  showPreReading: boolean;
  open: () => void;
}) {
  const { state, resume, busy, error, sync } = learning;
  const questionCount =
    state?.map?.questions.length ?? state?.questions.length ?? 0;
  const ready =
    showPreReading &&
    state?.preReadingStatus === 'not_started' &&
    (state.map !== null || state.questions.length > 0);
  if (!ready && !resume && !error && !sync.failed) return null;
  return (
    <div className="fixed left-1/2 top-16 z-20 flex max-w-[94vw] -translate-x-1/2 flex-wrap items-center justify-center gap-3 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 text-xs shadow-sm">
      {sync.failed && <span role="status">进度尚未同步</span>}
      {error ? (
        <>
          <span role="status">{error}</span>
          <button type="button" className={link} onClick={learning.retry}>
            重新载入
          </button>
        </>
      ) : (
        <>
          {resume && (
            <>
              <span>{resume}</span>
              <button className={link} type="button" onClick={learning.dismiss}>
                知道了
              </button>
            </>
          )}
          {ready && (
            <>
              <span>本章读前就绪（{questionCount} 条设问）</span>
              <button
                type="button"
                disabled={busy}
                className={link}
                onClick={() => {
                  open();
                  void learning.start();
                }}
              >
                开始
              </button>
              <button
                type="button"
                disabled={busy}
                className={link}
                onClick={() => void learning.submit({ action: 'skip' })}
              >
                跳过
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function PreReadingPanel({ learning }: { learning: Learning }) {
  const { state, session, chapter, busy, error } = learning;
  const goal = learning.draft?.goal ?? state?.chapterGoal ?? '';
  if (!state || !chapter) return null;
  const { preReadingStatus } = state;
  const chapterGoal = goal.trim() || null;
  return (
    <section
      aria-label="本章读前"
      className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 leading-relaxed"
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex shrink-0 items-center gap-1 font-serif text-base font-semibold">
            <span>读前</span>
            <TermHint term="pre-reading" />
          </div>
          {session && (
            <button
              type="button"
              className={link}
              disabled={busy}
              onClick={() => void learning.close()}
            >
              结束会话
            </button>
          )}
        </div>
        <h3 className="min-w-0 break-words font-serif text-base font-semibold">
          {chapter.title}
        </h3>
      </div>
      <div className="space-y-2">
        <p className="text-xs text-[var(--qiandu-muted)]">
          全书目标 · {state.bookGoal || '尚未设置'}
        </p>
        <input
          aria-label="本章目标"
          value={goal}
          disabled={busy}
          onChange={(event) => learning.editDraft({ goal: event.target.value })}
          placeholder={state.bookGoal || '为本章设定目标'}
          className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2 text-sm"
        />
        <div className="flex justify-between gap-2">
          <button
            type="button"
            disabled={busy}
            className={link}
            onClick={() => {
              learning.editDraft({ goal: '' });
              void learning.saveGoal(null);
            }}
          >
            沿用全书目标
          </button>
          <button
            type="button"
            disabled={busy || chapterGoal === state.chapterGoal}
            className={link}
            onClick={() => void learning.saveGoal(chapterGoal)}
          >
            保存本章目标
          </button>
        </div>
      </div>
      {preReadingStatus === 'skipped' && (
        <p className="text-xs text-[var(--qiandu-muted)]">
          已跳过读前，仍可随时记录直觉。
        </p>
      )}
      <PreReadingMapCard
        map={state.map}
        stanceAnswer={state.stanceAnswer}
        reclaimExempt={state.reclaimExempt}
        busy={busy}
        onStance={(key, reason) =>
          void learning.submit({
            action: 'stance',
            stance: { key, reason },
            chapterGoal,
          })
        }
      />
      {error && (
        <p role="status">
          {error}{' '}
          <button type="button" className={link} onClick={learning.retry}>
            重新载入
          </button>
        </p>
      )}
    </section>
  );
}
