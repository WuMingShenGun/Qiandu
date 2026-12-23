import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKSPACE_PACKAGE_JSON_FILES = [
  'package.json',
  'apps/desktop/package.json',
  'apps/server/package.json',
  'apps/web/package.json',
  'packages/shared/package.json',
] as const;

export const SERVER_CONFIG_VERSION_FILE = 'apps/server/src/config.ts';

const SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const APP_VERSION_EXPORT_PATTERN = /export const APP_VERSION = '([^']+)';/;

interface VersionEntry {
  readonly file: string;
  readonly version: string;
}

export function isValidPackageVersion(version: string): boolean {
  return SEMVER_PATTERN.test(version);
}

export function readWorkspaceVersions(repoRoot: string): VersionEntry[] {
  const entries: VersionEntry[] = [];

  for (const relPath of WORKSPACE_PACKAGE_JSON_FILES) {
    const absPath = join(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as {
      readonly version?: unknown;
    };
    if (
      typeof parsed.version === 'string' &&
      parsed.version.trim().length > 0
    ) {
      entries.push({ file: relPath, version: parsed.version.trim() });
    }
  }

  const configAbsPath = join(repoRoot, SERVER_CONFIG_VERSION_FILE);
  if (existsSync(configAbsPath)) {
    const content = readFileSync(configAbsPath, 'utf8');
    const match = APP_VERSION_EXPORT_PATTERN.exec(content);
    if (match?.[1]) {
      entries.push({
        file: SERVER_CONFIG_VERSION_FILE,
        version: match[1].trim(),
      });
    }
  }

  return entries;
}

interface BumpVersionResult {
  readonly version: string;
  readonly updatedFiles: readonly string[];
  readonly dryRun: boolean;
}

export function bumpWorkspaceVersion(
  repoRoot: string,
  rawVersion: string,
  options?: { readonly dryRun?: boolean },
): BumpVersionResult {
  const nextVersion = rawVersion.trim();
  if (!isValidPackageVersion(nextVersion)) {
    throw new Error(
      `Invalid semver version "${rawVersion}". Expected format like "0.2.1" without a leading "v".`,
    );
  }

  const dryRun = options?.dryRun ?? false;
  const updatedFiles: string[] = [];

  for (const relPath of WORKSPACE_PACKAGE_JSON_FILES) {
    const absPath = join(repoRoot, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Missing workspace manifest: ${relPath}`);
    }
    const raw = readFileSync(absPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    if (typeof parsed.version !== 'string') {
      throw new Error(`Missing string "version" field in ${relPath}`);
    }
    if (parsed.version !== nextVersion) {
      const updated = raw.replace(
        /("version"\s*:\s*")([^"]+)(")/,
        `$1${nextVersion}$3`,
      );
      if (updated === raw) {
        throw new Error(`Failed to update "version" in ${relPath}`);
      }
      if (!dryRun) {
        writeFileSync(absPath, updated, 'utf8');
      }
      updatedFiles.push(relPath);
    }
  }

  const configAbsPath = join(repoRoot, SERVER_CONFIG_VERSION_FILE);
  if (!existsSync(configAbsPath)) {
    throw new Error(
      `Missing server config file: ${SERVER_CONFIG_VERSION_FILE}`,
    );
  }
  const configRaw = readFileSync(configAbsPath, 'utf8');
  const match = APP_VERSION_EXPORT_PATTERN.exec(configRaw);
  if (!match?.[1]) {
    throw new Error(
      `Could not find APP_VERSION export in ${SERVER_CONFIG_VERSION_FILE}`,
    );
  }
  if (match[1] !== nextVersion) {
    const updatedConfig = configRaw.replace(
      APP_VERSION_EXPORT_PATTERN,
      `export const APP_VERSION = '${nextVersion}';`,
    );
    if (!dryRun) {
      writeFileSync(configAbsPath, updatedConfig, 'utf8');
    }
    updatedFiles.push(SERVER_CONFIG_VERSION_FILE);
  }

  return {
    version: nextVersion,
    updatedFiles,
    dryRun,
  };
}
