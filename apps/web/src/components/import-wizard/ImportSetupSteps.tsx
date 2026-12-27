import { useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileText,
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { BookSummary, PrepStrategy, ReadingMode } from '@qiandu/shared';
import type { ImportWizardStep } from '../../lib/library-client.ts';
import { TermHint } from '../shared/TermHint.tsx';

interface ImportSetupStepsProps {
  readonly step: ImportWizardStep;
  readonly selectedFile: File | null;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly prepStrategy?: PrepStrategy;
  readonly allowOutboundContent: boolean;
  readonly busy: boolean;
  readonly dedupNotice: string | null;
  readonly book: BookSummary | null;
  readonly onFileChange: (file: File | null) => void;
  readonly onTitleChange: (title: string) => void;
  readonly onReadingModeChange: (mode: ReadingMode) => void;
  readonly onPrepStrategyChange?: (strategy: PrepStrategy) => void;
  readonly onAllowOutboundChange: (allow: boolean) => void;
  readonly onStepChange: (step: ImportWizardStep) => void;
  readonly onConfirmUpload: () => void;
  readonly onOpenExistingBook?: (book: BookSummary) => void;
  readonly onReset: () => void;
}

export function ImportSetupSteps({
  step,
  selectedFile,
  title,
  readingMode,
  prepStrategy = 'progressive',
  allowOutboundContent,
  busy,
  dedupNotice,
  book,
  onFileChange,
  onTitleChange,
  onReadingModeChange,
  onPrepStrategyChange,
  onAllowOutboundChange,
  onStepChange,
  onConfirmUpload,
  onOpenExistingBook,
  onReset,
}: ImportSetupStepsProps) {
  const [dragOver, setDragOver] = useState(false);

  if (dedupNotice && book) {
    return (
      <div
        role="status"
        className="space-y-3 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-4 text-xs text-[var(--qiandu-ok-text)]"
      >
        <div className="flex items-center gap-2 font-medium">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{dedupNotice}</span>
        </div>
        <p>
          《{book.title}》（{book.originalFilename}
          ）已在你的书库中，不会重复占用空间。
        </p>
        <div className="flex flex-wrap gap-2">
          {onOpenExistingBook && (
            <button
              type="button"
              onClick={() => onOpenExistingBook(book)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              跳转到该书
            </button>
          )}
          <button
            type="button"
            onClick={onReset}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
          >
            选择另一本书
          </button>
        </div>
      </div>
    );
  }

  if (step === 'select_file') {
    return (
      <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">选择或拖入 PDF / EPUB 书籍</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            支持 PDF（.pdf）与
            EPUB（.epub）格式。原始文件将以只读方式永久保存，绝不被篡改。
          </p>
        </div>

        <label
          data-dropzone="book-upload"
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            onFileChange(event.dataTransfer.files?.[0] ?? null);
          }}
          className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-6 text-center transition ${
            dragOver
              ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-tint)]'
              : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] hover:border-[var(--qiandu-accent)]'
          }`}
        >
          <FileText
            className="h-6 w-6 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <span className="text-xs font-medium text-[var(--qiandu-ink)]">
            {selectedFile
              ? `${selectedFile.name}（${Math.max(1, Math.round(selectedFile.size / 1024))} KB）`
              : '点击或拖入 PDF / EPUB 书籍（.pdf / .epub）'}
          </span>
          <input
            type="file"
            accept=".pdf,.epub,application/pdf,application/epub+zip"
            className="sr-only"
            onChange={(event) => onFileChange(event.target.files?.[0] ?? null)}
          />
        </label>

        {selectedFile && (
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">书名</span>
            <input
              type="text"
              value={title}
              onChange={(event) => onTitleChange(event.target.value)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-2 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={!selectedFile}
            onClick={() => onStepChange('select_mode')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            下一步：选择模式
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  if (step === 'select_mode') {
    return (
      <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">选择这本书的阅读模式</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            模式按书保存，决定 AI 的介入边界，日后随时可切换。
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => onReadingModeChange('cognitive')}
            className={`rounded-xl border p-3.5 text-left transition ${
              readingMode === 'cognitive'
                ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-surface)] ring-1 ring-[var(--qiandu-accent)]'
                : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] hover:border-[var(--qiandu-accent)]/60'
            }`}
          >
            <p className="text-xs font-semibold">认知理解</p>
            <p className="mt-1 text-xs text-[var(--qiandu-muted)]">
              适合非虚构与专业书籍：支持章节备课、论点回顾与间隔复习，覆盖读前{' '}
              <TermHint term="pre-reading" /> 与读后{' '}
              <TermHint term="post-reading" />。
            </p>
          </button>

          <button
            type="button"
            onClick={() => onReadingModeChange('reflective')}
            className={`rounded-xl border p-3.5 text-left transition ${
              readingMode === 'reflective'
                ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-surface)] ring-1 ring-[var(--qiandu-accent)]'
                : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] hover:border-[var(--qiandu-accent)]/60'
            }`}
          >
            <p className="text-xs font-semibold">阅读体悟</p>
            <p className="mt-1 text-xs text-[var(--qiandu-muted)]">
              适合传记、回忆录、哲学与文学：读中零主动打断，读后围绕痕迹展开对话。
            </p>
          </button>
        </div>

        {readingMode === 'cognitive' && (
          <fieldset className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs">
            <legend className="px-1 font-medium text-[var(--qiandu-ink)]">
              认知备课策略 <TermHint term="prep" />
            </legend>
            <div className="flex flex-wrap gap-3">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="prepStrategy"
                  checked={prepStrategy === 'progressive'}
                  onChange={() => onPrepStrategyChange?.('progressive')}
                />
                <span>渐进备课（推荐，先备前 2 章）</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="prepStrategy"
                  checked={prepStrategy === 'full_book'}
                  onChange={() => onPrepStrategyChange?.('full_book')}
                />
                <span>全书一次性备课</span>
              </label>
            </div>
          </fieldset>
        )}

        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => onStepChange('select_file')}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs"
          >
            上一步
          </button>
          <button
            type="button"
            onClick={() => onStepChange('outbound_auth')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)]"
          >
            下一步：原文外发授权
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  if (step === 'outbound_auth') {
    return (
      <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">确认这本书的原文外发授权</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            按书记录的显式隐私许可。默认允许，仅在你使用 AI
            功能时将必要原文片段经由你的个人服务端发往你自配的模型接入点或 OCR
            服务。
          </p>
        </div>

        <div className="space-y-2.5">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs">
            <input
              type="radio"
              name="outboundAuth"
              checked={allowOutboundContent}
              onChange={() => onAllowOutboundChange(true)}
              className="mt-0.5"
            />
            <div>
              <div className="flex items-center gap-1.5 font-medium">
                <ShieldCheck
                  className="h-4 w-4 text-[var(--qiandu-sage)]"
                  aria-hidden="true"
                />
                允许本书原文片段外发（默认）
              </div>
              <p className="mt-1 text-[var(--qiandu-muted)]">
                可完整使用 OCR 识别、章节备课、回顾判定与基于原文的 AI 对话。
              </p>
            </div>
          </label>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs">
            <input
              type="radio"
              name="outboundAuth"
              checked={!allowOutboundContent}
              onChange={() => onAllowOutboundChange(false)}
              className="mt-0.5"
            />
            <div>
              <div className="flex items-center gap-1.5 font-medium">
                <ShieldAlert
                  className="h-4 w-4 text-[var(--qiandu-warn-text)]"
                  aria-hidden="true"
                />
                禁止本书原文外发（纯本地隐私模式）
              </div>
              <p className="mt-1 text-[var(--qiandu-muted)]">
                代价说明：本书将关闭文字识别、备课、回顾与 AI
                对话，但本地阅读、划线与笔记完整可用。
              </p>
            </div>
          </label>
        </div>

        <div className="flex items-center justify-between">
          <button
            type="button"
            disabled={busy}
            onClick={() => onStepChange('select_mode')}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs disabled:opacity-50"
          >
            上一步
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirmUpload}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            上传并开始解析
          </button>
        </div>
      </section>
    );
  }

  return null;
}
