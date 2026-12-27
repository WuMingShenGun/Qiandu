import { useState } from 'react';
import { AnswerComposer } from '../shared/AnswerComposer.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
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
  const ready =
    showPreReading &&
    state?.preReadingStatus === 'not_started' &&
    state.questions.length > 0;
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
              <span>本章读前就绪（{state.questions.length} 道预问）</span>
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
  const { state, session, chapter, busy, allowPaste, error } = learning;
  const goal = learning.draft?.goal ?? state?.chapterGoal ?? '';
  const guesses = learning.draft?.guesses ?? {};
  const [missingId, setMissingId] = useState<string | null>(null);
  if (!state || !chapter) return null;
  const { questions, preReadingStatus } = state;
  const chapterGoal = goal.trim() || null;
  const hasSubmitted = questions.some(
    (question) => question.existingAnswer !== undefined,
  );
  const skip = () => learning.submit({ action: 'skip', chapterGoal });
  async function submitQuestion(questionId: string) {
    const answerText = guesses[questionId] ?? '';
    if (!answerText.trim()) {
      setMissingId(questionId);
      return;
    }
    setMissingId(null);
    await learning.submit({
      action: 'submit',
      answers: [{ questionId, answerText }],
      chapterGoal,
    });
  }
  return (
    <section
      aria-label="本章读前"
      className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 leading-relaxed"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="truncate font-serif text-base font-semibold">
          读前 · {chapter.title}
        </h3>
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
      {questions.length > 0 && (
        <p className="text-xs text-[var(--qiandu-sage)]">
          猜错不计分，读后将对照原文回收
        </p>
      )}
      {preReadingStatus === 'skipped' && <p>已跳过读前，仍可补答。</p>}
      {questions.map((question, index) => {
        const submitted = question.existingAnswer !== undefined;
        return (
          <div
            key={question.questionId}
            className="space-y-2 border-t border-[var(--qiandu-border)] pt-3"
          >
            <SafeMarkdown>{question.stem}</SafeMarkdown>
            {submitted ? (
              <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
                我的猜测 · {question.existingAnswer}
              </p>
            ) : (
              <>
                <AnswerComposer
                  label={`预问 ${index + 1}`}
                  value={guesses[question.questionId] ?? ''}
                  onChange={(value) => {
                    if (missingId === question.questionId) setMissingId(null);
                    learning.editDraft({
                      guesses: { [question.questionId]: value },
                    });
                  }}
                  onSubmit={() => submitQuestion(question.questionId)}
                  disabled={busy}
                  allowPaste={allowPaste}
                  footer={
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
                        disabled={busy}
                      >
                        提交猜测
                      </button>
                    </div>
                  }
                />
                {missingId === question.questionId && (
                  <p role="status">请先写下这道预问的想法。</p>
                )}
              </>
            )}
          </div>
        );
      })}
      {questions.length > 0 &&
        !hasSubmitted &&
        preReadingStatus === 'not_started' && (
          <div className="flex justify-start border-t border-[var(--qiandu-border)] pt-3">
            <button
              type="button"
              className={link}
              disabled={busy}
              onClick={() => void skip()}
            >
              跳过
            </button>
          </div>
        )}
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
