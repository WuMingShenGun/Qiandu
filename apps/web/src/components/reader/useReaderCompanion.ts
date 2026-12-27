import {
  useCallback,
  useEffect,
  useState,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { BookChapterSummary, ReadingProgressRecord } from '@qiandu/shared';
import { useCompanionViewportSync } from './useCompanionViewportSync.ts';
import { useChapterCheckpoints } from './useChapterCheckpoints.ts';
import {
  useCompanionLearning,
  type useCognitiveSession,
} from './useCognitiveSession.ts';
import { usePostReading } from './usePostReading.ts';
import {
  formatCompanionView,
  readCompanionView,
  writeCompanionFocus,
} from './reader-sidebar-storage.ts';

function subscribeFocus(update: () => void) {
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', update);
  return () => {
    document.removeEventListener('focusin', update);
    document.removeEventListener('focusout', update);
  };
}

function useCompanionFocus() {
  const panelRef = useRef<HTMLDivElement>(null);
  const hasFocus = useCallback(() => {
    const active = document.activeElement;
    return (
      !!active &&
      !!panelRef.current?.contains(active) &&
      active.matches('textarea,input,[contenteditable]')
    );
  }, []);
  const focused = useSyncExternalStore(subscribeFocus, hasFocus, () => false);
  return { focused, panelRef };
}

export function useReaderCompanion({
  bookId,
  chapters,
  progress,
  viewport,
  viewportChapterId,
  inspecting,
  enabled,
  startupDraft,
  ...options
}: Omit<
  Parameters<typeof useChapterCheckpoints>[0],
  'chapterId' | 'sessionId'
> & {
  chapters: readonly BookChapterSummary[];
  progress: ReadingProgressRecord | null;
  viewport: ReturnType<typeof useCognitiveSession>;
  viewportChapterId: string | null;
  inspecting: boolean;
  enabled: boolean;
  startupDraft: boolean;
}) {
  const { focused, panelRef } = useCompanionFocus();
  const [hasUnsentDraft, setDraft] = useState(startupDraft);
  const [streaming, setStreaming] = useState(false);
  const sync = useCompanionViewportSync({
    bookId,
    viewportChapterId,
    locked: focused || hasUnsentDraft || streaming,
    serverChapterId: progress?.currentChapterId ?? null,
    serverUpdatedAt: progress?.updatedAt ?? null,
    hasUnsentDraft,
  });
  const chapter =
    chapters.find((item) => item.id === sync.companionChapterId) ?? null;
  const learning = useCompanionLearning({
    bookId,
    chapters,
    progress,
    chapter,
    inspecting,
    sync: viewport.sync,
    enabled: enabled && viewport.ready,
  });
  const checkpoints = useChapterCheckpoints({
    ...options,
    bookId,
    chapterId: enabled ? chapter?.id : undefined,
    sessionId: learning.session?.id,
  });
  // Feed the loaded chapter's lock into sync before React commits a timer.
  const draft = Object.values(checkpoints.drafts ?? {}).some(
    (text) => (text ?? '').trim().length > 0,
  );
  if (draft !== hasUnsentDraft) setDraft(draft);
  if (streaming !== (checkpoints.streaming !== null))
    setStreaming(checkpoints.streaming !== null);
  const post = usePostReading(
    checkpoints,
    progress,
    learning.session?.id,
    options.onRecover,
  );
  const chapterId = checkpoints.chapterId;
  const questionId = checkpoints.selected?.questionId;
  const stage =
    checkpoints.postView?.chapterId === chapterId
      ? checkpoints.postView?.stage
      : undefined;
  const loading = checkpoints.loading;
  useEffect(() => {
    if (!chapterId) return;
    const view = loading
      ? readCompanionView(bookId, chapterId)
      : questionId
        ? { kind: 'cluster' as const, questionId }
        : { kind: stage ?? ('pre_reading' as const) };
    writeCompanionFocus(bookId, {
      chapterId,
      subView: formatCompanionView(view ?? { kind: 'pre_reading' }),
    });
  }, [bookId, chapterId, stage, questionId, loading]);
  const banner = {
    pendingChapterId: sync.pendingChapterId,
    pendingTitle:
      chapters.find((item) => item.id === sync.pendingChapterId)?.title ??
      '当前章',
    companionTitle: chapter?.title ?? '原章节',
    reason: streaming
      ? '正在生成回答'
      : draft
        ? '有未提交的作答'
        : focused
          ? '正在编辑'
          : undefined,
    acceptPending() {
      checkpoints.flushDrafts();
      sync.acceptPending();
    },
    dismissPending: sync.dismissPending,
  };
  return { learning, checkpoints, post, banner, panelRef };
}
