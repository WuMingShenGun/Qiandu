import { useCallback, useEffect, useRef, useState } from 'react';
import type { RestoreBackupResponse } from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import {
  triggerBrowserDownload,
  type BackupExportClient,
} from '../../lib/backup-export-client.ts';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import type { ExportBackupPendingAction } from './ExportAndBackupPanelView.tsx';

const RESTORE_POLL_INTERVAL_MS = 700;

function resolveFriendlyError(error: unknown, fallback: string): string {
  if (error instanceof ApiClientError) {
    return error.userMessage;
  }
  return formatApiErrorMessage({
    rawMessage: error instanceof Error ? error.message : undefined,
    fallback,
  }).userMessage;
}

function isMaintenanceRestoring(error: unknown): boolean {
  return (
    error instanceof ApiClientError && error.code === 'MAINTENANCE_RESTORING'
  );
}

interface UseExportAndBackupControllerOptions {
  readonly client: BackupExportClient;
  readonly onRestoreCompleted?: () => void;
  readonly onReturnToBookshelf?: () => void;
}

export function useExportAndBackupController({
  client,
  onRestoreCompleted,
  onReturnToBookshelf,
}: UseExportAndBackupControllerOptions) {
  const [includeBooks, setIncludeBooks] = useState(false);
  const [pendingAction, setPendingAction] =
    useState<ExportBackupPendingAction>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [restoreStep, setRestoreStep] = useState<string | null>(null);
  const [restoreStatusMessage, setRestoreStatusMessage] = useState<
    string | null
  >(null);
  const [restoreSummary, setRestoreSummary] =
    useState<RestoreBackupResponse | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const actionControllerRef = useRef<AbortController | null>(null);
  const pollControllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollControllerRef.current?.abort();
    pollControllerRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
      actionControllerRef.current?.abort();
      actionControllerRef.current = null;
    };
  }, [stopPolling]);

  const resetFileInput = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  const handleDownloadLibrary = useCallback(async () => {
    setErrorMessage(null);
    setActionNotice(null);
    setPendingAction('library-export');
    const controller = new AbortController();
    actionControllerRef.current = controller;
    try {
      const bundle = await client.downloadLibraryBundle(controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      triggerBrowserDownload(bundle.bytes, bundle.filename, bundle.contentType);
      setActionNotice(`已生成并开始下载 ${bundle.filename}`);
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setErrorMessage(resolveFriendlyError(error, '导出全库笔记包失败'));
    } finally {
      if (mountedRef.current && actionControllerRef.current === controller) {
        actionControllerRef.current = null;
        setPendingAction(null);
      }
    }
  }, [client]);

  const handleCreateBackup = useCallback(async () => {
    setErrorMessage(null);
    setActionNotice(null);
    setPendingAction('create-backup');
    const controller = new AbortController();
    actionControllerRef.current = controller;
    try {
      const backup = await client.createBackup(
        { includeBooks },
        controller.signal,
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      triggerBrowserDownload(backup.bytes, backup.filename, 'application/zip');
      const versionLabel =
        backup.schemaVersion !== null
          ? `（Schema v${backup.schemaVersion}）`
          : '';
      setActionNotice(`已生成并开始下载 ${backup.filename}${versionLabel}`);
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setErrorMessage(resolveFriendlyError(error, '创建备份快照失败'));
    } finally {
      if (mountedRef.current && actionControllerRef.current === controller) {
        actionControllerRef.current = null;
        setPendingAction(null);
      }
    }
  }, [client, includeBooks]);

  const handleSelectRestoreFile = useCallback((file: File | null) => {
    if (!file) return;
    setErrorMessage(null);
    setActionNotice(null);
    setRestoreSummary(null);
    setSelectedFile(file);
  }, []);

  const handleCancelRestore = useCallback(() => {
    setSelectedFile(null);
    resetFileInput();
  }, [resetFileInput]);

  const handleConfirmRestore = useCallback(async () => {
    const fileToRestore = selectedFile;
    if (!fileToRestore) return;

    const maintenanceCopy = formatApiErrorMessage({
      code: 'MAINTENANCE_RESTORING',
    }).userMessage;

    setSelectedFile(null);
    resetFileInput();
    setErrorMessage(null);
    setActionNotice(null);
    setRestoreSummary(null);
    setRestoreStep(null);
    setRestoreStatusMessage('正在上传并校验备份包，请稍候…');
    setPendingAction('restore');

    const pollOnce = () => {
      pollControllerRef.current?.abort();
      const pollCtrl = new AbortController();
      pollControllerRef.current = pollCtrl;
      void client
        .getRestoreStatus(pollCtrl.signal)
        .then((status) => {
          if (!mountedRef.current || pollCtrl.signal.aborted) return;
          if (status.isRestoring) {
            setRestoreStatusMessage(maintenanceCopy);
            if (status.currentStep) {
              setRestoreStep(status.currentStep);
            }
          }
        })
        .catch((pollErr: unknown) => {
          if (!mountedRef.current || pollCtrl.signal.aborted) return;
          if (isMaintenanceRestoring(pollErr)) {
            setRestoreStatusMessage(maintenanceCopy);
          }
        });
    };

    pollTimerRef.current = window.setInterval(
      pollOnce,
      RESTORE_POLL_INTERVAL_MS,
    );

    const controller = new AbortController();
    actionControllerRef.current = controller;
    try {
      const result = await client.restoreBackup(
        fileToRestore,
        controller.signal,
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      stopPolling();
      setRestoreStep(null);
      setRestoreStatusMessage(null);
      setRestoreSummary(result);
      capabilitiesClient.invalidate();
      onRestoreCompleted?.();
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      stopPolling();
      setRestoreStep(null);
      if (isMaintenanceRestoring(error)) {
        setRestoreStatusMessage(null);
        setActionNotice(maintenanceCopy);
      } else {
        setRestoreStatusMessage(null);
        setErrorMessage(
          resolveFriendlyError(error, '备份恢复失败，请检查备份包后重试'),
        );
      }
    } finally {
      if (mountedRef.current && actionControllerRef.current === controller) {
        actionControllerRef.current = null;
        setPendingAction(null);
      }
    }
  }, [client, onRestoreCompleted, resetFileInput, selectedFile, stopPolling]);

  const handleReturnToBookshelf = useCallback(() => {
    if (onReturnToBookshelf) {
      onReturnToBookshelf();
      return;
    }
    window.location.hash = '#/';
  }, [onReturnToBookshelf]);

  return {
    includeBooks,
    setIncludeBooks,
    pendingAction,
    selectedFile,
    restoreStep,
    restoreStatusMessage,
    restoreSummary,
    actionNotice,
    errorMessage,
    fileInputRef,
    handleDownloadLibrary,
    handleCreateBackup,
    handleSelectRestoreFile,
    handleCancelRestore,
    handleConfirmRestore,
    handleReturnToBookshelf,
  };
}
