import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

const DEFAULT_UPDATE_MANIFEST_URL =
  'https://github.com/WuMingShenGun/Qiandu/releases/latest/download/latest-win-x64.json';
export const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/WuMingShenGun/Qiandu/releases';
const UPDATE_MANIFEST_FILENAME = 'latest-win-x64.json';
const UPDATE_URL_ENV_KEY = 'QIANDU_UPDATE_URL';
const CHECK_TIMEOUT_MS = 15_000;

export interface ResolvedUpdateManifest {
  readonly version: string;
  readonly tag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly size: number;
  readonly releaseNotes: string;
  readonly publishedAt: string;
  readonly downloadUrl: string;
  readonly releasePageUrl: string;
}

type UpdateCheckResult =
  | {
      readonly status: 'update-available';
      readonly manifest: ResolvedUpdateManifest;
    }
  | {
      readonly status: 'up-to-date';
      readonly latestVersion: string;
    };

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const match =
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      trimmed,
    );
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    return Number(a) - Number(b);
  }
  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === null || pb === null) {
    throw new Error(`Invalid semantic version comparison: "${a}" vs "${b}".`);
  }
  if (pa.major !== pb.major) {
    return pa.major - pb.major;
  }
  if (pa.minor !== pb.minor) {
    return pa.minor - pb.minor;
  }
  if (pa.patch !== pb.patch) {
    return pa.patch - pb.patch;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) {
    return 0;
  }
  if (pa.prerelease.length === 0) {
    return 1;
  }
  if (pb.prerelease.length === 0) {
    return -1;
  }
  const limit = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < limit; i += 1) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) {
      return -1;
    }
    if (bi === undefined) {
      return 1;
    }
    const diff = compareIdentifiers(ai, bi);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function assertHttpUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} 不是有效的 URL：${raw}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${label} 仅支持 http/https 协议：${raw}`);
  }
  return parsed.toString();
}

export function resolveUpdateSourceUrl(
  env: Readonly<Record<string, string | undefined>>,
  configPath: string,
): string {
  const fromEnv = env[UPDATE_URL_ENV_KEY]?.trim();
  if (fromEnv) {
    return assertHttpUrl(fromEnv, UPDATE_URL_ENV_KEY);
  }
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
        updateUrl?: unknown;
      };
      if (
        typeof parsed.updateUrl === 'string' &&
        parsed.updateUrl.trim().length > 0
      ) {
        return assertHttpUrl(parsed.updateUrl.trim(), 'updater config');
      }
    } catch {
      // Ignore malformed optional config and fall back to default GitHub URL.
    }
  }
  return DEFAULT_UPDATE_MANIFEST_URL;
}

function resolveGitHubLatestDownloadLinks(
  sourceUrl: string,
  tag: string,
  assetName: string,
): { readonly downloadUrl: string; readonly releasePageUrl: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'github.com') {
    return null;
  }
  const match = /^\/([^/]+)\/([^/]+)\/releases\/latest\/download\/[^/]+$/.exec(
    parsed.pathname,
  );
  if (!match) {
    return null;
  }
  const owner = match[1]!;
  const repo = match[2]!;
  const encodedTag = encodeURIComponent(tag);
  return {
    downloadUrl: `https://github.com/${owner}/${repo}/releases/download/${encodedTag}/${encodeURIComponent(assetName)}`,
    releasePageUrl: `https://github.com/${owner}/${repo}/releases/tag/${encodedTag}`,
  };
}

interface GitHubReleaseAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
}

interface GitHubReleaseRecord {
  readonly tag_name?: unknown;
  readonly draft?: unknown;
  readonly prerelease?: unknown;
  readonly html_url?: unknown;
  readonly body?: unknown;
  readonly assets?: unknown;
}

function isSafeAssetName(name: string): boolean {
  if (name.length === 0 || name.includes('\0')) {
    return false;
  }
  if (name.includes('/') || name.includes('\\')) {
    return false;
  }
  return basename(name) === name && name !== '.' && name !== '..';
}

