import * as Dialog from '@radix-ui/react-dialog';
import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  ChapterDetectionMethod,
  RedetectChaptersResponse,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';

const DETECTION_METHOD_LABELS: Readonly<
  Record<ChapterDetectionMethod, string>
> = {
  outline: 'PDF 内置书签',
  toc: '印刷目录对齐',
  heuristic: '正文标题识别',
  ai: 'AI 辅助识别',
  fallback: '固定页数切分',
};

export function useRedetectChapters(
  bookId: string,
  onSuccess: (result: RedetectChaptersResponse) => void,
) {
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly bookId: string;
    readonly notice: string | null;
    readonly error: string | null;
    readonly needsClearPrep: boolean;
  }>(() => ({ bookId, notice: null, error: null, needsClearPrep: false }));
  const controllerRef = useRef<AbortController | null>(null);
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    },
    [bookId],
  );

  const run = (clearExistingPrep: boolean) => {
    if (controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setPending(true);
    setFeedback({
      bookId,
      notice: null,
      error: null,
      needsClearPrep: false,
    });
    void libraryClient
      .redetectBookChapters(bookId, { clearExistingPrep }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const methodLabel = DETECTION_METHOD_LABELS[result.detectionMethod];
        setFeedback({
          bookId,
          notice: `已重新识别 ${result.chapters.length} 个章节（${methodLabel}）${
            result.clearedExistingPrep ? '，已清理旧备课数据' : ''
          }。`,
          error: null,
          needsClearPrep: false,
        });
        onSuccessRef.current(result);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          error instanceof Error ? error.message : '重新识别章节失败，请重试。';
        setFeedback({
          bookId,
          notice: null,
          error: message,
          needsClearPrep: message.includes('清理旧备课'),
        });
      })
      .finally(() => {
        if (controllerRef.current === controller) {
          controllerRef.current = null;
        }
        if (!controller.signal.aborted) {
          setPending(false);
        }
      });
  };

  return {
    pending,
    notice: feedback.bookId === bookId ? feedback.notice : null,
    error: feedback.bookId === bookId ? feedback.error : null,
    needsClearPrep: feedback.bookId === bookId && feedback.needsClearPrep,
    run,
  };
}

interface RedetectChaptersDialogProps {
  readonly disabled: boolean;
  readonly pending: boolean;
  readonly hasExistingPrep: boolean;
  readonly hasLearningHistory: boolean;
  readonly onConfirm: (clearExistingPrep: boolean) => void;
}

export function RedetectChaptersDialog({
  disabled,
  pending,
  hasExistingPrep,
  hasLearningHistory,
  onConfirm,
}: RedetectChaptersDialogProps) {
  const [open, setOpen] = useState(false);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        type="button"
        disabled={disabled || pending}
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
      >
        <RefreshCw
          className={`h-3.5 w-3.5 ${pending ? 'animate-spin' : ''}`}
          aria-hidden="true"
        />
        {pending ? '正在重新识别…' : '重新识别章节'}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/30" />
        <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[min(90vw,28rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-xl bg-[var(--qiandu-paper)] p-6 text-sm text-[var(--qiandu-ink)] shadow-xl">
          <Dialog.Title className="font-serif text-lg font-bold">
            重新识别目录与章节
          </Dialog.Title>
          {hasLearningHistory ? (
            <Dialog.Description className="leading-relaxed text-[var(--qiandu-warn-text)]">
              本书已有学习记录或复习进度。为保护已有学习历史，暂不允许直接重算章节。
            </Dialog.Description>
          ) : hasExistingPrep ? (
            <Dialog.Description className="leading-relaxed text-[var(--qiandu-muted)]">
              本书当前已有备课数据（知识点、论点与题目）。重新识别会先清空旧备课并按最新规则重新切分目录与正文归类；你的笔记与阅读进度会被保留并重新匹配到对应章节。
            </Dialog.Description>
          ) : (
            <Dialog.Description className="leading-relaxed text-[var(--qiandu-muted)]">
              将重新检查 PDF
              书签、印刷目录页与正文标题（必要且允许原文外发时会调用模型辅助复核），刷新章节列表与正文/辅文归类。你的笔记与阅读进度会自动保留。
            </Dialog.Description>
          )}
          <div className="flex justify-end gap-3">
            <Dialog.Close
              type="button"
              className="rounded-lg px-3 py-2 text-xs text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)]"
            >
              取消
            </Dialog.Close>
            {!hasLearningHistory && (
              <button
                type="button"
                disabled={disabled || pending}
                className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
                onClick={() => {
                  setOpen(false);
                  onConfirm(hasExistingPrep);
                }}
              >
                {hasExistingPrep ? '清空旧备课并重新识别' : '开始重新识别'}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
