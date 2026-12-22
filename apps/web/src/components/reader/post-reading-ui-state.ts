import {
  postReadingSteps,
  type ChapterConsolidationSummary,
  type PostReadingMode,
  type PostReadingStateResponse,
  type ReadingProgressRecord,
} from '@qiandu/shared';

export const postLabels = {
  free_recall: '自由回忆',
  explain: '讲解',
  apply: '运用',
  reclaim: '回收读前预问',
};
export function modeDescription(mode: PostReadingMode) {
  return postReadingSteps[mode].map((step) => postLabels[step]).join(' → ');
}
export function pendingRecallRecoveryId(
  progress: ReadingProgressRecord | null,
  state: Pick<
    PostReadingStateResponse,
    'bookId' | 'chapterId' | 'statuses' | 'freeRecall'
  >,
) {
  const { bookId, chapterId, statuses, freeRecall } = state;
  if (progress?.bookId !== bookId || statuses.free_recall !== 'pending_confirm')
    return null;
  const savedStep = progress.chapterStates[chapterId]?.postReadingStep;
  const savedStage =
    progress.currentChapterId === chapterId &&
    progress.lastStage === 'post_reading';
  return savedStep === 'free_recall' || savedStage
    ? (freeRecall.pendingVerdict?.eventId ?? null)
    : null;
}
export function postClosingNotice({
  mode,
  currentStep,
  statuses,
}: Pick<PostReadingStateResponse, 'mode' | 'currentStep' | 'statuses'>) {
  if (!mode || currentStep === 'select_mode') return null;
  const steps: readonly (keyof typeof postLabels | 'consolidation')[] = [
    ...postReadingSteps[mode],
    'consolidation',
  ];
  const previous = steps[steps.indexOf(currentStep) - 1];
  if (!previous || previous === 'consolidation') return null;
  const status = statuses[previous];
  if (status !== 'completed' && status !== 'skipped') return null;
  const label = postLabels[previous];
  const closed = status === 'skipped' ? `已跳过「${label}」` : `${label}已定稿`;
  const next =
    currentStep === 'consolidation' ? '本章沉淀' : postLabels[currentStep];
  return `${closed}，接下来进入「${next}」`;
}
export function formatVerdicts(
  counts: ChapterConsolidationSummary['verdictCounts'],
) {
  return `全对 ${counts.hit} · 部分 ${counts.partial} · 错 ${counts.missed} · 跳过/未评 ${counts.skippedOrUnassessed} · 已停用 ${counts.disabled}`;
}
