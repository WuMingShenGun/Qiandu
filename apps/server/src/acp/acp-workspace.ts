import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ACP_CHAT_AGENT_NAME, type AcpDriver } from '@qiandu/shared';
import type { DataDirLayout } from '../storage/data-dir.ts';

export interface ResolvedAuthHome {
  readonly storedPath: string;
  readonly absolutePath: string;
  readonly isManaged: boolean;
  readonly isExternal: boolean;
}

interface PreparedAcpWorkspace {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly agentConfigPath: string;
}

const ACP_PROVIDER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ACP_ACCOUNT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;

export function validateAcpProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== providerId ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !ACP_PROVIDER_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      `Invalid ACP providerId "${providerId}": must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`,
    );
  }
  return trimmed;
}

function validateAcpAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== accountId ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !ACP_ACCOUNT_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      `Invalid ACP accountId "${accountId}": must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$`,
    );
  }
  return trimmed;
}

function isStrictlyInsideDir(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath);
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function isInsideOrEqualDir(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

interface ResolveAuthHomeOptions {
  readonly dataDir: DataDirLayout;
  readonly providerId: string;
  readonly accountId?: string | null;
  readonly configuredAuthHome?: string | null;
  readonly allowLegacyManagedRoot?: boolean;
}

function managedAuthHomeResult(
  dataDir: DataDirLayout,
  segments: readonly string[],
): ResolvedAuthHome {
  const resolved = dataDir.resolveRelative('secrets', 'acp', ...segments);
  return {
    storedPath: resolved.relativePath,
    absolutePath: resolved.absolutePath,
    isManaged: true,
    isExternal: false,
  };
}

export function resolveAuthHome(
  options: ResolveAuthHomeOptions,
): ResolvedAuthHome {
  const { dataDir } = options;
  const safeProvider = validateAcpProviderId(options.providerId);
  const safeAccount = options.accountId
    ? validateAcpAccountId(options.accountId)
    : null;
  const ownManaged = safeAccount
    ? dataDir.resolveRelative(
        'secrets',
        'acp',
        safeProvider,
        'accounts',
        safeAccount,
      )
    : dataDir.resolveRelative('secrets', 'acp', safeProvider);
  const managedRoot = dataDir.resolveRelative('secrets', 'acp');
  const configured = options.configuredAuthHome?.trim();

  if (!configured) {
    return {
      storedPath: ownManaged.relativePath,
      absolutePath: ownManaged.absolutePath,
      isManaged: true,
      isExternal: false,
    };
  }

  if (configured.includes('\0')) {
    throw new Error('Field "authHome" must not contain NUL characters.');
  }

  const classifyManaged = (candidateAbs: string): ResolvedAuthHome | null => {
    if (candidateAbs === ownManaged.absolutePath) {
      return {
        storedPath: ownManaged.relativePath,
        absolutePath: ownManaged.absolutePath,
        isManaged: true,
        isExternal: false,
      };
    }
    if (!isStrictlyInsideDir(managedRoot.absolutePath, candidateAbs)) {
      return null;
    }
    const rel = relative(managedRoot.absolutePath, candidateAbs);
    const segments = rel.split(sep);
    if (segments.length === 1) {
      const providerSegment = segments[0]!;
      try {
        validateAcpProviderId(providerSegment);
      } catch {
        return null;
      }
      if (
        providerSegment !== safeProvider &&
        options.allowLegacyManagedRoot !== true
      ) {
        return null;
      }
      return managedAuthHomeResult(dataDir, [providerSegment]);
    }
    if (segments.length === 3 && segments[1] === 'accounts') {
      const providerSegment = segments[0]!;
      const accountSegment = segments[2]!;
      try {
        validateAcpProviderId(providerSegment);
        validateAcpAccountId(accountSegment);
      } catch {
        return null;
      }
      if (
        providerSegment !== safeProvider &&
        options.allowLegacyManagedRoot !== true
      ) {
        return null;
      }
      return managedAuthHomeResult(dataDir, [
        providerSegment,
        'accounts',
        accountSegment,
      ]);
    }
    return null;
  };

  if (isAbsolute(configured)) {
    const abs = resolve(configured);
    const managedCandidate = classifyManaged(abs);
    if (managedCandidate !== null) {
      return managedCandidate;
    }
    if (isInsideOrEqualDir(dataDir.rootDir, abs)) {
      throw new Error(
        `Field "authHome" pointing inside Qiandu data directory must strictly target "${ownManaged.relativePath}" (or its isolated accounts directory).`,
      );
    }
    return {
      storedPath: abs,
      absolutePath: abs,
      isManaged: false,
      isExternal: true,
    };
  }

  // Relative path must resolve strictly to the managed provider or account directory.
  const candidate = resolve(dataDir.rootDir, configured);
  const managedCandidate = classifyManaged(candidate);
  if (managedCandidate !== null) {
    return managedCandidate;
  }
  throw new Error(
    `Relative "authHome" path must strictly match "${ownManaged.relativePath}" (other data zones or another provider's directory are disallowed).`,
  );
}

export function resolveStoredAuthHome(options: {
  readonly dataDir: DataDirLayout;
  readonly providerId: string;
  readonly accountId?: string | null;
  readonly configuredAuthHome?: string | null;
}): ResolvedAuthHome {
  return resolveAuthHome({ ...options, allowLegacyManagedRoot: true });
}

export function ensureAuthHomeDir(authHome: ResolvedAuthHome): void {
  if (!authHome.isManaged) {
    return;
  }
  mkdirSync(authHome.absolutePath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(authHome.absolutePath, 0o700);
  }
}

export function tightenAuthHomePermissions(authHome: ResolvedAuthHome): void {
  if (!authHome.isManaged || process.platform === 'win32') {
    return;
  }
  if (!existsSync(authHome.absolutePath)) {
    return;
  }

  function visit(currentPath: string): void {
    const stat = lstatSync(currentPath);
    if (stat.isSymbolicLink()) {
      return;
    }
    if (stat.isDirectory()) {
      chmodSync(currentPath, 0o700);
      for (const entry of readdirSync(currentPath)) {
        visit(join(currentPath, entry));
      }
      return;
    }
    if (stat.isFile()) {
      chmodSync(currentPath, 0o600);
    }
  }

  visit(authHome.absolutePath);
}

export function clearManagedCredentials(
  authHome: ResolvedAuthHome,
  dataDir: DataDirLayout,
): boolean {
  const managedRoot = dataDir.resolveRelative('secrets', 'acp').absolutePath;
  if (
    !authHome.isManaged ||
    !isStrictlyInsideDir(managedRoot, authHome.absolutePath)
  ) {
    return false;
  }

  if (!existsSync(authHome.absolutePath)) {
    ensureAuthHomeDir(authHome);
    return true;
  }

  // Verify realpath as well so symlinks can never escape <dataDir>/secrets/acp/.
  if (existsSync(managedRoot)) {
    const realManagedRoot = realpathSync(managedRoot);
    const realTarget = realpathSync(authHome.absolutePath);
    if (!isStrictlyInsideDir(realManagedRoot, realTarget)) {
      return false;
    }
  }

  const isProviderRoot =
    resolve(dirname(authHome.absolutePath)) === resolve(managedRoot);
  for (const entry of readdirSync(authHome.absolutePath)) {
    // Clearing a legacy provider-root account must never wipe sibling account directories.
    if (isProviderRoot && entry === 'accounts') {
      continue;
    }
    rmSync(join(authHome.absolutePath, entry), {
      recursive: true,
      force: true,
    });
  }
  ensureAuthHomeDir(authHome);
  return true;
}

export function prepareAcpWorkspace(options: {
  readonly dataDir: DataDirLayout;
  readonly providerId: string;
  readonly driver: AcpDriver;
}): PreparedAcpWorkspace {
  if ((options.driver as string) !== 'agy') {
    throw new Error(`Unsupported ACP driver: ${String(options.driver)}`);
  }
  const safeSegment = validateAcpProviderId(options.providerId);
  const ws = options.dataDir.resolveRelative(
    'derived',
    'acp-workspace',
    safeSegment,
  );
  mkdirSync(ws.absolutePath, { recursive: true });

  const agentPayload = JSON.stringify(
    {
      name: ACP_CHAT_AGENT_NAME,
      description:
        'Qiandu chat-only reading assistant with all tools disabled.',
      excludeDefaultComponents: true,
      tools: [],
      mainAgent: true,
    },
    null,
    2,
  );

  const agentsDir = join(ws.absolutePath, '.agents', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  const agentConfigPath = join(agentsDir, `${ACP_CHAT_AGENT_NAME}.json`);
  writeFileSync(agentConfigPath, `${agentPayload}\n`, 'utf8');

  const geminiAgentsDir = join(ws.absolutePath, '.gemini', 'agents');
  mkdirSync(geminiAgentsDir, { recursive: true });
  writeFileSync(
    join(geminiAgentsDir, `${ACP_CHAT_AGENT_NAME}.json`),
    `${agentPayload}\n`,
    'utf8',
  );

  return {
    relativePath: ws.relativePath,
    absolutePath: ws.absolutePath,
    agentConfigPath,
  };
}

interface PruneOrphanedAcpArtifactsResult {
  readonly removedAuthHomes: readonly string[];
  readonly removedWorkspaces: readonly string[];
}

function pruneOrphanedProviderDirs(
  rootAbs: string,
  activeProviderIds: ReadonlySet<string>,
): string[] {
  if (!existsSync(rootAbs)) {
    return [];
  }
  let realRoot: string;
  try {
    const rootStat = lstatSync(rootAbs);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }
    realRoot = realpathSync(rootAbs);
  } catch {
    return [];
  }

  let entryNames: string[];
  try {
    entryNames = readdirSync(rootAbs);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const entryName of entryNames) {
    if (activeProviderIds.has(entryName)) {
      continue;
    }
    try {
      validateAcpProviderId(entryName);
    } catch {
      continue;
    }
    const entryAbs = join(rootAbs, entryName);
    try {
      const entryStat = lstatSync(entryAbs);
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        continue;
      }
      const realEntry = realpathSync(entryAbs);
      if (!isStrictlyInsideDir(realRoot, realEntry)) {
        continue;
      }
      rmSync(entryAbs, { recursive: true, force: true });
      removed.push(entryName);
    } catch {
      // Best-effort cleanup: entries that fail to inspect or remove are skipped.
    }
  }
  return removed;
}

