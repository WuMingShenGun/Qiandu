import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  CapabilityCatalogRefreshResponse,
  CapabilityCatalogResponse,
  Clock,
  InputModality,
  ReasoningLevel,
} from '@qiandu/shared';
import { INPUT_MODALITIES, REASONING_LEVELS } from '@qiandu/shared';
import { EnvHttpProxyAgent, type Dispatcher } from 'undici';
import { CapabilityCatalogUpdateError } from './capability-catalog-errors.ts';
import {
  BUNDLED_CAPABILITY_CATALOG,
  resolveModelCapabilities,
  type ModelCapabilityCatalogSnapshot,
  type ModelCapabilityCostHint,
  type ModelCapabilityMetadata,
} from './model-capabilities.ts';
import {
  buildPiCatalogFromProviderFiles,
  type PiProviderDataFile,
} from './model-capability-index.ts';
import { normalizeModelId } from './model-id-normalize.ts';
import { extractPiProviderDataFromTarballGzip } from './pi-catalog-tarball.ts';

const DEFAULT_CAPABILITY_CATALOG_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_CAPABILITY_CATALOG_PACKAGE_NAME = '@earendil-works/pi-ai';
const DEFAULT_CAPABILITY_CATALOG_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CAPABILITY_CATALOG_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CAPABILITY_CATALOG_REQUEST_TIMEOUT_MS = 30_000;
export const CAPABILITY_CATALOG_CACHE_RELATIVE_PATH =
  'cache/pi-model-catalog.json';

interface CapabilityCatalogLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

type CapabilityCatalogFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

interface CapabilityCatalogServiceOptions {
  readonly dataDir: string;
  readonly clock: Clock;
  readonly registryUrl?: string;
  readonly packageName?: string;
  readonly autoCheck?: boolean;
  readonly checkIntervalMs?: number;
  readonly staleAfterMs?: number;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: CapabilityCatalogFetch;
  readonly logger?: CapabilityCatalogLogger;
  readonly onCatalogUpdated?: () => number;
}

interface CachedCapabilityCatalogFile {
  readonly sourceVersion: string;
  readonly updatedAt: string;
  readonly lastCheckedAt?: string;
  readonly models: Record<string, unknown>;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const match =
    /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      raw.trim(),
    );
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    return null;
  }
  const prerelease =
    match[4] !== undefined && match[4].length > 0 ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

function compareSemver(left: string, right: string): number {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  if (!parsedLeft || !parsedRight) {
    throw new CapabilityCatalogUpdateError(
      'invalid_version',
      `Invalid semantic version comparison between "${left}" and "${right}".`,
    );
  }
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (parsedLeft[key] !== parsedRight[key]) {
      return parsedLeft[key] > parsedRight[key] ? 1 : -1;
    }
  }
  if (
    parsedLeft.prerelease.length === 0 &&
    parsedRight.prerelease.length === 0
  ) {
    return 0;
  }
  if (parsedLeft.prerelease.length === 0) return 1;
  if (parsedRight.prerelease.length === 0) return -1;
  const length = Math.max(
    parsedLeft.prerelease.length,
    parsedRight.prerelease.length,
  );
  for (let index = 0; index < length; index += 1) {
    const leftPart = parsedLeft.prerelease[index];
    const rightPart = parsedRight.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : null;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : null;
    if (leftNumber !== null && rightNumber !== null) {
      if (leftNumber !== rightNumber) {
        return leftNumber > rightNumber ? 1 : -1;
      }
      continue;
    }
    if (leftNumber !== null) return -1;
    if (rightNumber !== null) return 1;
    if (leftPart !== rightPart) {
      return leftPart > rightPart ? 1 : -1;
    }
  }
  return 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isSafeInteger(Math.round(value)) &&
    Math.round(value) > 0
    ? Math.round(value)
    : null;
}

