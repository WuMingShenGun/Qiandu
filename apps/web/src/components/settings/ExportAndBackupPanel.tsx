import {
  backupExportClient,
  type BackupExportClient,
} from '../../lib/backup-export-client.ts';
import {
  ExportAndBackupPanelView,
  formatRestoreSummary,
  type ExportAndBackupPanelViewProps,
} from './ExportAndBackupPanelView.tsx';
import { useExportAndBackupController } from './useExportAndBackupController.ts';

export {
  ExportAndBackupPanelView,
  formatRestoreSummary,
  type ExportAndBackupPanelViewProps,
};

interface ExportAndBackupPanelProps {
  readonly client?: BackupExportClient;
  readonly onRestoreCompleted?: () => void;
  readonly onReturnToBookshelf?: () => void;
}

export function ExportAndBackupPanel({
  client = backupExportClient,
  onRestoreCompleted,
  onReturnToBookshelf,
}: ExportAndBackupPanelProps) {
  const ctrl = useExportAndBackupController({
    client,
    onRestoreCompleted,
    onReturnToBookshelf,
  });

  return (
    <ExportAndBackupPanelView
      includeBooks={ctrl.includeBooks}
      onIncludeBooksChange={ctrl.setIncludeBooks}
      pendingAction={ctrl.pendingAction}
      dialogFile={
        ctrl.selectedFile
          ? { name: ctrl.selectedFile.name, size: ctrl.selectedFile.size }
          : null
      }
      restoreStep={ctrl.restoreStep}
      restoreStatusMessage={ctrl.restoreStatusMessage}
      restoreSummary={ctrl.restoreSummary}
      actionNotice={ctrl.actionNotice}
      errorMessage={ctrl.errorMessage}
      fileInputRef={ctrl.fileInputRef}
      onDownloadLibrary={() => void ctrl.handleDownloadLibrary()}
      onCreateBackup={() => void ctrl.handleCreateBackup()}
      onSelectRestoreFile={ctrl.handleSelectRestoreFile}
      onCancelRestore={ctrl.handleCancelRestore}
      onConfirmRestore={() => void ctrl.handleConfirmRestore()}
      onReturnToBookshelf={ctrl.handleReturnToBookshelf}
    />
  );
}
