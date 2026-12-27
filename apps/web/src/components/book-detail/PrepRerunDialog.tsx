import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import type { PrepRerunStrategy } from '@qiandu/shared';

interface Props {
  chapter?: { id: string; title: string };
  disabled: boolean;
  questionsOnlyAvailable?: boolean;
  stage2OnlyAvailable?: boolean;
  onConfirm: (chapterId: string | null, strategy: PrepRerunStrategy) => void;
}

const OPTIONS: readonly {
  readonly value: PrepRerunStrategy;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: 'questions_only',
    label: '仅重新出题',
    description:
      '复用已有阅读单元、论点与知识点，只用新版提示词重新生成题目；完整保留笔记、复习进度与掌握度。',
  },
  {
    value: 'stage2_only',
    label: '只重跑结构与出题',
    description: '保留已提取的知识点与学习历史，只重新生成论点与回顾题。',
  },
  {
    value: 'keep_history',
    label: '保留学习历史重跑',
    description:
      '重新抽取知识点并重建论点，尽量接上已学过的部分；抽点变化较大时可能需要对不上的点手动合并。',
  },
  {
    value: 'clear_history',
    label: '清空历史重跑',
    description:
      '重新抽取全部结构并丢弃该目标的全部复习进度与学习事件，不可撤销。你在知识图谱中手动标记的不相关节点、删边与合并修正记录也将一并清除。',
  },
];

export function resolvePrepRerunOptions(availability: {
  readonly questionsOnlyAvailable?: boolean;
  readonly stage2OnlyAvailable?: boolean;
}) {
  const questionsOnlyAvailable = availability.questionsOnlyAvailable ?? true;
  const stage2OnlyAvailable = availability.stage2OnlyAvailable ?? true;
  return OPTIONS.map((option) => {
    const unavailable =
      (option.value === 'questions_only' && !questionsOnlyAvailable) ||
      (option.value === 'stage2_only' && !stage2OnlyAvailable);
    const unavailableReason =
      option.value === 'stage2_only'
        ? '当前没有已提取的知识点，无法只重跑结构与出题；请先完成整章备课或改用其他重跑方式。'
        : '当前没有可复用的已提取结构，请先完成完整备课或改用其他重跑方式。';
    return {
      ...option,
      unavailable,
      displayDescription: unavailable ? unavailableReason : option.description,
    };
  });
}

export function PrepRerunDialog({
  chapter,
  disabled,
  questionsOnlyAvailable = true,
  stage2OnlyAvailable = true,
  onConfirm,
}: Props) {
  const [open, setOpen] = useState(false);
  const [strategy, setStrategy] = useState<PrepRerunStrategy>('keep_history');
  const chapterId = chapter?.id ?? null;
  const options = resolvePrepRerunOptions({
    questionsOnlyAvailable,
    stage2OnlyAvailable,
  });
  const confirmDisabled =
    disabled ||
    options.some((option) => option.value === strategy && option.unavailable);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setStrategy('keep_history');
        setOpen(next);
      }}
    >
      <Dialog.Trigger
        disabled={disabled}
        className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2 text-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
      >
        {chapter ? '重跑备课' : '重跑全书备课'}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/30" />
        <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[min(90vw,28rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-xl bg-[var(--qiandu-paper)] p-6 text-sm text-[var(--qiandu-ink)] shadow-xl">
          <Dialog.Title className="font-serif text-lg font-bold">
            {chapter ? `重跑「${chapter.title}」备课` : '重跑全书备课'}
          </Dialog.Title>
          <Dialog.Description className="leading-relaxed text-[var(--qiandu-muted)]">
            仅重新出题会复用已有知识结构并只刷新题目；只重跑结构与出题会保留已提取的知识点与学习历史，只重新生成论点与回顾题；保留学习历史重跑会重新抽取知识点并尽量接上已学部分；清空历史重跑会丢弃全部复习进度与学习记录，不可撤销。
          </Dialog.Description>
          <fieldset className="space-y-2">
            <legend className="sr-only">重跑方式</legend>
            {options.map((option) => (
              <label
                key={option.value}
                className={`flex cursor-pointer items-start gap-2 rounded-lg bg-[var(--qiandu-surface)] p-3 ${
                  option.unavailable ? 'cursor-not-allowed opacity-60' : ''
                }`}
              >
                <input
                  type="radio"
                  name="strategy"
                  value={option.value}
                  checked={strategy === option.value}
                  disabled={option.unavailable}
                  onChange={() => setStrategy(option.value)}
                  className="mt-0.5 accent-[var(--qiandu-accent)]"
                />
                <span className="space-y-1">
                  <span className="block font-medium">{option.label}</span>
                  <span className="block text-[11px] leading-relaxed text-[var(--qiandu-muted)]">
                    {option.displayDescription}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="flex justify-end gap-3">
            <Dialog.Close className="px-3 py-2">取消</Dialog.Close>
            <button
              disabled={confirmDisabled}
              className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
              onClick={() => {
                setOpen(false);
                onConfirm(chapterId, strategy);
              }}
            >
              {strategy === 'clear_history'
                ? '清空并重跑'
                : strategy === 'questions_only'
                  ? '仅重新出题'
                  : strategy === 'stage2_only'
                    ? '重跑结构与出题'
                    : '保留并重跑'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
