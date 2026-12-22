import { Upload } from 'lucide-react';
import type { ImportWizardStep } from '../../lib/library-client.ts';

const STEP_LABELS: Readonly<Record<ImportWizardStep, string>> = {
  select_file: '1. 选文件',
  select_mode: '2. 选模式',
  outbound_auth: '3. 原文外发授权',
  parse_progress: '4. 解析进度',
  sub_genre: '5. 子体裁确认',
  reading_goal: '阅读目标',
};

interface ImportStepperHeaderProps {
  readonly steps: readonly ImportWizardStep[];
  readonly currentStep: ImportWizardStep;
  readonly completed: boolean;
}

export function ImportStepperHeader({
  steps,
  currentStep,
  completed,
}: ImportStepperHeaderProps) {
  const currentStepIndex = steps.indexOf(currentStep);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Upload
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-lg font-bold">导入 PDF 书籍</h2>
        </div>
        <span className="font-mono text-xs text-[var(--qiandu-muted)]">
          步骤 {Math.max(1, currentStepIndex + 1)} / {steps.length}
        </span>
      </div>

      {/* D28 ordered stepper */}
      <ol
        aria-label="导入向导步骤"
        className="flex flex-wrap gap-1.5 text-[11px]"
      >
        {steps.map((stepId, index) => {
          const isCurrent = stepId === currentStep;
          const isDone = index < currentStepIndex || completed;
          const label =
            stepId === 'reading_goal'
              ? `${index + 1}. ${STEP_LABELS[stepId]}`
              : STEP_LABELS[stepId];
          return (
            <li
              key={stepId}
              className={`rounded-full px-2.5 py-1 font-medium ${
                isCurrent
                  ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                  : isDone
                    ? 'border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                    : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]'
              }`}
            >
              {label}
            </li>
          );
        })}
      </ol>
    </>
  );
}