function validateCachedMetadata(
  value: unknown,
): ModelCapabilityMetadata | null {
  const record = asRecord(value);
  if (!record) return null;
  const contextWindow = positiveInteger(record.contextWindow);
  const maxOutput = positiveInteger(record.maxOutput);
  if (contextWindow === null || maxOutput === null) return null;
  if (!Array.isArray(record.inputModalities)) return null;
  const modalities: InputModality[] = [];
  for (const item of record.inputModalities) {
    if (
      typeof item !== 'string' ||
      !INPUT_MODALITIES.includes(item as InputModality) ||
      modalities.includes(item as InputModality)
    ) {
      return null;
    }
    modalities.push(item as InputModality);
  }
  if (modalities.length === 0) return null;
  if (!Array.isArray(record.reasoningLevels)) return null;
  const levels: ReasoningLevel[] = [];
  for (const item of record.reasoningLevels) {
    if (
      typeof item !== 'string' ||
      !REASONING_LEVELS.includes(item as ReasoningLevel) ||
      levels.includes(item as ReasoningLevel)
    ) {
      return null;
    }
    levels.push(item as ReasoningLevel);
  }
  let family: string | undefined;
  if (record.family !== undefined) {
    if (
      typeof record.family !== 'string' ||
      record.family.trim().length === 0
    ) {
      return null;
    }
    family = record.family.trim();
  }
  let costHint: ModelCapabilityCostHint | undefined;
  if (record.costHint !== undefined) {
    const cost = asRecord(record.costHint);
    if (!cost) return null;
    const inputPerMillion =
      typeof cost.inputPerMillion === 'number' &&
      Number.isFinite(cost.inputPerMillion) &&
      cost.inputPerMillion > 0
        ? cost.inputPerMillion
        : undefined;
    const outputPerMillion =
      typeof cost.outputPerMillion === 'number' &&
      Number.isFinite(cost.outputPerMillion) &&
      cost.outputPerMillion > 0
        ? cost.outputPerMillion
        : undefined;
    if (inputPerMillion !== undefined || outputPerMillion !== undefined) {
      costHint = {
        ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
        ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
      };
    }
  }
  return {
    contextWindow,
    maxOutput,
    inputModalities: modalities,
    reasoningLevels: levels,
    ...(family !== undefined ? { family } : {}),
    ...(costHint !== undefined ? { costHint } : {}),
  };
}

function parseCachedModels(
  raw: unknown,
): Map<string, ModelCapabilityMetadata> | null {
  const record = asRecord(raw);
  if (!record) return null;
  const models = new Map<string, ModelCapabilityMetadata>();
  for (const [key, value] of Object.entries(record)) {
    const normalizedKey = normalizeModelId(key);
    if (!normalizedKey) return null;
    const metadata = validateCachedMetadata(value);
    if (!metadata) return null;
    models.set(normalizedKey, metadata);
  }
  return models.size > 0 ? models : null;
}

function parseCachedFile(raw: unknown): ModelCapabilityCatalogSnapshot | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    typeof record.sourceVersion !== 'string' ||
    parseSemver(record.sourceVersion) === null
  ) {
    return null;
  }
  if (
    typeof record.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(record.updatedAt))
  ) {
    return null;
  }
  let lastCheckedAt: string | null = record.updatedAt;
  if (record.lastCheckedAt !== undefined && record.lastCheckedAt !== null) {
    if (
      typeof record.lastCheckedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.lastCheckedAt))
    ) {
      return null;
    }
    lastCheckedAt = record.lastCheckedAt;
  }
  const models = parseCachedModels(record.models);
  if (!models) return null;
  return {
    source: 'cached',
    version: record.sourceVersion,
    updatedAt: record.updatedAt,
    lastCheckedAt,
    models,
  };
}

