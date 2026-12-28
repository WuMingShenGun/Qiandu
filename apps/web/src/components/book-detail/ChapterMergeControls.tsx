import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  BookChapterSummary,
  BookDetailResponse,
  MergeChaptersResponse,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';

type Maintenance = BookDetailResponse['chapterMaintenance'];

function chapterConflictReason(error: unknown): string | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('reason' in error) ||
    typeof error.reason !== 'string'
  ) {
    return null;
  }
  return error.reason;
}

interface ChapterMergeState {
  readonly active: boolean;
  readonly pending: boolean;
  readonly error: string | null;
  readonly selectedIds: readonly string[];
  readonly title: string;
  readonly contiguous: boolean;
  readonly canSubmit: boolean;
  readonly hasPrep: boolean;
  readonly hasLearningHistory: boolean;
  readonly dialogOpen: boolean;
  readonly confirmedLearningClear: boolean;
  readonly start: () => void;
  readonly finish: () => void;
  readonly toggle: (chapterId: string) => void;
  readonly setTitle: (title: string) => void;
  readonly submit: () => void;
  readonly confirm: () => void;
  readonly closeDialog: () => void;
  readonly setConfirmedLearningClear: (value: boolean) => void;
}

export function useChapterMerge(
  bookId: string,
  chapters: readonly BookChapterSummary[],
  maintenance: Maintenance | undefined,
  onSuccess?: (result: MergeChaptersResponse) => void,
  onRefresh?: () => void,
): ChapterMergeState {
  const [active, setActive] = useState(false);
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
  const [title, setTitleState] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [confirmedLearningClear, setConfirmedLearningClear] = useState(false);
  const [escalatedPrep, setEscalatedPrep] = useState(false);
  const [escalatedLearningHistory, setEscalatedLearningHistory] =
    useState(false);
  const manuallyEditedTitle = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [bookId]);
  const selectedChapters = useMemo(
    () =>
      chapters
        .filter((chapter) => selectedIds.includes(chapter.id))
        .sort((left, right) => left.chapterIndex - right.chapterIndex),
    [chapters, selectedIds],
  );
  const contiguous =
    selectedChapters.length >= 2 &&
    selectedChapters.every(
      (chapter, index) =>
        index === 0 ||
        chapter.chapterIndex === selectedChapters[index - 1]!.chapterIndex + 1,
    );
  const maintenanceById = new Map(
    maintenance?.chapters.map((chapter) => [chapter.chapterId, chapter]) ?? [],
  );
  const hasPrep = selectedChapters.some(
    (chapter) =>
      escalatedPrep || maintenanceById.get(chapter.id)?.hasPrep === true,
  );
  const hasLearningHistory = selectedChapters.some(
    (chapter) =>
      escalatedLearningHistory ||
      maintenanceById.get(chapter.id)?.hasRealLearningHistory === true,
  );
  const canSubmit = active && contiguous && !pending;

  function start() {
    setActive(true);
    setSelectedIds([]);
    setTitleState('');
    manuallyEditedTitle.current = false;
    setEscalatedPrep(false);
    setEscalatedLearningHistory(false);
    setError(null);
  }
  function finish() {
    setActive(false);
    setSelectedIds([]);
    setTitleState('');
    manuallyEditedTitle.current = false;
    setEscalatedPrep(false);
    setEscalatedLearningHistory(false);
    setError(null);
    setDialogOpen(false);
  }
  function toggle(chapterId: string) {
    const next = selectedIds.includes(chapterId)
      ? selectedIds.filter((id) => id !== chapterId)
      : [...selectedIds, chapterId];
    setSelectedIds(next);
    if (next.length === 0) {
      manuallyEditedTitle.current = false;
      setTitleState('');
    } else if (!manuallyEditedTitle.current) {
      const firstSelected = chapters
        .filter((chapter) => next.includes(chapter.id))
        .sort((left, right) => left.chapterIndex - right.chapterIndex)[0];
      setTitleState(firstSelected?.title ?? '');
    }
    setEscalatedPrep(false);
    setEscalatedLearningHistory(false);
    setError(null);
  }
  function submit() {
    if (!canSubmit) return;
    if (hasPrep || hasLearningHistory) {
      setConfirmedLearningClear(false);
      setDialogOpen(true);
      return;
    }
    void executeMerge();
  }
  async function executeMerge() {
    if (!canSubmit || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setPending(true);
    setError(null);
    try {
      const result = await libraryClient.mergeBookChapters(
        bookId,
        {
          chapterIds: selectedChapters.map((chapter) => chapter.id),
          title,
          clearExistingPrep: hasPrep,
          clearLearningHistory: hasLearningHistory,
        },
        controller.signal,
      );
      if (controller.signal.aborted || controllerRef.current !== controller)
        return;
      onSuccess?.(result);
      setSelectedIds([]);
      setTitleState('');
      manuallyEditedTitle.current = false;
      setEscalatedPrep(false);
      setEscalatedLearningHistory(false);
      setDialogOpen(false);
      setConfirmedLearningClear(false);
    } catch (cause) {
      if (controller.signal.aborted || controllerRef.current !== controller)
        return;
      const reason = chapterConflictReason(cause);
      const message = cause instanceof Error ? cause.message : '';
      if (
        reason === 'needs_clear_prep' ||
        message.includes('所选章节已有备课数据')
      ) {
        setEscalatedPrep(true);
        setDialogOpen(true);
        onRefresh?.();
      } else if (
        reason === 'needs_clear_learning_history' ||
        message.includes('所选章节已有真实学习记录')
      ) {
        setEscalatedLearningHistory(true);
        setConfirmedLearningClear(false);
        setDialogOpen(true);
        onRefresh?.();
      }
      setError(
        cause instanceof Error ? cause.message : '合并章节失败，请重试。',
      );
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }
  function confirmDialog() {
    if (hasLearningHistory && !confirmedLearningClear) return;
    setDialogOpen(false);
    void executeMerge();
  }

  return {
    active,
    pending,
    error,
    selectedIds,
    title,
    contiguous,
    canSubmit,
    hasPrep,
    hasLearningHistory,
    dialogOpen,
    confirmedLearningClear,
    start,
    finish,
    toggle,
    setTitle: (nextTitle) => {
      manuallyEditedTitle.current = true;
      setTitleState(nextTitle);
    },
    submit,
    confirm: confirmDialog,
    closeDialog: () => setDialogOpen(false),
    setConfirmedLearningClear,
  };
}

interface ChapterMergeControlsProps {
  readonly disabled: boolean;
  readonly state: ChapterMergeState;
}

export function ChapterMergeControls({
  disabled,
  state,
}: ChapterMergeControlsProps) {
  return (
    <>
      <button
        type="button"
        disabled={disabled || state.pending}
        onClick={state.active ? state.finish : state.start}
        className="inline-flex items-center rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
      >
        {state.active ? '完成' : '合并章节'}
      </button>
      {state.active && (
        <div className="basis-full space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-[12rem] flex-1 items-center gap-2">
              <span className="shrink-0 text-[11px]">合并后标题</span>
              <input
                aria-label="合并后标题"
                value={state.title}
                onChange={(event) => state.setTitle(event.currentTarget.value)}
                className="min-w-0 flex-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1.5 text-xs"
              />
            </label>
            <button
              type="button"
              disabled={!state.canSubmit}
              onClick={state.submit}
              className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              确认合并
            </button>
          </div>
          {state.selectedIds.length < 2 ? (
            <p className="text-[11px] text-[var(--qiandu-muted)]">
              请勾选至少两个连续相邻章节。
            </p>
          ) : !state.contiguous ? (
            <p
              role="alert"
              className="text-[11px] text-[var(--qiandu-warn-text)]"
            >
              只能合并连续相邻的章节，请调整勾选范围。
            </p>
          ) : null}
          {state.error && (
            <p
              role="alert"
              className="text-[11px] text-[var(--qiandu-warn-text)]"
            >
              {state.error}
            </p>
          )}
        </div>
      )}
      <Dialog.Root
        open={state.dialogOpen}
        onOpenChange={(open) => {
          if (!open) state.closeDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-50 w-[min(90vw,28rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl bg-[var(--qiandu-paper)] p-6 text-sm text-[var(--qiandu-ink)] shadow-xl">
            <Dialog.Title className="font-serif text-lg font-bold">
              确认合并所选章节
            </Dialog.Title>
            <Dialog.Description className="leading-relaxed text-[var(--qiandu-muted)]">
              仅会清理本次选中的章节数据。其他章节、全书笔记、阅读页码与自由对话都会完整保留。
            </Dialog.Description>
            {state.hasLearningHistory && (
              <label className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-text)]/40 p-3 text-[var(--qiandu-warn-text)]">
                <input
                  type="checkbox"
                  checked={state.confirmedLearningClear}
                  onChange={(event) =>
                    state.setConfirmedLearningClear(event.currentTarget.checked)
                  }
                />
                <span>我了解这将清理所选章节的学习记录、复习进度与旧备课</span>
              </label>
            )}
            <div className="flex justify-end gap-3">
              <Dialog.Close
                type="button"
                className="rounded-lg px-3 py-2 text-xs text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)]"
              >
                取消
              </Dialog.Close>
              <button
                type="button"
                disabled={
                  state.pending ||
                  (state.hasLearningHistory && !state.confirmedLearningClear)
                }
                onClick={state.confirm}
                className="rounded-lg bg-[var(--qiandu-danger-text)] px-4 py-2 text-xs font-medium text-[var(--qiandu-paper)] disabled:opacity-50"
              >
                清理并确认合并
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

export function ChapterMergeCheckbox({
  chapter,
  state,
}: {
  readonly chapter: BookChapterSummary;
  readonly state: ChapterMergeState;
}) {
  if (!state.active) return null;
  return (
    <input
      type="checkbox"
      aria-label={`选择合并：${chapter.title}`}
      checked={state.selectedIds.includes(chapter.id)}
      onChange={() => state.toggle(chapter.id)}
      className="h-3.5 w-3.5 accent-[var(--qiandu-accent)]"
    />
  );
}
