import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApiErrorCode,
  BackupManifest,
  BackupManifestFile,
  Clock,
  ErrorCategory,
  RestoreBackupResponse,
  RestoreLastResult,
  RestoreStatusResponse,
} from '@qiandu/shared';
import type { QianduDatabase } from '../db/database.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  BackupArchiveError,
  extractBackupZipSafe,
  isForbiddenBackupPath,
  isSecretsBackupPath,
  sha256FileHex,
  writeBackupZipFile,
  type BackupZipSourceEntry,
} from './backup-zip.ts';

const SQLITE_TRIPLE_FILES = [
  'qiandu.sqlite',
  'qiandu.sqlite-wal',
  'qiandu.sqlite-shm',
] as const;

export class BackupRestoreError extends Error {
  readonly statusCode: 400 | 409 | 422 | 500 | 503;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;

  constructor(params: {
    readonly statusCode: 400 | 409 | 422 | 500 | 503;
    readonly code: ApiErrorCode;
    readonly category?: ErrorCategory;
    readonly message: string;
    readonly retryable?: boolean;
  }) {
    super(params.message);
    this.name = 'BackupRestoreError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.category = params.category ?? 'network';
    this.retryable = params.retryable ?? false;
  }
}

export interface BackupRestoreTestHooks {
  readonly faultInjectionStep?: 3 | 4 | 5;
  readonly onBarrierHeld?: () => Promise<void> | void;
  readonly onBeforeSwapAssertion?: (dbDir: string) => void;
}

interface BackupRuntimeAdapter {
  getDataDir(): DataDirLayout | null;
  getDatabase(): QianduDatabase | null;
  quiesceAndDrain(): Promise<void>;
  closeDatabase(): void;
  openAndMigrateDatabase(): QianduDatabase;
  mountServices(openedDb: QianduDatabase): void;
  resumeAfterFailedRestore(restoredDb: QianduDatabase): void;
}

interface BackupRestoreServiceOptions {
  readonly appVersion: string;
  readonly latestSchemaVersion: number;
  readonly clock: Clock;
  readonly runtime: BackupRuntimeAdapter;
  readonly testHooks?: BackupRestoreTestHooks;
}

interface CreatedBackupArtifact {
  readonly filePath: string;
  readonly fileName: string;
  readonly schemaVersion: number;
  readonly cleanup: () => void;
}

function formatBackupStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return [
    String(date.getUTCFullYear()),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    'T',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    'Z',
  ].join('');
}

function collectZoneFiles(
  dataDir: DataDirLayout,
  zone: 'derived' | 'books',
): BackupZipSourceEntry[] {
  const rootPath = dataDir.resolveRelative(zone).absolutePath;
  if (!existsSync(rootPath)) {
    return [];
  }
  const results: BackupZipSourceEntry[] = [];

  function walk(currentAbs: string, currentRel: string): void {
    const entries = readdirSync(currentAbs).sort();
    for (const name of entries) {
      const childRel = `${currentRel}/${name}`;
      if (isSecretsBackupPath(childRel) || isForbiddenBackupPath(childRel)) {
        continue;
      }
      const childAbs = join(currentAbs, name);
      const stat = lstatSync(childAbs);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(childAbs, childRel);
      } else if (stat.isFile()) {
        results.push({
          zipPath: childRel,
          absoluteSourcePath: childAbs,
        });
      }
    }
  }

  walk(rootPath, zone);
  return results;
}

