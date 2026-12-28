import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { BookExportActions } from '../book-detail/BookExportActions.tsx';
import {
  ExportAndBackupPanelView,
  formatRestoreSummary,
  type ExportAndBackupPanelViewProps,
} from './ExportAndBackupPanel.tsx';
import { formatArchiveSize } from './RestoreConfirmDialog.tsx';
import { SettingsSectionNav } from './SettingsSectionNav.tsx';

const noop = () => undefined;

function renderPanel(overrides: Partial<ExportAndBackupPanelViewProps> = {}) {
  return renderToStaticMarkup(
    createElement(ExportAndBackupPanelView, {
      includeBooks: false,
      onIncludeBooksChange: noop,
      pendingAction: null,
      dialogFile: null,
      restoreStep: null,
      restoreStatusMessage: null,
      restoreSummary: null,
      actionNotice: null,
      errorMessage: null,
      useDialogPortal: false,
      onDownloadLibrary: noop,
      onCreateBackup: noop,
      onSelectRestoreFile: noop,
      onCancelRestore: noop,
      onConfirmRestore: noop,
      onReturnToBookshelf: noop,
      ...overrides,
    }),
  );
}

describe('ExportAndBackupPanel', () => {
  it('renders all three sections, default unchecked includeBooks checkbox, and honest secrets exclusion notice', () => {
    const html = renderPanel();

    expect(html).toContain('开放格式迁出（Obsidian Markdown / JSON）');
    expect(html).toContain('导出全库 Obsidian 笔记包（.zip）');
    expect(html).toContain('我的本书收获清单');
    expect(html).toContain('library.json');

    expect(html).toContain('创建完整备份快照（在线无损 VACUUM INTO）');
    expect(html).toContain(
      '同时打包已导入的 PDF / EPUB 原书文件（体积较大，适合跨电脑整机迁移）',
    );
    expect(html).toContain('type="checkbox"');
    expect(html).not.toContain('checked=""');
    expect(html).toContain('secrets/');
    expect(html).toContain('主密钥与本地 TLS 私钥');
    expect(html).toContain('重新填写一次模型接入点 API');
    expect(html).toContain('立即生成并下载备份包');

    expect(html).toContain('从备份包在线热恢复');
    expect(html).toContain('accept=".zip,application/zip"');
    expect(html).not.toContain('data-restore-confirm-dialog="true"');
  });

  it('renders Radix confirmation dialog with file metadata, atomic-replace + auto-rollback warning, and action buttons', () => {
    const html = renderPanel({
      dialogFile: {
        name: 'qiandu-backup-2026-12-28.zip',
        size: 2 * 1024 * 1024 + 512 * 1024,
      },
    });

    expect(html).toContain('data-restore-confirm-dialog="true"');
    expect(html).toContain('qiandu-backup-2026-12-28.zip');
    expect(html).toContain('2.50 MB');
    expect(html).toContain(
      '恢复将原子替换当前数据库中的所有书籍进度与笔记；若备份包损坏或版本不兼容，系统会自动回滚确保当前数据不丢失。',
    );
    expect(html).toContain('确认开始恢复');
    expect(html).toContain('取消');
  });

  it('renders calm progress state during restore without error alert styling', () => {
    const maintenanceText = formatApiErrorMessage({
      code: 'MAINTENANCE_RESTORING',
    }).userMessage;
    const html = renderPanel({
      pendingAction: 'restore',
      restoreStatusMessage: maintenanceText,
      restoreStep: 'swapping_database',
    });

    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain(maintenanceText);
    expect(html).toContain('swapping_database');
  });

  it('formats restore success summaries for migrated and same-schema snapshots', () => {
    const migrated = formatRestoreSummary({
      previousSchemaVersion: 14,
      restoredSnapshotVersion: 12,
      finalSchemaVersion: 14,
      migratedFromOldSchema: true,
      preservedLocalBooksCount: 3,
    });
    expect(migrated).toBe('已从 Schema v12 备份恢复并自动升级至 v14');

    const sameSchema = formatRestoreSummary({
      previousSchemaVersion: 14,
      restoredSnapshotVersion: 14,
      finalSchemaVersion: 14,
      migratedFromOldSchema: false,
      preservedLocalBooksCount: 0,
    });
    expect(sameSchema).toBe('已从 Schema v14 备份完成热恢复');

    const html = renderPanel({
      restoreSummary: {
        previousSchemaVersion: 14,
        restoredSnapshotVersion: 12,
        finalSchemaVersion: 14,
        migratedFromOldSchema: true,
        preservedLocalBooksCount: 2,
      },
    });
    expect(html).toContain(migrated);
    expect(html).toContain('已保留本机 2 本原书文件');
    expect(html).toContain('返回书架并刷新状态');
  });

  it('maps BACKUP_NEWER_THAN_APP and MAINTENANCE_RESTORING to expected Chinese messages', () => {
    expect(
      formatApiErrorMessage({ code: 'BACKUP_NEWER_THAN_APP', status: 422 })
        .userMessage,
    ).toBe('该备份来自更高版本的潜读，请先升级程序后再恢复');
    expect(
      formatApiErrorMessage({ code: 'MAINTENANCE_RESTORING', status: 503 })
        .userMessage,
    ).toBe('正在执行数据备份热恢复，请稍候几秒再试');
  });

  it('formats archive sizes cleanly', () => {
    expect(formatArchiveSize(512)).toBe('512 B');
    expect(formatArchiveSize(1536)).toBe('1.5 KB');
    expect(formatArchiveSize(3 * 1024 * 1024)).toBe('3.00 MB');
  });

  it('highlights the backup section in SettingsSectionNav', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsSectionNav, { active: 'backup' }),
    );
    expect(html).toContain('href="#/settings/backup"');
    expect(html).toContain('导出与备份');
    expect(html).toMatch(/href="#\/settings\/backup"[^>]*aria-current="page"/);
  });

  it('renders book quick export actions enabled online and disabled with helper text offline', () => {
    const onlineHtml = renderToStaticMarkup(
      createElement(BookExportActions, { bookId: 'book-1', offline: false }),
    );
    expect(onlineHtml).toContain('导出 Obsidian 笔记');
    expect(onlineHtml).toContain('导出 JSON');
    expect(onlineHtml).not.toContain('disabled=""');
    expect(onlineHtml).not.toContain('导出需要连接服务端');

    const offlineHtml = renderToStaticMarkup(
      createElement(BookExportActions, { bookId: 'book-1', offline: true }),
    );
    expect(offlineHtml).toContain('导出 Obsidian 笔记');
    expect(offlineHtml).toContain('导出 JSON');
    expect(offlineHtml).toContain('disabled=""');
    expect(offlineHtml).toContain('导出需要连接服务端');
  });
});