function parseManifestObject(
  raw: unknown,
  fallbackBaseUrl: string,
  fallbackReleasePageUrl: string,
  fallbackNotes: string,
  explicitDownloadUrl?: string,
): ResolvedUpdateManifest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('更新清单格式无效（期望 JSON 对象）。');
  }
  const record = raw as Record<string, unknown>;
  const version =
    typeof record.version === 'string' ? record.version.trim() : '';
  if (version.length === 0 || parseSemver(version) === null) {
    throw new Error(`更新清单版本号无效：${version}`);
  }
  const tag =
    typeof record.tag === 'string' && record.tag.trim().length > 0
      ? record.tag.trim()
      : `v${version.replace(/^v/i, '')}`;
  const assetName =
    typeof record.assetName === 'string' ? record.assetName.trim() : '';
  if (!isSafeAssetName(assetName)) {
    throw new Error(`更新清单文件名不安全或无效：${assetName}`);
  }
  const sha256 =
    typeof record.sha256 === 'string' ? record.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`更新清单 SHA-256 校验和格式无效：${sha256}`);
  }
  const size = record.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('更新清单文件大小字段无效。');
  }
  const releaseNotes =
    typeof record.releaseNotes === 'string' &&
    record.releaseNotes.trim().length > 0
      ? record.releaseNotes
      : fallbackNotes;
  const publishedAt =
    typeof record.publishedAt === 'string' ? record.publishedAt.trim() : '';

  const githubLinks = resolveGitHubLatestDownloadLinks(
    fallbackBaseUrl,
    tag,
    assetName,
  );
  const rawDownloadUrl =
    explicitDownloadUrl ??
    (typeof record.downloadUrl === 'string' &&
    record.downloadUrl.trim().length > 0
      ? record.downloadUrl.trim()
      : (githubLinks?.downloadUrl ??
        new URL(assetName, fallbackBaseUrl).toString()));
  const downloadUrl = assertHttpUrl(rawDownloadUrl, '更新包下载地址');

  const rawReleasePageUrl =
    typeof record.releasePageUrl === 'string' &&
    record.releasePageUrl.trim().length > 0
      ? record.releasePageUrl.trim()
      : (githubLinks?.releasePageUrl ?? fallbackReleasePageUrl);
  const releasePageUrl = assertHttpUrl(rawReleasePageUrl, '发布页地址');

  return {
    version: version.replace(/^v/i, ''),
    tag,
    assetName,
    sha256,
    size,
    releaseNotes,
    publishedAt,
    downloadUrl,
    releasePageUrl,
  };
}

function isGitHubReleaseObject(value: unknown): value is GitHubReleaseRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return 'tag_name' in value && 'assets' in value;
}

function pickLatestStableRelease(
  releases: readonly unknown[],
): GitHubReleaseRecord | null {
  let best: GitHubReleaseRecord | null = null;
  let bestTag = '';
  for (const item of releases) {
    if (!isGitHubReleaseObject(item)) {
      continue;
    }
    if (item.draft === true || item.prerelease === true) {
      continue;
    }
    const tag = typeof item.tag_name === 'string' ? item.tag_name.trim() : '';
    if (parseSemver(tag) === null) {
      continue;
    }
    if (!hasManifestAsset(item)) {
      continue;
    }
    if (best === null || compareSemver(tag, bestTag) > 0) {
      best = item;
      bestTag = tag;
    }
  }
  return best;
}

function findAssetUrl(
  release: GitHubReleaseRecord,
  name: string,
): string | undefined {
  if (!Array.isArray(release.assets)) {
    return undefined;
  }
  for (const item of release.assets as readonly GitHubReleaseAsset[]) {
    if (
      item &&
      item.name === name &&
      typeof item.browser_download_url === 'string' &&
      item.browser_download_url.trim().length > 0
    ) {
      return item.browser_download_url.trim();
    }
  }
  return undefined;
}