function serializeModels(
  models: ReadonlyMap<string, ModelCapabilityMetadata>,
): Record<string, ModelCapabilityMetadata> {
  const serialized: Record<string, ModelCapabilityMetadata> = {};
  for (const [key, metadata] of [...models.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    serialized[key] = {
      contextWindow: metadata.contextWindow,
      maxOutput: metadata.maxOutput,
      inputModalities: [...metadata.inputModalities],
      reasoningLevels: [...metadata.reasoningLevels],
      ...(metadata.family !== undefined ? { family: metadata.family } : {}),
      ...(metadata.costHint !== undefined
        ? { costHint: metadata.costHint }
        : {}),
    };
  }
  return serialized;
}

function buildCacheFile(
  snapshot: ModelCapabilityCatalogSnapshot,
): CachedCapabilityCatalogFile {
  return {
    sourceVersion: snapshot.version,
    updatedAt: snapshot.updatedAt,
    ...(snapshot.lastCheckedAt !== null
      ? { lastCheckedAt: snapshot.lastCheckedAt }
      : {}),
    models: serializeModels(snapshot.models),
  };
}

function sameCatalogModels(
  left: ReadonlyMap<string, ModelCapabilityMetadata>,
  right: ReadonlyMap<string, ModelCapabilityMetadata>,
): boolean {
  if (left.size !== right.size) return false;
  return (
    JSON.stringify(serializeModels(left)) ===
    JSON.stringify(serializeModels(right))
  );
}

function hasProxyEnvironment(): boolean {
  return [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
  ].some((key) => (process.env[key] ?? '').trim().length > 0);
}

function encodePackageNameForRegistry(packageName: string): string {
  return packageName.startsWith('@')
    ? packageName.replace('/', '%2F')
    : encodeURIComponent(packageName);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createCapabilityCatalogService(
  options: CapabilityCatalogServiceOptions,
) {
  const cachePath = join(
    options.dataDir,
    CAPABILITY_CATALOG_CACHE_RELATIVE_PATH,
  );
  const registryUrl = (
    options.registryUrl ?? DEFAULT_CAPABILITY_CATALOG_REGISTRY_URL
  ).replace(/\/+$/, '');
  const packageName =
    options.packageName ?? DEFAULT_CAPABILITY_CATALOG_PACKAGE_NAME;
  const checkIntervalMs =
    options.checkIntervalMs ?? DEFAULT_CAPABILITY_CATALOG_CHECK_INTERVAL_MS;
  const staleAfterMs =
    options.staleAfterMs ?? DEFAULT_CAPABILITY_CATALOG_STALE_AFTER_MS;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_CAPABILITY_CATALOG_REQUEST_TIMEOUT_MS;
  const clock = options.clock;
  const logger = options.logger;
  const autoCheck = options.autoCheck ?? options.registryUrl !== undefined;

  let active: ModelCapabilityCatalogSnapshot = loadInitialCatalog();
  let timer: ReturnType<typeof setInterval> | null = null;
  let manualInFlight: Promise<CapabilityCatalogRefreshResponse> | null = null;
  let backgroundInFlight: Promise<void> | null = null;
  let abortController: AbortController | null = null;
  let stopped = false;
  let started = false;
  let proxyDispatcher: Dispatcher | null | undefined;

  function loadInitialCatalog(): ModelCapabilityCatalogSnapshot {
    if (!existsSync(cachePath)) {
      return BUNDLED_CAPABILITY_CATALOG;
    }
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as unknown;
      const snapshot = parseCachedFile(parsed);
      if (snapshot) {
        return snapshot;
      }
      logger?.warn(
        `[qiandu] Ignoring invalid capability catalog cache at ${cachePath}; using bundled baseline.`,
      );
    } catch (error) {
      logger?.warn(
        `[qiandu] Could not read capability catalog cache at ${cachePath}: ${describeError(error)}`,
      );
    }
    return BUNDLED_CAPABILITY_CATALOG;
  }

  function getFetch(): CapabilityCatalogFetch {
    if (options.fetchImpl) {
      return options.fetchImpl;
    }
    return (url, init) => {
      if (proxyDispatcher === undefined) {
        proxyDispatcher = hasProxyEnvironment()
          ? new EnvHttpProxyAgent()
          : null;
      }
      if (proxyDispatcher === null) {
        return fetch(url, init);
      }
      const fetchInit = {
        ...init,
        dispatcher: proxyDispatcher,
      } as RequestInit & { dispatcher: Dispatcher };
      return fetch(url, fetchInit);
    };
  }

  async function withRequestSignal<T>(
    outerSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timerHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);
    timerHandle.unref?.();
    const onOuterAbort = (): void => {
      controller.abort();
    };
    if (outerSignal) {
      if (outerSignal.aborted) {
        controller.abort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }
    try {
      return await operation(controller.signal);
    } catch (error) {
      if (error instanceof CapabilityCatalogUpdateError) {
        throw error;
      }
      if (controller.signal.aborted) {
        if (timedOut) {
          throw new CapabilityCatalogUpdateError(
            'timeout',
            `Capability catalog request timed out after ${requestTimeoutMs}ms.`,
            { cause: error },
          );
        }
        throw new CapabilityCatalogUpdateError(
          'canceled',
          'Capability catalog request was canceled.',
          { cause: error },
        );
      }
      throw new CapabilityCatalogUpdateError(
        'network_error',
        `Failed to reach capability catalog registry ${registryUrl}: ${describeError(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timerHandle);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
  }

  function writeCacheAtomic(snapshot: ModelCapabilityCatalogSnapshot): void {
    const directory = dirname(cachePath);
    const tempPath = join(
      directory,
      `.pi-model-catalog.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(tempPath, JSON.stringify(buildCacheFile(snapshot)), {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(tempPath, cachePath);
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore best-effort temp cleanup.
      }
      throw new CapabilityCatalogUpdateError(
        'invalid_cache',
        `Failed to persist capability catalog cache: ${describeError(error)}`,
        { cause: error },
      );
    }
  }

  async function fetchLatestManifest(
    signal: AbortSignal,
  ): Promise<{ readonly version: string; readonly tarballUrl: string }> {
    const manifestUrl = `${registryUrl}/${encodePackageNameForRegistry(packageName)}/latest`;
    const fetchImpl = getFetch();
    const response = await fetchImpl(manifestUrl, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'qiandu-capability-catalog',
      },
      signal,
      redirect: 'error',
    });
    if (response.status !== 200) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancel errors.
      }
      throw new CapabilityCatalogUpdateError(
        'http_error',
        `Registry returned HTTP ${response.status} while checking ${packageName}.`,
        { httpStatus: response.status },
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new CapabilityCatalogUpdateError(
        'invalid_manifest',
        `Registry returned invalid JSON for ${packageName}: ${describeError(error)}`,
        { cause: error },
      );
    }
    const record = asRecord(parsed);
    const version =
      typeof record?.version === 'string' ? record.version.trim() : '';
    const dist = asRecord(record?.dist);
    const rawTarball =
      typeof dist?.tarball === 'string' ? dist.tarball.trim() : '';
    if (!version || parseSemver(version) === null) {
      throw new CapabilityCatalogUpdateError(
        'invalid_version',
        `Registry manifest for ${packageName} has an invalid version.`,
      );
    }
    if (!rawTarball) {
      throw new CapabilityCatalogUpdateError(
        'invalid_manifest',
        `Registry manifest for ${packageName} is missing dist.tarball.`,
      );
    }
    let tarballUrl: string;
    try {
      const resolved = new URL(rawTarball, `${registryUrl}/`);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        throw new Error('Unsupported tarball URL protocol.');
      }
      tarballUrl = resolved.toString();
    } catch (error) {
      throw new CapabilityCatalogUpdateError(
        'invalid_manifest',
        `Registry manifest for ${packageName} has an invalid tarball URL: ${describeError(error)}`,
        { cause: error },
      );
    }
    return { version, tarballUrl };
  }

  async function downloadAndBuildCatalog(
    version: string,
    tarballUrl: string,
    signal: AbortSignal,
  ): Promise<Map<string, ModelCapabilityMetadata>> {
    const fetchImpl = getFetch();
    const response = await fetchImpl(tarballUrl, {
      method: 'GET',
      headers: {
        accept: 'application/gzip, application/octet-stream, */*',
        'user-agent': 'qiandu-capability-catalog',
      },
      signal,
      redirect: 'error',
    });
    if (response.status !== 200) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancel errors.
      }
      throw new CapabilityCatalogUpdateError(
        'http_error',
        `Registry returned HTTP ${response.status} while downloading ${packageName}@${version}.`,
        { httpStatus: response.status },
      );
    }
    if (!response.body) {
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        `Registry returned an empty tarball body for ${packageName}@${version}.`,
      );
    }
    let files: Map<string, string>;
    try {
      files = await extractPiProviderDataFromTarballGzip(response.body, {
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      if (error instanceof CapabilityCatalogUpdateError) {
        throw error;
      }
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        `Failed to read ${packageName}@${version} tarball: ${describeError(error)}`,
        { cause: error },
      );
    }
    const providerFiles: PiProviderDataFile[] = [];
    for (const [filename, text] of files) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new CapabilityCatalogUpdateError(
          'corrupt_tarball',
          `Tarball model data file "${filename}" is not valid JSON: ${describeError(error)}`,
          { cause: error },
        );
      }
      providerFiles.push({ filename, parsed });
    }
    let built: ReturnType<typeof buildPiCatalogFromProviderFiles>;
    try {
      built = buildPiCatalogFromProviderFiles(providerFiles);
    } catch (error) {
      if (error instanceof CapabilityCatalogUpdateError) {
        throw error;
      }
      throw new CapabilityCatalogUpdateError(
        'corrupt_tarball',
        `Tarball model data is invalid: ${describeError(error)}`,
        { cause: error },
      );
    }
    if (built.models.size === 0) {
      throw new CapabilityCatalogUpdateError(
        'empty_catalog',
        `Tarball ${packageName}@${version} did not contain any usable chat model entries.`,
      );
    }
    return built.models;
  }

  function buildRefreshResponse(input: {
    readonly previousVersion: string;
    readonly updated: boolean;
    readonly recomputedModels: number;
  }): CapabilityCatalogRefreshResponse {
    return {
      ...getStatus(),
      updated: input.updated,
      previousVersion: input.previousVersion,
      currentVersion: active.version,
      recomputedModels: input.recomputedModels,
    };
  }

  async function performCheck(
    force: boolean,
  ): Promise<CapabilityCatalogRefreshResponse> {
    const previous = active;
    const controller = new AbortController();
    abortController = controller;
    try {
      const manifest = await withRequestSignal(controller.signal, (signal) =>
        fetchLatestManifest(signal),
      );
      const remoteVersion = manifest.version;
      const nowIso = clock.toIsoString();
      const comparison = compareSemver(remoteVersion, previous.version);
      const hasUsableCache = previous.source === 'cached';
      const shouldDownload =
        comparison > 0 ||
        (force && remoteVersion !== previous.version) ||
        (!hasUsableCache && comparison >= 0);

      if (!shouldDownload) {
        if (previous.source === 'cached') {
          active = { ...previous, lastCheckedAt: nowIso };
          writeCacheAtomic(active);
        } else {
          active = { ...previous, lastCheckedAt: nowIso };
        }
        return buildRefreshResponse({
          previousVersion: previous.version,
          updated: false,
          recomputedModels: 0,
        });
      }

      const models = await withRequestSignal(controller.signal, (signal) =>
        downloadAndBuildCatalog(remoteVersion, manifest.tarballUrl, signal),
      );
      const contentChanged = !sameCatalogModels(previous.models, models);
      const updated = remoteVersion !== previous.version || contentChanged;
      const nextSnapshot: ModelCapabilityCatalogSnapshot = {
        source: 'cached',
        version: remoteVersion,
        updatedAt: nowIso,
        lastCheckedAt: nowIso,
        models,
      };
      writeCacheAtomic(nextSnapshot);
      active = nextSnapshot;

      let recomputedModels = 0;
      if (updated && options.onCatalogUpdated) {
        try {
          recomputedModels = options.onCatalogUpdated();
        } catch (error) {
          logger?.error(
            `[qiandu] Failed to recompute catalog model capabilities after capability catalog update: ${describeError(error)}`,
          );
        }
      }

      return buildRefreshResponse({
        previousVersion: previous.version,
        updated,
        recomputedModels,
      });
    } finally {
      if (abortController === controller) {
        abortController = null;
      }
    }
  }

  function refresh(): Promise<CapabilityCatalogRefreshResponse> {
    if (manualInFlight) {
      return manualInFlight;
    }
    const pendingBackground = backgroundInFlight;
    const promise = (async () => {
      if (pendingBackground) {
        await pendingBackground.catch(() => undefined);
      }
      if (stopped) {
        throw new CapabilityCatalogUpdateError(
          'canceled',
          'Capability catalog service is stopped.',
        );
      }
      return performCheck(true);
    })().finally(() => {
      if (manualInFlight === promise) {
        manualInFlight = null;
      }
    });
    manualInFlight = promise;
    return promise;
  }

  function shouldCheckOnStartup(): boolean {
    if (active.source !== 'cached') {
      return true;
    }
    const stamp = active.lastCheckedAt ?? active.updatedAt;
    const stampMs = Date.parse(stamp);
    if (!Number.isFinite(stampMs)) {
      return true;
    }
    return clock.nowMs() - stampMs > staleAfterMs;
  }

  function runBackgroundCheck(label: string): void {
    if (stopped || manualInFlight || backgroundInFlight) {
      return;
    }
    const task: Promise<void> = performCheck(false)
      .then(
        () => undefined,
        (error: unknown) => {
          logger?.warn(
            `[qiandu] Capability catalog ${label} check failed: ${describeError(error)}`,
          );
        },
      )
      .finally(() => {
        if (backgroundInFlight === task) {
          backgroundInFlight = null;
        }
      });
    backgroundInFlight = task;
  }

  function start(): void {
    if (started || stopped) {
      return;
    }
    started = true;
    timer = setInterval(() => {
      runBackgroundCheck('scheduled');
    }, checkIntervalMs);
    timer.unref?.();
    if (shouldCheckOnStartup()) {
      runBackgroundCheck('startup');
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    abortController?.abort();
    const pending: Promise<unknown>[] = [];
    if (manualInFlight) {
      pending.push(manualInFlight);
    }
    if (backgroundInFlight) {
      pending.push(backgroundInFlight);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    if (proxyDispatcher) {
      await proxyDispatcher.close().catch(() => undefined);
      proxyDispatcher = null;
    }
  }

  function getStatus(): CapabilityCatalogResponse {
    return {
      version: active.version,
      source: active.source,
      updatedAt: active.updatedAt,
      lastCheckedAt: active.lastCheckedAt,
      modelCount: active.models.size,
    };
  }

  function resolveCapabilities(
    modelId: string,
  ): ModelCapabilityMetadata | null {
    return resolveModelCapabilities(modelId, active);
  }

  if (autoCheck) {
    start();
  }

  return {
    start,
    stop,
    refresh,
    getStatus,
    resolveCapabilities,
  };
}

export type CapabilityCatalogService = ReturnType<
  typeof createCapabilityCatalogService
>;
