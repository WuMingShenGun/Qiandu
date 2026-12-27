import { RotateCcw, XCircle } from 'lucide-react';
import type { AsyncJobType, ParseJobSummary, ParseStage } from '@qiandu/shared';

const JOB_TYPE_LABELS: Readonly<Record<AsyncJobType, string>> = {
  pdf_parse: '解析 PDF',
  epub_parse: '解析电子书 (EPUB)',
  ocr: 'OCR 识别',
  prep: '章节备课',
  qc: '质量检查',
};

const STAGE_LABELS: Readonly<Record<ParseStage, string>> = {
  upload: '文件校验与建档',
  parse: '逐页提取原生文字层与印刷页码',
  chapterize: '目录与章节切分',
  prep: '章节备课',
  qc: '质量检查',
};

function getStageLabel(job: ParseJobSummary | null): string {
  if (!job) return '排队中';
  if (job.jobType === 'epub_parse' && job.stage === 'parse') {
    return '按章节提取重排正文与媒体资源';
  }
  return STAGE_LABELS[job.stage];
}

interface ImportProgressStepProps {
  readonly bookTitle: string;
  readonly job: ParseJobSummary | null;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onReset: () => void;
}

export function ImportProgressStep({
  bookTitle,
  job,
  busy,
  onCancel,
  onRetry,
  onReset,
}: ImportProgressStepProps) {
  const isActive =
    job !== null &&
    (job.status === 'queued' ||
      job.status === 'running' ||
      job.status === 'retrying');
  const isRetryable =
    job !== null && (job.status === 'failed' || job.status === 'canceled');

  return (
    <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">正在解析《{bookTitle}》</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            {job ? `${JOB_TYPE_LABELS[job.jobType]} · ` : ''}
            切换页面或重启服务不会丢失已完成页的断点进度，返回本页将自动续接实时进度。
          </p>
        </div>
        <span className="font-mono text-xs font-semibold text-[var(--qiandu-accent)]">
          {job?.progressPercent ?? 0}%
        </span>
      </div>

      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--qiandu-border)]">
        <div
          className="h-full bg-[var(--qiandu-accent)] transition-all"
          style={{ width: `${job?.progressPercent ?? 0}%` }}
        />
      </div>

      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">当前阶段</dt>
          <dd className="mt-0.5 font-medium">{getStageLabel(job)}</dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">任务状态</dt>
          <dd className="mt-0.5 font-mono font-medium">
            {job?.status ?? 'queued'}
          </dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">页数进度</dt>
          <dd className="mt-0.5 font-mono font-medium">
            {job ? `${job.processedPages} / ${job.totalPages || '?'}` : '0 / ?'}
          </dd>
        </div>
      </dl>

      {job?.errorMessage && (
        <p className="rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] p-2.5 text-xs text-[var(--qiandu-danger-text)]">
          解析失败：{job.errorMessage}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {isActive && (
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs text-[var(--qiandu-danger-text)] transition hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
          >
            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
            取消解析
          </button>
        )}
        {isRetryable && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onReset}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              重新选择书籍
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onRetry}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              从断点继续解析
            </button>
          </>
        )}
      </div>
    </section>
  );
}