function verifyManifestStructure(raw: unknown): BackupManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json must be a JSON object.',
    });
  }
  const obj = raw as Record<string, unknown>;
  if (obj.formatVer !== 1) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported backup formatVer: ${String(obj.formatVer)}.`,
    });
  }
  if (typeof obj.appVersion !== 'string' || obj.appVersion.length === 0) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json is missing a valid appVersion.',
    });
  }
  if (
    typeof obj.schemaVersion !== 'number' ||
    !Number.isInteger(obj.schemaVersion) ||
    obj.schemaVersion < 1
  ) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json is missing a valid schemaVersion.',
    });
  }
  if (typeof obj.createdAt !== 'string' || obj.createdAt.length === 0) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json is missing a valid createdAt.',
    });
  }
  if (typeof obj.includeBooks !== 'boolean') {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json is missing boolean includeBooks.',
    });
  }
  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup manifest.json must list backup files.',
    });
  }

  const files: BackupManifestFile[] = [];
  const seen = new Set<string>();
  for (const item of obj.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BackupRestoreError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid file record in backup manifest.json.',
      });
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.path !== 'string' ||
      rec.path.length === 0 ||
      typeof rec.sizeBytes !== 'number' ||
      !Number.isInteger(rec.sizeBytes) ||
      rec.sizeBytes < 0 ||
      typeof rec.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(rec.sha256)
    ) {
      throw new BackupRestoreError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid file metadata in backup manifest.json.',
      });
    }
    if (isSecretsBackupPath(rec.path) || isForbiddenBackupPath(rec.path)) {
      throw new BackupRestoreError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Forbidden path listed in backup manifest: "${rec.path}".`,
      });
    }
    if (seen.has(rec.path)) {
      throw new BackupRestoreError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Duplicate path listed in backup manifest: "${rec.path}".`,
      });
    }
    seen.add(rec.path);
    files.push({
      path: rec.path,
      sizeBytes: rec.sizeBytes,
      sha256: rec.sha256.toLowerCase(),
    });
  }

  if (!seen.has('qiandu.sqlite')) {
    throw new BackupRestoreError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Backup archive is missing qiandu.sqlite.',
    });
  }

  return {
    formatVer: 1,
    appVersion: obj.appVersion,
    schemaVersion: obj.schemaVersion,
    createdAt: obj.createdAt,
    includeBooks: obj.includeBooks,
    files,
  };
}

function assertIntegrityOk(db: DatabaseSync, label: string): void {
  const rows = db.prepare('PRAGMA integrity_check').all() as Array<{
    integrity_check?: string;
  }>;
  if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
    throw new BackupRestoreError({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: `${label} failed SQLite integrity_check.`,
    });
  }
}

function assertForeignKeysOk(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA foreign_key_check').all();
  if (rows.length > 0) {
    throw new BackupRestoreError({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: `Restored database failed foreign_key_check (${rows.length} violation(s)).`,
    });
  }
}

function readLocalBookCount(db: DatabaseSync): number {
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS cnt FROM books WHERE deleted_at IS NULL')
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  } catch {
    return 0;
  }
}

function assertNoSqliteTripleFiles(dbDir: string): void {
  const entries = readdirSync(dbDir);
  const remaining = SQLITE_TRIPLE_FILES.filter((name) =>
    entries.includes(name),
  );
  if (remaining.length > 0) {
    throw new Error(
      `CRITICAL_WAL_RESIDUAL: Target db directory still contains ${remaining.join(', ')} before snapshot swap.`,
    );
  }
}

function removeIfExists(targetPath: string): void {
  if (existsSync(targetPath)) {
    rmSync(targetPath, { recursive: true, force: true });
  }
}

export function createBackupRestoreService(
  options: BackupRestoreServiceOptions,
) {
  let isRestoring = false;
  let currentStep: string | null = null;
  let lastResult: RestoreLastResult | null = null;

  function getStatus(): RestoreStatusResponse {
    return {
      isRestoring,
      currentStep,
      lastResult,
    };
  }

  function createBackup(input?: {
    includeBooks?: boolean;
  }): CreatedBackupArtifact {
    if (isRestoring) {
      throw new BackupRestoreError({
        statusCode: 503,
        code: 'MAINTENANCE_RESTORING',
        message: '正在执行数据备份热恢复，请稍候几秒再试',
        retryable: true,
      });
    }
    const dataDir = options.runtime.getDataDir();
    const database = options.runtime.getDatabase();
    if (!dataDir || !database) {
      throw new BackupRestoreError({
        statusCode: 503,
        code: 'INTERNAL_ERROR',
        message: 'Server is not initialized.',
        retryable: true,
      });
    }

    const includeBooks = input?.includeBooks === true;
    const dbDir = dataDir.resolveRelative('db').absolutePath;
    const workDir = mkdtempSync(join(dbDir, '.backup-work-'));
    const cleanup = () => {
      removeIfExists(workDir);
    };

    try {
      const snapshotPath = join(workDir, 'qiandu.sqlite');
      database.db.prepare('VACUUM INTO ?').run(snapshotPath);

      const snapshotBytes = readFileSync(snapshotPath);
      const manifestFiles: BackupManifestFile[] = [
        {
          path: 'qiandu.sqlite',
          sizeBytes: snapshotBytes.byteLength,
          sha256: sha256FileHex(snapshotBytes),
        },
      ];
      const zipEntries: BackupZipSourceEntry[] = [
        {
          zipPath: 'qiandu.sqlite',
          content: snapshotBytes,
        },
      ];

      const derivedEntries = collectZoneFiles(dataDir, 'derived');
      const bookEntries = includeBooks
        ? collectZoneFiles(dataDir, 'books')
        : [];
      for (const entry of [...derivedEntries, ...bookEntries]) {
        if (isSecretsBackupPath(entry.zipPath)) {
          throw new Error(
            `CRITICAL_SECURITY_ABORT: Refusing to package secrets/ file "${entry.zipPath}".`,
          );
        }
        const bytes = readFileSync(entry.absoluteSourcePath!);
        manifestFiles.push({
          path: entry.zipPath,
          sizeBytes: bytes.byteLength,
          sha256: sha256FileHex(bytes),
        });
        zipEntries.push({
          zipPath: entry.zipPath,
          content: bytes,
        });
      }

      const manifest: BackupManifest = {
        formatVer: 1,
        appVersion: options.appVersion,
        schemaVersion: options.latestSchemaVersion,
        createdAt: options.clock.toIsoString(),
        includeBooks,
        files: manifestFiles,
      };
      const manifestBytes = Buffer.from(
        JSON.stringify(manifest, null, 2),
        'utf8',
      );
      zipEntries.unshift({
        zipPath: 'manifest.json',
        content: manifestBytes,
      });

      const stamp = formatBackupStamp(options.clock.now());
      const fileName = `qiandu-backup-${stamp}.zip`;
      const zipPath = join(workDir, fileName);
      writeBackupZipFile(zipPath, zipEntries);

      return {
        filePath: zipPath,
        fileName,
        schemaVersion: options.latestSchemaVersion,
        cleanup,
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  async function restoreBackup(
    zipBytes: Uint8Array,
    perCallHooks?: BackupRestoreTestHooks,
  ): Promise<RestoreBackupResponse> {
    if (isRestoring) {
      throw new BackupRestoreError({
        statusCode: 503,
        code: 'MAINTENANCE_RESTORING',
        message: '正在执行数据备份热恢复，请稍候几秒再试',
        retryable: true,
      });
    }
    const dataDir = options.runtime.getDataDir();
    const liveDb = options.runtime.getDatabase();
    if (!dataDir || !liveDb) {
      throw new BackupRestoreError({
        statusCode: 503,
        code: 'INTERNAL_ERROR',
        message: 'Server is not initialized.',
        retryable: true,
      });
    }

    const hooks = perCallHooks ?? options.testHooks;
    const dbDir = dataDir.resolveRelative('db').absolutePath;
    const stagingId = randomUUID().slice(0, 8);
    const stagingDir = join(dbDir, `.restore-staging-${stagingId}`);

    // ---- Step 1: Pre-flight validation (BEFORE entering MaintenanceBarrier) ----
    let manifest: BackupManifest;
    let snapshotVersion: number;
    try {
      mkdirSync(stagingDir, { recursive: true });
      const extractedPaths = extractBackupZipSafe(zipBytes, stagingDir);
      const extractedSet = new Set(extractedPaths);
      if (!extractedSet.has('manifest.json')) {
        throw new BackupRestoreError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Backup archive is missing manifest.json.',
        });
      }

      let rawManifest: unknown;
      try {
        rawManifest = JSON.parse(
          readFileSync(join(stagingDir, 'manifest.json'), 'utf8'),
        );
      } catch {
        throw new BackupRestoreError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Backup manifest.json is not valid JSON.',
        });
      }
      manifest = verifyManifestStructure(rawManifest);

      const expectedSet = new Set(['manifest.json']);
      for (const file of manifest.files) {
        expectedSet.add(file.path);
        const filePath = join(stagingDir, file.path);
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
          throw new BackupRestoreError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: `Backup archive is missing listed file "${file.path}".`,
          });
        }
        const bytes = readFileSync(filePath);
        if (bytes.byteLength !== file.sizeBytes) {
          throw new BackupRestoreError({
            statusCode: 422,
            code: 'VALIDATION_ERROR',
            message: `Backup file size mismatch for "${file.path}".`,
          });
        }
        const actualSha = sha256FileHex(bytes);
        if (actualSha !== file.sha256) {
          throw new BackupRestoreError({
            statusCode: 422,
            code: 'VALIDATION_ERROR',
            message: `Backup SHA-256 checksum mismatch for "${file.path}".`,
          });
        }
      }

      for (const extracted of extractedPaths) {
        if (!expectedSet.has(extracted)) {
          throw new BackupRestoreError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: `Backup archive contains unlisted file "${extracted}".`,
          });
        }
      }

      const stagingDbPath = join(stagingDir, 'qiandu.sqlite');
      let preflightDb: DatabaseSync | null = null;
      try {
        preflightDb = new DatabaseSync(stagingDbPath, { readOnly: true });
        assertIntegrityOk(preflightDb, 'Backup snapshot');
        const versionRow = preflightDb.prepare('PRAGMA user_version').get() as
          { user_version?: number } | undefined;
        snapshotVersion = Number(versionRow?.user_version ?? 0);
      } catch (error) {
        if (error instanceof BackupRestoreError) {
          throw error;
        }
        throw new BackupRestoreError({
          statusCode: 422,
          code: 'VALIDATION_ERROR',
          message: `Backup snapshot could not be opened or verified: ${error instanceof Error ? error.message : String(error)}`,
        });
      } finally {
        preflightDb?.close();
      }

      if (!Number.isInteger(snapshotVersion) || snapshotVersion < 1) {
        throw new BackupRestoreError({
          statusCode: 422,
          code: 'VALIDATION_ERROR',
          message: `Invalid backup schema user_version: ${String(snapshotVersion)}.`,
        });
      }
      if (snapshotVersion > options.latestSchemaVersion) {
        throw new BackupRestoreError({
          statusCode: 422,
          code: 'BACKUP_NEWER_THAN_APP',
          message: `Backup schema version ${snapshotVersion} is newer than supported app schema version ${options.latestSchemaVersion}.`,
        });
      }
    } catch (error) {
      removeIfExists(stagingDir);
      if (error instanceof BackupArchiveError) {
        throw new BackupRestoreError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: error.message,
        });
      }
      throw error;
    }

    // ---- Step 2: Enter global MaintenanceBarrier, drain & close DB ----
    isRestoring = true;
    currentStep = 'entering_barrier';

    const previousSchemaVersion = liveDb.schemaVersion;
    const preservedLocalBooksBefore = manifest.includeBooks
      ? 0
      : readLocalBookCount(liveDb.db);

    const rollbackDir = join(
      dbDir,
      `rollback-${formatBackupStamp(options.clock.now())}-${stagingId}`,
    );
    const rollbackDbDir = join(rollbackDir, 'db');
    const derivedPath = dataDir.resolveRelative('derived').absolutePath;
    const booksPath = dataDir.resolveRelative('books').absolutePath;
    const movedDbFiles: string[] = [];
    let movedDerived = false;
    let movedBooks = false;

    let servicesQuiesced = false;
    let dbClosed = false;
    let reopenedDb: QianduDatabase | null = null;

    try {
      if (hooks?.onBarrierHeld) {
        await hooks.onBarrierHeld();
      }
      servicesQuiesced = true;
      await options.runtime.quiesceAndDrain();
      options.runtime.closeDatabase();
      dbClosed = true;

      // ---- Step 3: Move live sqlite + -wal + -shm into rollback dir + ZERO residual assertion ----
      currentStep = 'moving_to_rollback';
      mkdirSync(rollbackDbDir, { recursive: true });

      for (const fileName of SQLITE_TRIPLE_FILES) {
        const src = join(dbDir, fileName);
        if (existsSync(src)) {
          renameSync(src, join(rollbackDbDir, fileName));
          movedDbFiles.push(fileName);
        }
      }

      if (existsSync(derivedPath)) {
        renameSync(derivedPath, join(rollbackDir, 'derived'));
        movedDerived = true;
      }

      if (manifest.includeBooks && existsSync(booksPath)) {
        renameSync(booksPath, join(rollbackDir, 'books'));
        movedBooks = true;
      }

      hooks?.onBeforeSwapAssertion?.(dbDir);
      assertNoSqliteTripleFiles(dbDir);

      if (hooks?.faultInjectionStep === 3) {
        throw new Error('FAULT_INJECTION_STEP_3');
      }

      // ---- Step 4: Swap snapshot in, reopen & auto delta-migrate ----
      currentStep = 'swapping_and_migrating';
      if (hooks?.faultInjectionStep === 4) {
        throw new Error('FAULT_INJECTION_STEP_4');
      }

      renameSync(
        join(stagingDir, 'qiandu.sqlite'),
        join(dbDir, 'qiandu.sqlite'),
      );

      const stagedDerived = join(stagingDir, 'derived');
      if (existsSync(stagedDerived)) {
        renameSync(stagedDerived, derivedPath);
      } else {
        mkdirSync(derivedPath, { recursive: true });
      }

      if (manifest.includeBooks) {
        const stagedBooks = join(stagingDir, 'books');
        if (existsSync(stagedBooks)) {
          renameSync(stagedBooks, booksPath);
        } else {
          mkdirSync(booksPath, { recursive: true });
        }
      }

      reopenedDb = options.runtime.openAndMigrateDatabase();

      // ---- Step 5: Post-restore verification ----
      currentStep = 'post_restore_check';
      if (hooks?.faultInjectionStep === 5) {
        throw new Error('FAULT_INJECTION_STEP_5');
      }

      assertIntegrityOk(reopenedDb.db, 'Restored database');
      assertForeignKeysOk(reopenedDb.db);

      // ---- Step 7: Commit hot-swap, remount services & release barrier ----
      currentStep = 'committing';
      options.runtime.mountServices(reopenedDb);

      const summary: RestoreBackupResponse = {
        previousSchemaVersion,
        restoredSnapshotVersion: snapshotVersion,
        finalSchemaVersion: reopenedDb.schemaVersion,
        migratedFromOldSchema: snapshotVersion < reopenedDb.schemaVersion,
        preservedLocalBooksCount: preservedLocalBooksBefore,
      };
      lastResult = {
        ok: true,
        at: options.clock.toIsoString(),
        summary,
      };
      isRestoring = false;
      currentStep = null;

      removeIfExists(stagingDir);
      removeIfExists(rollbackDir);
      return summary;
    } catch (error) {
      // ---- Step 6: Atomic rollback preserving original 3 files (incl. un-checkpointed -wal) ----
      currentStep = 'rollback';
      if (reopenedDb !== null) {
        try {
          reopenedDb.close();
        } catch {
          // Best-effort close of partially restored handle.
        }
      }

      if (dbClosed) {
        // Delete any partially written qiandu.sqlite / -wal / -shm.
        for (const fileName of SQLITE_TRIPLE_FILES) {
          removeIfExists(join(dbDir, fileName));
        }
        // Restore original sqlite / -wal / -shm triple.
        for (const fileName of movedDbFiles) {
          const backupFile = join(rollbackDbDir, fileName);
          if (existsSync(backupFile)) {
            renameSync(backupFile, join(dbDir, fileName));
          }
        }

        if (movedDerived) {
          removeIfExists(derivedPath);
          const backupDerived = join(rollbackDir, 'derived');
          if (existsSync(backupDerived)) {
            renameSync(backupDerived, derivedPath);
          }
        }

        if (movedBooks) {
          removeIfExists(booksPath);
          const backupBooks = join(rollbackDir, 'books');
          if (existsSync(backupBooks)) {
            renameSync(backupBooks, booksPath);
          }
        }

        // Reopen original database & remount services (reinstalling TEMP FTS triggers).
        let originalDb: QianduDatabase | null = null;
        try {
          originalDb = options.runtime.openAndMigrateDatabase();
          options.runtime.resumeAfterFailedRestore(originalDb);
        } catch (rollbackOpenError) {
          if (originalDb !== null) {
            try {
              originalDb.close();
            } catch {
              // Best-effort close on double failure.
            }
          }
          const message = `Restore failed AND rollback reopen failed: ${rollbackOpenError instanceof Error ? rollbackOpenError.message : String(rollbackOpenError)}`;
          lastResult = {
            ok: false,
            at: options.clock.toIsoString(),
            errorCode: 'INTERNAL_ERROR',
            errorMessage: message,
          };
          isRestoring = false;
          currentStep = null;
          removeIfExists(stagingDir);
          throw new BackupRestoreError({
            statusCode: 500,
            code: 'INTERNAL_ERROR',
            message,
          });
        }
      } else if (servicesQuiesced) {
        try {
          options.runtime.resumeAfterFailedRestore(liveDb);
        } catch (resumeError) {
          const message = `Restore failed during quiesce AND service resume failed: ${resumeError instanceof Error ? resumeError.message : String(resumeError)}`;
          lastResult = {
            ok: false,
            at: options.clock.toIsoString(),
            errorCode: 'INTERNAL_ERROR',
            errorMessage: message,
          };
          isRestoring = false;
          currentStep = null;
          removeIfExists(stagingDir);
          removeIfExists(rollbackDir);
          throw new BackupRestoreError({
            statusCode: 500,
            code: 'INTERNAL_ERROR',
            message,
          });
        }
      }

      const errorCode =
        error instanceof BackupRestoreError ? error.code : 'INTERNAL_ERROR';
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      lastResult = {
        ok: false,
        at: options.clock.toIsoString(),
        errorCode,
        errorMessage,
      };
      isRestoring = false;
      currentStep = null;
      removeIfExists(stagingDir);
      removeIfExists(rollbackDir);

      if (error instanceof BackupRestoreError) {
        throw error;
      }
      throw new BackupRestoreError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: `Backup restore failed and original database was rolled back: ${errorMessage}`,
      });
    }
  }

  return {
    getStatus,
    createBackup,
    restoreBackup,
  };
}

export type BackupRestoreService = ReturnType<
  typeof createBackupRestoreService
>;
