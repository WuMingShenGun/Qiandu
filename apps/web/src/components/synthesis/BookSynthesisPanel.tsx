import {
  AlertCircle,
  CheckCircle2,
  Compass,
  Loader2,
  Lock,
} from 'lucide-react';
import type {
  BookSynthesisRecord,
  ReadingMode,
  SynthesisScopeSummary,
} from '@qiandu/shared';
import {
  SynthesisStepContent,
  type SynthesisStep,
} from './SynthesisStepContent.tsx';
import { useBookSynthesis } from './useBookSynthesis.ts';

interface BookSynthesisPanelProps {
  readonly bookId: string;
  readonly readingMode: ReadingMode;
  readonly isOffline?: boolean;
  readonly onCompleted?: () => void;
}

const STEP_LABELS: readonly {
  readonly id: SynthesisStep;
  readonly label: string;
}[] = [
  { id: 'bridge', label: '1. 逻辑断桥串讲' },
  { id: 'tension', label: '2. 跨章张力大题' },
  { id: 'complete', label: '3. 存入收获清单' },
];

export function BookSynthesisPanel({
  bookId,
  readingMode,
  isOffline = false,
  onCompleted,
}: BookSynthesisPanelProps) {
  const state = useBookSynthesis({
    bookId,
    readingMode,
    isOffline,
    onCompleted,
  });

  // Completely hidden in reflective mode.
  if (readingMode !== 'cognitive') return null;

  return (
    <BookSynthesisView
      scopes={state.scopes}
      activeSynthesis={state.activeSynthesis}
      step={state.step}
      loading={state.loading}
      busy={state.busy}
      error={state.error}
      isOffline={state.isOffline}
      bridgeAttempt={state.bridgeAttempt}
      tensionAnswers={state.tensionAnswers}
      revealBlindBoxes={state.revealBlindBoxes}
      streamingFeedback={state.streamingFeedback}
      streamingThought={state.streamingThought}
      statusMessage={state.statusMessage}
      noteTitle={state.noteTitle}
      noteBody={state.noteBody}
      onOpenScope={state.openScope}
      onCloseActive={state.closeActive}
      onGoStep={state.goStep}
      onChangeBridgeAttempt={state.changeBridgeAttempt}
      onChangeTensionAnswer={state.changeTensionAnswer}
      onToggleReveal={state.toggleReveal}
      onSubmitGrade={state.submitGrade}
      onChangeNoteTitle={state.changeNoteTitle}
      onChangeNoteBody={state.changeNoteBody}
      onComplete={state.complete}
    />
  );
}

interface BookSynthesisViewProps {
  readonly scopes: readonly SynthesisScopeSummary[];
  readonly activeSynthesis: BookSynthesisRecord | null;
  readonly step: SynthesisStep;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly isOffline: boolean;
  readonly bridgeAttempt: string;
  readonly tensionAnswers: Record<string, string>;
  readonly revealBlindBoxes: boolean;
  readonly streamingFeedback: string;
  readonly streamingThought: string;
  readonly statusMessage: string | null;
  readonly noteTitle: string;
  readonly noteBody: string;
  readonly onOpenScope: (scope: SynthesisScopeSummary) => void;
  readonly onCloseActive: () => void;
  readonly onGoStep: (step: SynthesisStep) => void;
  readonly onChangeBridgeAttempt: (value: string) => void;
  readonly onChangeTensionAnswer: (questionKey: string, value: string) => void;
  readonly onToggleReveal: () => void;
  readonly onSubmitGrade: () => void;
  readonly onChangeNoteTitle: (value: string) => void;
  readonly onChangeNoteBody: (value: string) => void;
  readonly onComplete: () => void;
}

export function BookSynthesisView(props: BookSynthesisViewProps) {
  const { scopes, activeSynthesis, step, loading, busy, error, isOffline } =
    props;

  return (
    <section
      data-book-synthesis-panel=""
      className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 font-sans text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Compass
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-sm font-semibold text-[var(--qiandu-ink)]">
            收官统合台
          </h2>
        </div>
        {activeSynthesis && (
          <button
            type="button"
            disabled={busy}
            onClick={props.onCloseActive}
            className="text-xs text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]"
          >
            返回范围列表
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-2.5 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{error}</span>
        </div>
      )}

      {isOffline ? (
        <p className="text-[var(--qiandu-muted)]">
          离线状态下暂不可开启统合点评。
        </p>
      ) : loading ? (
        <div className="flex items-center gap-2 py-2 text-[var(--qiandu-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>正在检查统合解锁状态…</span>
        </div>
      ) : activeSynthesis ? (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5 border-b border-[var(--qiandu-border)] pb-2">
            {STEP_LABELS.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={busy}
                onClick={() => props.onGoStep(item.id)}
                className={`rounded-md px-2.5 py-1 text-2xs font-medium ${
                  step === item.id
                    ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                    : 'bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <SynthesisStepContent
            synthesis={activeSynthesis}
            step={step}
            bridgeAttempt={props.bridgeAttempt}
            tensionAnswers={props.tensionAnswers}
            revealBlindBoxes={props.revealBlindBoxes}
            streamingFeedback={props.streamingFeedback}
            streamingThought={props.streamingThought}
            statusMessage={props.statusMessage}
            busy={busy}
            noteTitle={props.noteTitle}
            noteBody={props.noteBody}
            onChangeBridgeAttempt={props.onChangeBridgeAttempt}
            onChangeTensionAnswer={props.onChangeTensionAnswer}
            onToggleReveal={props.onToggleReveal}
            onGoStep={props.onGoStep}
            onSubmitGrade={props.onSubmitGrade}
            onChangeNoteTitle={props.onChangeNoteTitle}
            onChangeNoteBody={props.onChangeNoteBody}
            onComplete={props.onComplete}
          />
        </div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {scopes.map((scope) => {
            const canOpen =
              scope.unlocked ||
              scope.canStartManually ||
              Boolean(scope.activeSynthesisId || scope.completedSynthesisId);
            const ratioPct = Math.round(scope.readRatio * 100);
            return (
              <div
                key={`${scope.scopeKind}:${scope.partChapterId ?? 'book'}`}
                className="flex flex-col justify-between gap-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--qiandu-ink)]">
                      {scope.title}
                    </span>
                    {scope.completedSynthesisId ? (
                      <CheckCircle2
                        className="h-3.5 w-3.5 text-[var(--qiandu-sage)]"
                        aria-hidden="true"
                      />
                    ) : !canOpen ? (
                      <Lock
                        className="h-3.5 w-3.5 text-[var(--qiandu-muted)]"
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>
                  <p className="text-2xs text-[var(--qiandu-muted)]">
                    已完读 {scope.completedChapterCount} /{' '}
                    {scope.totalChapterCount} 章（{ratioPct}%）
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!canOpen || busy}
                  onClick={() => props.onOpenScope(scope)}
                  className="self-start rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-2xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-40"
                >
                  {scope.completedSynthesisId
                    ? '查看已完成统合'
                    : scope.activeSynthesisId
                      ? '继续统合'
                      : scope.unlocked
                        ? '开启统合'
                        : scope.canStartManually
                          ? '提前开启统合'
                          : '完读后解锁'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
