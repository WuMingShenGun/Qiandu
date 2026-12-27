import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Clock } from '@qiandu/shared';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { DEFAULT_MIGRATIONS, type DatabaseMigration } from './migrations.ts';

export type { DatabaseMigration };

export class DatabaseDowngradeError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `Refusing to start: database schema version ${databaseVersion} is newer than supported version ${supportedVersion}. Upgrade Qiandu or restore a compatible snapshot.`,
    );
    this.name = 'DatabaseDowngradeError';
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

interface OpenDatabaseOptions {
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
  readonly migrations?: readonly DatabaseMigration[];
  readonly dbFileName?: string;
  readonly hooks?: {
    beforeMigrations?(info: { fromVersion: number; toVersion: number }): void;
    afterMigrations?(info: { fromVersion: number; toVersion: number }): void;
  };
}

export interface QianduDatabase {
  readonly db: DatabaseSync;
  readonly schemaVersion: number;
  readonly dbRelativePath: string;
  readonly snapshotPaths: readonly string[];
  close(): void;
}

function validateMigrations(migrations: readonly DatabaseMigration[]): void {
  let previousVersion = 0;
  for (const migration of migrations) {
    if (
      !Number.isInteger(migration.version) ||
      migration.version <= previousVersion
    ) {
      throw new Error(
        `Migrations must use strictly increasing positive integer versions; invalid version ${migration.version} (${migration.name}).`,
      );
    }
    previousVersion = migration.version;
  }
}

function readCurrentSchemaVersion(db: DatabaseSync): number {
  const pragmaRow = db.prepare('PRAGMA user_version').get() as
    { user_version: number } | undefined;
  const userVersion = pragmaRow?.user_version ?? 0;

  const hasMigrationsTable = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();

  if (!hasMigrationsTable) {
    return userVersion;
  }

  const maxRow = db
    .prepare(
      'SELECT COALESCE(MAX(version), 0) AS max_version FROM schema_migrations',
    )
    .get() as { max_version: number } | undefined;

  return Math.max(userVersion, maxRow?.max_version ?? 0);
}

function formatCompactUtcTimestamp(date: Date): string {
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

function allocateSnapshotLocation(
  dataDir: DataDirLayout,
  fromVersion: number,
  toVersion: number,
  clock: Clock,
) {
  const snapshotsDir = dataDir.resolveRelative('db', 'snapshots');
  mkdirSync(snapshotsDir.absolutePath, { recursive: true });

  const stamp = formatCompactUtcTimestamp(clock.now());
  const baseName = `qiandu-v${fromVersion}-to-v${toVersion}-${stamp}`;

  let candidate = dataDir.resolveRelative(
    'db',
    'snapshots',
    `${baseName}.sqlite`,
  );
  let suffix = 1;
  while (existsSync(candidate.absolutePath)) {
    candidate = dataDir.resolveRelative(
      'db',
      'snapshots',
      `${baseName}-${suffix}.sqlite`,
    );
    suffix += 1;
  }

  return candidate;
}

export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    if (db.isTransaction) {
      db.exec('COMMIT;');
    }
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK;');
    }
    throw error;
  }
}

export function openDatabase(options: OpenDatabaseOptions): QianduDatabase {
  const migrations = options.migrations ?? DEFAULT_MIGRATIONS;
  validateMigrations(migrations);

  const targetVersion =
    migrations.length > 0 ? migrations[migrations.length - 1]!.version : 0;
  const dbFileName = options.dbFileName ?? 'qiandu.sqlite';
  const dbLocation = options.dataDir.resolveRelative('db', dbFileName);
  const existedBeforeOpen = existsSync(dbLocation.absolutePath);

  const db = new DatabaseSync(dbLocation.absolutePath, {
    timeout: 5000,
    enableForeignKeyConstraints: true,
  });

  try {
    let currentVersion = readCurrentSchemaVersion(db);
    if (currentVersion > targetVersion) {
      throw new DatabaseDowngradeError(currentVersion, targetVersion);
    }

    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');

    const pendingMigrations = migrations.filter(
      (migration) => migration.version > currentVersion,
    );

    const initialVersion = currentVersion;
    const snapshotPaths: string[] = [];

    if (pendingMigrations.length > 0 && options.hooks?.beforeMigrations) {
      try {
        options.hooks.beforeMigrations({
          fromVersion: initialVersion,
          toVersion: targetVersion,
        });
      } catch {
        // Lifecycle hooks must not abort migrations.
      }
    }

    if (existedBeforeOpen && pendingMigrations.length > 0) {
      const snapshotLocation = allocateSnapshotLocation(
        options.dataDir,
        currentVersion,
        targetVersion,
        options.clock,
      );
      db.prepare('VACUUM INTO ?').run(snapshotLocation.absolutePath);
      snapshotPaths.push(snapshotLocation.relativePath);
    }

    if (pendingMigrations.length > 0) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        ) STRICT;
      `);

      const insertMigration = db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      );
      const selectMigration = db.prepare(
        'SELECT version FROM schema_migrations WHERE version = ?',
      );

      const assertForeignKeysEnabled = (migration: DatabaseMigration): void => {
        const fkRow = db.prepare('PRAGMA foreign_keys').get() as
          { foreign_keys: number } | undefined;
        if (fkRow?.foreign_keys !== 1) {
          throw new Error(
            `CRITICAL_MIGRATION_ABORT: PRAGMA foreign_keys is ${String(fkRow?.foreign_keys)} (expected 1) after migration ${migration.version} (${migration.name}).`,
          );
        }
      };

      for (const migration of pendingMigrations) {
        if (migration.manageOwnTransaction) {
          const appliedAt = options.clock.toIsoString();
          let migrationError: unknown;
          let failed = false;
          try {
            migration.up(db, appliedAt);
          } catch (error) {
            failed = true;
            migrationError = error;
            if (db.isTransaction) {
              db.exec('ROLLBACK;');
            }
          }
          assertForeignKeysEnabled(migration);
          if (failed) {
            throw migrationError;
          }
          const recorded = selectMigration.get(migration.version) as
            { version: number } | undefined;
          const pragmaRow = db.prepare('PRAGMA user_version').get() as
            { user_version: number } | undefined;
          const userVersion = pragmaRow?.user_version ?? 0;
          if (!recorded || userVersion < migration.version) {
            throw new Error(
              `Self-managed migration ${migration.version} (${migration.name}) must record version in schema_migrations and set PRAGMA user_version >= ${migration.version} (got row=${Boolean(recorded)}, user_version=${userVersion}).`,
            );
          }
        } else {
          withImmediateTransaction(db, () => {
            const appliedAt = options.clock.toIsoString();
            migration.up(db, appliedAt);
            insertMigration.run(migration.version, migration.name, appliedAt);
            db.exec(`PRAGMA user_version = ${migration.version};`);
          });
          assertForeignKeysEnabled(migration);
        }
        currentVersion = migration.version;
      }

      if (options.hooks?.afterMigrations) {
        try {
          options.hooks.afterMigrations({
            fromVersion: initialVersion,
            toVersion: currentVersion,
          });
        } catch {
          // Lifecycle hooks must not abort migrations.
        }
      }
    }

    return {
      db,
      schemaVersion: currentVersion,
      dbRelativePath: dbLocation.relativePath,
      snapshotPaths,
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