function hasManifestAsset(release: GitHubReleaseRecord): boolean {
  return findAssetUrl(release, UPDATE_MANIFEST_FILENAME) !== undefined;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const combined = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/vnd.github+json, application/json',
      'user-agent': 'Qiandu-Desktop-Updater',
    },
    signal: combined,
  });
  if (!response.ok) {
    const base =
      `HTTP ${String(response.status)} ${response.statusText}`.trim();
    if (
      response.status === 403 &&
      response.headers.get('x-ratelimit-remaining') === '0'
    ) {
      throw new Error(
        `${base}（GitHub API 匿名请求已触发限流，请稍后再试或切换网络节点）`,
      );
    }
    throw new Error(base);
  }
  return response.json();
}

async function resolveReleaseManifest(
  release: GitHubReleaseRecord,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ResolvedUpdateManifest> {
  const manifestUrl = findAssetUrl(release, UPDATE_MANIFEST_FILENAME);
  if (!manifestUrl) {
    throw new Error(`正式版本缺少更新清单 ${UPDATE_MANIFEST_FILENAME}。`);
  }
  const rawManifest = await fetchJsonWithTimeout(
    assertHttpUrl(manifestUrl, '更新清单地址'),
    fetchImpl,
    signal,
  );
  const releasePageUrl =
    typeof release.html_url === 'string' && release.html_url.trim().length > 0
      ? release.html_url.trim()
      : DEFAULT_RELEASES_PAGE_URL;
  const releaseBody = typeof release.body === 'string' ? release.body : '';
  const tempName =
    typeof (rawManifest as Record<string, unknown> | null)?.assetName ===
    'string'
      ? ((rawManifest as Record<string, unknown>).assetName as string).trim()
      : '';
  const explicitDownloadUrl =
    tempName.length > 0 ? findAssetUrl(release, tempName) : undefined;
  return parseManifestObject(
    rawManifest,
    manifestUrl,
    releasePageUrl,
    releaseBody,
    explicitDownloadUrl,
  );
}

export async function checkForUpdate(input: {
  readonly currentVersion: string;
  readonly sourceUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<UpdateCheckResult> {
  const sourceUrl = assertHttpUrl(input.sourceUrl, '更新源地址');
  const payload = await fetchJsonWithTimeout(
    sourceUrl,
    input.fetchImpl,
    input.signal,
  );

  let manifest: ResolvedUpdateManifest;
  if (Array.isArray(payload)) {
    const release = pickLatestStableRelease(payload);
    if (release === null) {
      return {
        status: 'up-to-date',
        latestVersion: input.currentVersion.replace(/^v/i, ''),
      };
    }
    manifest = await resolveReleaseManifest(
      release,
      input.fetchImpl,
      input.signal,
    );
  } else if (isGitHubReleaseObject(payload)) {
    if (payload.draft === true || payload.prerelease === true) {
      return {
        status: 'up-to-date',
        latestVersion: input.currentVersion.replace(/^v/i, ''),
      };
    }
    manifest = await resolveReleaseManifest(
      payload,
      input.fetchImpl,
      input.signal,
    );
  } else {
    manifest = parseManifestObject(
      payload,
      sourceUrl,
      DEFAULT_RELEASES_PAGE_URL,
      '',
    );
  }

  if (compareSemver(manifest.version, input.currentVersion) > 0) {
    return { status: 'update-available', manifest };
  }
  return { status: 'up-to-date', latestVersion: manifest.version };
}

function probeDirWritable(dir: string): { writable: boolean; reason?: string } {
  const probePath = join(
    dir,
    `.qiandu-write-probe-${String(process.pid)}-${String(Date.now())}`,
  );
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probePath, 'ok', 'utf8');
    rmSync(probePath, { force: true });
    return { writable: true };
  } catch (error) {
    try {
      rmSync(probePath, { force: true });
    } catch {
      // Ignore cleanup failure when directory is read-only.
    }
    const message = error instanceof Error ? error.message : String(error);
    return { writable: false, reason: message };
  }
}

export function checkInstallDirWritable(
  portableRoot: string,
  updaterDir: string,
): { readonly writable: boolean; readonly reason?: string } {
  const rootCheck = probeDirWritable(portableRoot);
  if (!rootCheck.writable) {
    return rootCheck;
  }
  return probeDirWritable(updaterDir);
}
