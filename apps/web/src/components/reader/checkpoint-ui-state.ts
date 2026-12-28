import { visionRequiredMessage } from '../../lib/error-messages.ts';
import type {
  CapabilityReasonCode,
  CheckpointItemView,
  CheckpointJudgment,
  PendingCheckpointVerdict,
  PointAdjustmentAction,
  CheckpointPointResult,
  PreviewCheckpointAdjustResponse,
  ReadingMode,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { isGenuineNetworkError } from '../../lib/network-error.ts';

export type SidebarTab = 'companion' | 'dialogue' | 'notes';
export function sidebarTabs(
  readingMode: ReadingMode,
  isOffline: boolean,
): readonly SidebarTab[] {
  if (isOffline) return ['notes'];
  return readingMode === 'cognitive'
    ? ['companion', 'dialogue', 'notes']
    : ['dialogue', 'notes'];
}
export function defaultSidebarTab(
  readingMode: ReadingMode,
  isOffline: boolean,
): SidebarTab {
  return !isOffline && readingMode === 'cognitive' ? 'companion' : 'notes';
}
export function resolveSidebarTab(
  tab: SidebarTab,
  readingMode: ReadingMode,
  isOffline: boolean,
): SidebarTab {
  return sidebarTabs(readingMode, isOffline).includes(tab)
    ? tab
    : defaultSidebarTab(readingMode, isOffline);
}
export type CompanionClusterView =
  'pre_reading' | 'checkpoint' | 'post_reading' | 'consolidation';
export function tabForSource(source: 'outer' | 'cue' | 'note'): SidebarTab {
  return source === 'note' ? 'notes' : 'companion';
}
export function sidebarToggleText(
  readingMode: ReadingMode,
  isOffline: boolean,
) {
  return !isOffline && readingMode === 'cognitive' ? '伴读' : '笔记';
}
export function companionViewState({
  chapterId,
  selected,
  postView,
  sessionChapterId,
  sessionStage,
  hasPostMode,
}: {
  chapterId: string | null;
  selected: boolean;
  postView:
    | {
        readonly chapterId: string;
        readonly stage: 'post_reading' | 'consolidation';
      }
    | null
    | undefined;
  sessionChapterId: string | null | undefined;
  sessionStage: string | null | undefined;
  hasPostMode: boolean;
}): {
  showingPost: boolean;
  summaryOnly: boolean;
  view: CompanionClusterView;
} {
  const resume =
    postView === undefined &&
    !selected &&
    chapterId !== null &&
    sessionChapterId === chapterId &&
    sessionStage === 'post_reading' &&
    hasPostMode;
  const showingPost =
    (chapterId !== null && postView?.chapterId === chapterId) || resume;
  const summaryOnly = showingPost && postView?.stage === 'consolidation';
  return {
    showingPost,
    summaryOnly,
    view: showingPost
      ? summaryOnly
        ? 'consolidation'
        : 'post_reading'
      : selected
        ? 'checkpoint'
        : 'pre_reading',
  };
}

export const consequences = {
  later: '保留待办，稍后可继续',
  skip: '放弃本次作答，这次不计入掌握度',
};

export const reasonText: Record<
  CapabilityReasonCode | 'vision_required',
  string
> = {
  vision_required: visionRequiredMessage,
  ai_off: '全局 AI 已关闭',
  book_not_authorized: '本书未授权原文外发',
  provider_not_configured: '尚未配置模型接入点',
  acp_auth_required: 'ACP 接入点需要登录',
  model_unavailable: '当前模型不可用',
  feature_disabled: '回顾功能未启用',
  auth_missing: '请先登录',
};

export function checkpointError(error: unknown) {
  if (error instanceof ApiClientError)
    return {
      message: [
        error.reason && reasonText[error.reason as keyof typeof reasonText],
        error.message,
      ]
        .filter(Boolean)
        .join(' · '),
      switchModel: error.code === 'MODEL_UNAVAILABLE' && !!error.canSwitchModel,
    };
  return {
    message: isGenuineNetworkError(error)
      ? '网络连接中断，请重试'
      : '未能完成请求，请重试',
    switchModel: false,
  };
}

export function checkpointPhase(item: CheckpointItemView) {
  if (item.status === 'rescued' || item.status === 'skipped')
    return item.status;
  // A confirmed checkpoint stays answered for pills, cues and reload
  // recovery; a later practice verdict lives inside its own thread.
  if (item.confirmedSummary || item.status === 'answered') return 'answered';
  const threadPending = item.threads?.some((thread) => thread.pendingVerdict);
  if (threadPending && !item.stale && item.coverageObjects.length)
    return 'pending';
  if (item.stale || !item.coverageObjects.length) return 'unavailable';
  return item.status === 'answering' && item.pendingVerdict
    ? 'pending'
    : 'answer';
}

export function isUnsentCheckpointDraft(item: CheckpointItemView) {
  return (
    item.draftAnswerText.trim().length > 0 && checkpointPhase(item) === 'answer'
  );
}

export function recoverCheckpoint(
  items: readonly CheckpointItemView[],
  openedEvents: Set<string>,
) {
  const pendingVerdict = (item: CheckpointItemView) =>
    item.pendingVerdict ??
    item.threads?.find((thread) => thread.pendingVerdict)?.pendingVerdict ??
    null;
  const pending = items.filter((item) => checkpointPhase(item) === 'pending');
  const unseen = pending.find((item) => {
    const verdict = pendingVerdict(item);
    return !!verdict && !openedEvents.has(verdict.eventId);
  });
  const unseenVerdict = unseen ? pendingVerdict(unseen) : null;
  if (unseenVerdict) openedEvents.add(unseenVerdict.eventId);
  const selected =
    unseen ??
    pending[0] ??
    items.find(
      (item) => item.draftAnswerText && checkpointPhase(item) === 'answer',
    );
  return { selected: selected?.questionId ?? null, openCompanion: !!unseen };
}

type Drafts = Record<string, string | undefined>;

/** True when the question or any of its threads holds an unsent draft. */
function hasCheckpointDraft(drafts: Drafts, questionId: string) {
  const prefix = `${questionId}:`;
  return Object.keys(drafts).some(
    (key) =>
      (key === questionId || key.startsWith(prefix)) && !!drafts[key]?.trim(),
  );
}

export function checkpointCues(
  items: readonly CheckpointItemView[],
  page: number,
  deferred: readonly string[] = [],
  drafts: Drafts = {},
) {
  const ready =
    items.find((item) => checkpointPhase(item) === 'pending') ??
    items.find(
      (item) =>
        item.endAnchor?.physicalPage === page &&
        checkpointPhase(item) === 'answer' &&
        !deferred.includes(item.questionId),
    );
  const hasTodo =
    !!ready ||
    items.some(
      (item) =>
        item.status === 'previewing' ||
        item.status === 'answering' ||
        hasCheckpointDraft(drafts, item.questionId),
    );
  return { ready, hasTodo };
}

export function checkpointDraftsAfter(
  drafts: Drafts,
  next: CheckpointItemView,
  hintAnswer?: string,
) {
  return {
    ...drafts,
    [next.questionId]: next.status === 'rescued' ? undefined : hintAnswer,
  };
}

export type Adjustments = Record<string, PointAdjustmentAction>;
export function adjustmentRows(
  points: readonly CheckpointJudgment[],
  adjustments: Adjustments,
  results: readonly CheckpointPointResult[],
) {
  return points.map((point) => ({
    point,
    action: adjustments[point.objectId] ?? 'accept',
    preview: results.find((result) => result.objectId === point.objectId),
  }));
}
export function verdictAdjustmentRows(
  verdict: PendingCheckpointVerdict,
  adjustments: Adjustments,
  preview: PreviewCheckpointAdjustResponse | null,
) {
  return adjustmentRows(
    verdict.pointJudgments,
    adjustments,
    preview?.results ?? verdict.previewResults ?? [],
  );
}