/**
 * Best-effort removal of managed credential and workspace directories that no
 * longer belong to an active ACP provider (for example legacy non-agy drivers
 * purged by the v15 migration). Only strictly-inside subdirectories of the
 * managed roots are eligible; symlinks and external authHome paths are never
 * followed or deleted.
 */
function managedTopSegmentForStoredPath(
  dataDir: DataDirLayout,
  storedPath: string,
): string | null {
  const trimmed = storedPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return null;
  }
  const managedRoot = dataDir.resolveRelative('secrets', 'acp');
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(dataDir.rootDir, trimmed);
  if (!isStrictlyInsideDir(managedRoot.absolutePath, candidate)) {
    return null;
  }
  const rel = relative(managedRoot.absolutePath, candidate);
  const segment = rel.split(sep)[0] ?? '';
  try {
    return validateAcpProviderId(segment);
  } catch {
    return null;
  }
}

export function pruneOrphanedAcpArtifacts(
  dataDir: DataDirLayout,
  activeProviderIds: ReadonlySet<string>,
  preservedAuthHomes: readonly string[] = [],
): PruneOrphanedAcpArtifactsResult {
  const preservedAuthSegments = new Set(activeProviderIds);
  for (const storedPath of preservedAuthHomes) {
    const segment = managedTopSegmentForStoredPath(dataDir, storedPath);
    if (segment !== null) {
      preservedAuthSegments.add(segment);
    }
  }
  return {
    removedAuthHomes: pruneOrphanedProviderDirs(
      dataDir.resolveRelative('secrets', 'acp').absolutePath,
      preservedAuthSegments,
    ),
    removedWorkspaces: pruneOrphanedProviderDirs(
      dataDir.resolveRelative('derived', 'acp-workspace').absolutePath,
      activeProviderIds,
    ),
  };
}
