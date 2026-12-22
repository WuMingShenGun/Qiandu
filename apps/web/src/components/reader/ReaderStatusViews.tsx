import { useState, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Link2,
  Loader2,
  RefreshCw,
} from 'lucide-react';

export function ReaderRebindBanner({
  onCancel,
}: {
  readonly onCancel: () => void;
}) {
  return (
    <div
      role="status"
      data-rebind-banner="true"
      className="fixed top-14 left-1/2 z-40 flex max-w-[min(540px,94vw)] -translate-x-1/2 items-center gap-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-4 py-2 font-sans text-xs text-[var(--qiandu-warn-text)] shadow-lg"
    >
      <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>正在重新绑定笔记：请在正文拖动选中新原文，按 Esc 取消</span>
      <button
        type="button"
        onClick={onCancel}
        className="shrink-0 rounded-md border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
      >
        取消
      </button>
    </div>
  );
}

export function ReaderLoadingState() {
  return (
    <div className="flex min-h-full items-center justify-center gap-2.5 font-sans text-sm text-[var(--qiandu-muted)]">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      <span>正在按需加载 PDF 页面流…</span>
    </div>
  );
}

export function ReaderErrorFallback({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col items-center justify-center px-6 text-center font-sans">
      <div
        role="alert"
        className="w-full rounded-2xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-6 text-xs text-[var(--qiandu-warn-text)]"
      >
        <AlertCircle className="mx-auto mb-3 h-6 w-6" aria-hidden="true" />
        <p className="font-serif text-base font-bold text-[var(--qiandu-ink)]">
          暂无法打开阅读工作台
        </p>
        <p className="mt-2 leading-relaxed">{message}</p>
        <div className="mt-5 flex items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 font-medium text-[var(--qiandu-contrast)]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            重试加载
          </button>
          <a
            href="#/"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 font-medium text-[var(--qiandu-ink)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            返回书架
          </a>
        </div>
      </div>
    </div>
  );
}

function MissingTextNotice() {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <aside
      aria-label="无文字层提示"
      className="mx-auto mt-14 w-[min(92%,52rem)] rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-4 py-3 text-sm leading-6 text-[var(--qiandu-ink)]"
    >
      <p>
        全书没有可用文字层，暂时无法划线或批注。可配置
        OCR，或先将这本书移入回收站，再上传同一文件。直接重复上传会被去重，无法重新解析。
      </p>
      <div className="mt-1 flex items-center gap-5 text-[var(--qiandu-accent)]">
        <a className="underline underline-offset-4" href="#/settings/ocr">
          配置 OCR
        </a>
        <a className="underline underline-offset-4" href="#/">
          重新导入
        </a>
        <button
          className="ml-auto text-[var(--qiandu-muted)] hover:underline"
          type="button"
          onClick={() => setDismissed(true)}
        >
          本次不再提示
        </button>
      </div>
    </aside>
  );
}

export function ReaderCanvas({
  bookId,
  showNotice,
  children,
}: {
  readonly bookId: string;
  readonly showNotice: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex h-dvh flex-col bg-[var(--qiandu-canvas)]">
      {showNotice && <MissingTextNotice key={bookId} />}
      {children}
    </div>
  );
}
