import {
  AlertCircle,
  Archive,
  ArrowLeft,
  CheckCircle2,
  DatabaseBackup,
  Download,
  Loader2,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import type { RefObject } from 'react';
import type { RestoreBackupResponse } from '@qiandu/shared';
import {
  RestoreConfirmDialog,
  type SelectedRestoreFile,
} from './RestoreConfirmDialog.tsx';

export type ExportBackupPendingAction =
  'library-export' | 'create-backup' | 'restore' | null;

export function formatRestoreSummary(res: RestoreBackupResponse): string {
  if (res.migratedFromOldSchema) {
    return `已从 Schema v${res.restoredSnapshotVersion} 备份恢复并自动升级至 v${res.finalSchemaVersion}`;
  }
  return `已从 Schema v${res.finalSchemaVersion} 备份完成热恢复`;
}

export interface ExportAndBackupPanelViewProps {
  readonly includeBooks: boolean;
  readonly onIncludeBooksChange: (next: boolean) => void;
  readonly pendingAction: ExportBackupPendingAction;
  readonly dialogFile: SelectedRestoreFile | null;
  readonly restoreStep: string | null;
  readonly restoreStatusMessage: string | null;
  readonly restoreSummary: RestoreBackupResponse | null;
  readonly actionNotice: string | null;
  readonly errorMessage: string | null;
  readonly fileInputRef?: RefObject<HTMLInputElement | null>;
  readonly useDialogPortal?: boolean;
  readonly onDownloadLibrary: () => void;
  readonly onCreateBackup: () => void;
  readonly onSelectRestoreFile: (file: File | null) => void;
  readonly onCancelRestore: () => void;
  readonly onConfirmRestore: () => void;
  readonly onReturnToBookshelf: () => void;
}

export function ExportAndBackupPanelView({
  includeBooks,
  onIncludeBooksChange,
  pendingAction,
  dialogFile,
  restoreStep,
  restoreStatusMessage,
  restoreSummary,
  actionNotice,
  errorMessage,
  fileInputRef,
  useDialogPortal = true,
  onDownloadLibrary,
  onCreateBackup,
  onSelectRestoreFile,
  onCancelRestore,
  onConfirmRestore,
  onReturnToBookshelf,
}: ExportAndBackupPanelViewProps) {
  const busy = pendingAction !== null;

  return (
    <div className="space-y-5 font-sans text-sm text-[var(--qiandu-ink)]">
      <header className="space-y-1">
        <h1 className="font-serif text-xl font-bold text-[var(--qiandu-ink)]">
          导出与备份
        </h1>
        <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
          数据完全归属于你：支持开放格式迁出至
          Obsidian，也支持在线无损快照备份与原子热恢复。
        </p>
      </header>

      {actionNotice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] px-3.5 py-2.5 text-xs text-[var(--qiandu-ok-text)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionNotice}</span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-3.5 py-3 text-xs text-[var(--qiandu-danger-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-5">
        <div className="flex items-center gap-2">
          <Download
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-base font-semibold">
            开放格式迁出（Obsidian Markdown / JSON）
          </h2>
        </div>
        <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
          每本书都会将「我的本书收获清单」置于文档顶部，保留裁切区域图片的相对链接，并随包附带结构化{' '}
          <code className="rounded bg-[var(--qiandu-wash)] px-1 py-0.5 font-mono text-[11px]">
            library.json
          </code>
          ，解压后即可直接放入任意 Obsidian 仓库。
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={onDownloadLibrary}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          {pendingAction === 'library-export' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          导出全库 Obsidian 笔记包（.zip）
        </button>
      </section>

      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-5">
        <div className="flex items-center gap-2">
          <Archive
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-base font-semibold">
            创建完整备份快照（在线无损 VACUUM INTO）
          </h2>
        </div>
        <label className="flex cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-[var(--qiandu-ink)]">
          <input
            type="checkbox"
            checked={includeBooks}
            disabled={busy}
            onChange={(e) => onIncludeBooksChange(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 rounded accent-[var(--qiandu-accent)]"
          />
          <span>
            同时打包已导入的 PDF / EPUB 原书文件（体积较大，适合跨电脑整机迁移）
          </span>
        </label>
        <div className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3.5 text-xs leading-relaxed text-[var(--qiandu-warn-text)]">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            为保护你的凭据安全，备份包物理排除{' '}
            <code className="rounded bg-black/5 px-1 py-0.5 font-mono text-[11px]">
              secrets/
            </code>{' '}
            主密钥与本地 TLS 私钥；跨电脑恢复后，仅需重新填写一次模型接入点 API
            Key 即可继续使用 AI 功能。
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onCreateBackup}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
        >
          {pendingAction === 'create-backup' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Archive className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          立即生成并下载备份包
        </button>
      </section>

      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-5">
        <div className="flex items-center gap-2">
          <DatabaseBackup
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-base font-semibold">
            从备份包在线热恢复
          </h2>
        </div>
        <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
          选择之前导出的潜读备份压缩包（.zip）。确认后系统会校验完整性并原子替换数据；若校验失败或版本不兼容，会自动回滚。
        </p>

        <label
          className={`inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-4 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition ${
            busy
              ? 'cursor-not-allowed opacity-50'
              : 'cursor-pointer hover:bg-[var(--qiandu-wash)]'
          }`}
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          选择备份包（.zip）
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            disabled={busy}
            className="sr-only"
            onChange={(e) => onSelectRestoreFile(e.target.files?.[0] ?? null)}
          />
        </label>

        {(pendingAction === 'restore' || restoreStatusMessage) && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3.5 py-3 text-xs text-[var(--qiandu-ink)]"
          >
            {pendingAction === 'restore' && (
              <Loader2
                className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-[var(--qiandu-sage)]"
                aria-hidden="true"
              />
            )}
            <div className="space-y-0.5">
              <p className="font-medium">
                {restoreStatusMessage ?? '正在执行数据备份热恢复，请稍候…'}
              </p>
              {restoreStep && (
                <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                  当前步骤：{restoreStep}
                </p>
              )}
            </div>
          </div>
        )}

        {restoreSummary && (
          <div
            role="status"
            className="space-y-3 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-4 text-xs text-[var(--qiandu-ok-text)]"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="font-medium">
                  {formatRestoreSummary(restoreSummary)}
                </p>
                {restoreSummary.preservedLocalBooksCount > 0 && (
                  <p>
                    已保留本机 {restoreSummary.preservedLocalBooksCount}{' '}
                    本原书文件。
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={onReturnToBookshelf}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-surface)] px-3.5 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              返回书架并刷新状态
            </button>
          </div>
        )}
      </section>

      <RestoreConfirmDialog
        file={dialogFile}
        busy={pendingAction === 'restore'}
        usePortal={useDialogPortal}
        onCancel={onCancelRestore}
        onConfirm={onConfirmRestore}
      />
    </div>
  );
}
