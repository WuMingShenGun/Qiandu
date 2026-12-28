export const BACKUP_API_ROUTES = {
  createBackup: '/v1/backup/create',
  restoreBackup: '/v1/backup/restore',
  restoreStatus: '/v1/backup/restore/status',
} as const;

export interface CreateBackupRequest {
  includeBooks?: boolean;
}

export interface BackupManifestFile {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifest {
  formatVer: 1;
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  includeBooks: boolean;
  files: BackupManifestFile[];
}

export interface RestoreBackupResponse {
  previousSchemaVersion: number;
  restoredSnapshotVersion: number;
  finalSchemaVersion: number;
  migratedFromOldSchema: boolean;
  preservedLocalBooksCount: number;
}

export interface RestoreLastResult {
  ok: boolean;
  at: string;
  summary?: RestoreBackupResponse;
  errorCode?: string;
  errorMessage?: string;
}

export interface RestoreStatusResponse {
  isRestoring: boolean;
  currentStep: string | null;
  lastResult: RestoreLastResult | null;
}
