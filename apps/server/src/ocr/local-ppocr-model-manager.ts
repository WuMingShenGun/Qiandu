import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  LOCAL_PPOCR_BUNDLED_DIR_NAME,
  LOCAL_PPOCR_DERIVED_MODELS_SUBDIR,
  LOCAL_PPOCR_MODELS,
  LOCAL_PPOCR_SIDECAR_BINARY_BASENAME,
  LOCAL_PPOCR_TIERS,
  type Clock,
  type LocalModelDownloadResponse,
  type LocalModelsStatusResponse,
  type LocalPpocrDownloadStatus,
  type LocalPpocrModelFileSpec,
  type LocalPpocrModelSource,
  type LocalPpocrTier,
  type LocalPpocrTierManifest,
  type LocalPpocrTierStatus,
} from '@qiandu/shared';
import {
  getDetachedSpawnOption,
  sendProcessTreeSignal,
  terminateProcessTree,
} from '../acp/acp-process-kill.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  validateOcrBaseUrl,
  validateResultJsonUrl,
} from './paddleocr-adapter.ts';

const MAX_REDIRECT_HOPS = 5;
const VERSION_PROBE_TIMEOUT_MS = 5_000;
const DOWNLOAD_REQUEST_TIMEOUT_MS = 300_000;

export class LocalPpocrManagerError extends Error {
  readonly statusCode: number;
  readonly code: 'VALIDATION_ERROR' | 'SUBMISSION_CONFLICT';

  constructor(options: {
    readonly statusCode: number;
    readonly code: 'VALIDATION_ERROR' | 'SUBMISSION_CONFLICT';
    readonly message: string;
  }) {
    super(options.message);
    this.name = 'LocalPpocrManagerError';
    this.statusCode = options.statusCode;
    this.code = options.code;
  }
}

interface LocalPpocrResolvedModelPaths {
  readonly tier: LocalPpocrTier;
  readonly source: Exclude<LocalPpocrModelSource, 'missing'>;
  readonly dir: string;
  readonly detPath: string;
  readonly recPath: string;
  readonly dictPath: string;
  readonly installedBytes: number;
}

export function stripQianduEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^QIANDU_/i.test(key)),
  );
}

const MAX_INFERENCE_YML_BYTES = 1024 * 1024;

async function readResponseTextWithByteCap(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<string> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`${label} 大小超过限制（>${maxBytes} 字节）。`);
    }
  }
  if (!res.body) {
    return '';
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${label} 大小超过限制（>${maxBytes} 字节）。`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function waitForWriteDrain(
  writer: ReturnType<typeof createWriteStream>,
): Promise<void> {
  return new Promise<void>((resolveDrain, rejectDrain) => {
    const cleanup = (): void => {
      writer.off('drain', onDrain);
      writer.off('error', onError);
      writer.off('close', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolveDrain();
    };
    const onError = (err: Error): void => {
      cleanup();
      rejectDrain(err);
    };
    const onClose = (): void => {
      cleanup();
      rejectDrain(new Error('模型文件写入流意外关闭。'));
    };
    writer.once('drain', onDrain);
    writer.once('error', onError);
    writer.once('close', onClose);
  });
}

function isRegularNonEmptyFile(filePath: string): number | null {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= 0) {
    return null;
  }
  return stat.size;
}

function isExecutableFile(filePath: string): boolean {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * Resolves the native ONNX OCR sidecar executable path in priority order:
 * explicit option → configured localOcrBinPath (QIANDU_LOCAL_OCR_BIN) →
 * bundled `local-ocr/` or `resources/local-ocr/` under appRoot / execDir →
 * system PATH.
 * Returns `null` when no executable file can be located on disk.
 */
function locateLocalOcrBinary(
  input: {
    readonly binaryPath?: string;
    readonly localOcrBinPath?: string;
    readonly appRoot?: string;
    readonly executableDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly platform?: NodeJS.Platform;
  } = {},
): string | null {
  const platform = input.platform ?? process.platform;
  const binaryName =
    platform === 'win32'
      ? `${LOCAL_PPOCR_SIDECAR_BINARY_BASENAME}.exe`
      : LOCAL_PPOCR_SIDECAR_BINARY_BASENAME;

  const explicit = input.binaryPath?.trim() || input.localOcrBinPath?.trim();
  if (explicit) {
    const candidate =
      isAbsolute(explicit) || !/[\\/]/.test(explicit) || !input.appRoot
        ? explicit
        : resolve(input.appRoot, explicit);
    if (isAbsolute(candidate) || /[\\/]/.test(candidate)) {
      return isExecutableFile(candidate) ? candidate : null;
    }
    return findBinaryOnPath(candidate, input.env ?? process.env, platform);
  }

  const probeRoots: string[] = [];
  for (const root of [
    input.appRoot,
    input.executableDir ?? dirname(process.execPath),
  ]) {
    if (root && !probeRoots.includes(root)) {
      probeRoots.push(root);
    }
  }
  for (const root of probeRoots) {
    for (const rel of [
      LOCAL_PPOCR_BUNDLED_DIR_NAME,
      join('resources', LOCAL_PPOCR_BUNDLED_DIR_NAME),
    ]) {
      const candidate = join(root, rel, binaryName);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return findBinaryOnPath(binaryName, input.env ?? process.env, platform);
}

function findBinaryOnPath(
  binaryName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  if (!pathValue) {
    return null;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const segment of pathValue.split(delimiter)) {
    const dir = segment.trim();
    if (!dir) continue;
    const candidate = join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function decodeYamlScalar(raw: string): string {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    return inner.replace(
      /\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g,
      (_match, esc: string) => {
        if (esc.startsWith('u')) {
          return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
        }
        switch (esc) {
          case '"':
            return '"';
          case '\\':
            return '\\';
          case '/':
            return '/';
          case 'b':
            return '\b';
          case 'f':
            return '\f';
          case 'n':
            return '\n';
          case 'r':
            return '\r';
          case 't':
            return '\t';
          default:
            return esc;
        }
      },
    );
  }
  return raw;
}

/**
 * Extracts the `character_dict` YAML sequence from PaddleX `inference.yml`
 * and formats it as a `\n`-delimited dictionary file matching `ppocrv6_dict.txt`.
 */
export function extractCharacterDictFromInferenceYml(ymlText: string): string {
  const lines = ymlText.split(/\r?\n/);
  let listStart = -1;
  let keyIndent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = /^(\s*)character_dict\s*:\s*(.*)$/.exec(line);
    if (match) {
      keyIndent = match[1]!.length;
      listStart = i + 1;
      break;
    }
  }

  if (listStart === -1) {
    throw new Error('inference.yml 中未找到 character_dict 字段。');
  }

  const items: string[] = [];
  for (let i = listStart; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0 || rawLine.trimStart().startsWith('#')) {
      continue;
    }
    const lineIndent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trimStart();
    if (!trimmed.startsWith('-')) {
      if (lineIndent <= keyIndent) {
        break;
      }
      break;
    }
    const afterDash = trimmed.slice(1);
    const valuePart = afterDash.startsWith(' ') ? afterDash.slice(1) : '';
    items.push(decodeYamlScalar(valuePart));
  }

  if (items.length === 0) {
    throw new Error('inference.yml 的 character_dict 列表为空。');
  }

  return `${items.join('\n')}\n`;
}

function resolveArtifactDownloadTarget(
  mirrorBaseUrl: string,
  spec: LocalPpocrModelFileSpec,
): {
  readonly url: string;
  readonly extractFromInferenceYml: boolean;
} {
  const parsed = new URL(mirrorBaseUrl);
  const host = parsed.hostname.toLowerCase();

  if (host === 'modelscope.cn' || host === 'www.modelscope.cn') {
    const normalizedBase = parsed.pathname
      .replace(/\/+$/, '')
      .endsWith('/models')
      ? mirrorBaseUrl.replace(/\/+$/, '')
      : `${parsed.origin}/models`;
    if (spec.role === 'dict' && spec.inferenceYmlModelScopePath) {
      return {
        url: `${normalizedBase}/${spec.inferenceYmlModelScopePath}`,
        extractFromInferenceYml: true,
      };
    }
    if (spec.modelScopePath) {
      return {
        url: `${normalizedBase}/${spec.modelScopePath}`,
        extractFromInferenceYml: false,
      };
    }
  }

  if (host === 'huggingface.co' || host === 'hf-mirror.com') {
    if (spec.role === 'dict' && spec.inferenceYmlHuggingFacePath) {
      return {
        url: `${parsed.origin}/${spec.inferenceYmlHuggingFacePath}`,
        extractFromInferenceYml: true,
      };
    }
    if (spec.huggingFacePath) {
      return {
        url: `${parsed.origin}/${spec.huggingFacePath}`,
        extractFromInferenceYml: false,
      };
    }
  }

  return {
    url: `${mirrorBaseUrl.replace(/\/+$/, '')}/${spec.filename}`,
    extractFromInferenceYml: false,
  };
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  mirrorBaseUrl: string,
  signal: AbortSignal,
): Promise<Response> {
  let currentUrl = validateResultJsonUrl(initialUrl, mirrorBaseUrl);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
      const location = res.headers.get('location')!;
      const resolvedNext = new URL(location, currentUrl).toString();
      await res.body?.cancel().catch(() => undefined);
      currentUrl = validateResultJsonUrl(resolvedNext, mirrorBaseUrl);
      continue;
    }
    return res;
  }
  throw new Error('模型下载重定向次数过多。');
}

function checkDirectoryHasAllFiles(
  dir: string,
  tierManifest: LocalPpocrTierManifest,
): {
  readonly detPath: string;
  readonly recPath: string;
  readonly dictPath: string;
  readonly installedBytes: number;
} | null {
  const detSpec = tierManifest.files.find((f) => f.role === 'det')!;
  const recSpec = tierManifest.files.find((f) => f.role === 'rec')!;
  const dictSpec = tierManifest.files.find((f) => f.role === 'dict')!;
  const detPath = join(dir, detSpec.filename);
  const recPath = join(dir, recSpec.filename);
  const dictPath = join(dir, dictSpec.filename);
  const detSize = isRegularNonEmptyFile(detPath);
  const recSize = isRegularNonEmptyFile(recPath);
  const dictSize = isRegularNonEmptyFile(dictPath);
  if (detSize === null || recSize === null || dictSize === null) {
    return null;
  }
  return {
    detPath,
    recPath,
    dictPath,
    installedBytes: detSize + recSize + dictSize,
  };
}

function createIdleDownloadStatus(): LocalPpocrDownloadStatus {
  return {
    state: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    currentFile: null,
    error: null,
    updatedAt: null,
  };
}

export async function probeLocalOcrBinaryVersion(
  binaryPath: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new DOMException('Version probe aborted.', 'AbortError');
  }
  let childProcess: ChildProcess | null = null;
  let exitPromise = Promise.resolve();
  let timeoutHandle: NodeJS.Timeout | null = null;
  try {
    return await new Promise<string>((resolvePromise, rejectPromise) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const child = spawn(binaryPath, ['--version'], {
        detached: getDetachedSpawnOption(),
        env: stripQianduEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      childProcess = child;
      exitPromise = new Promise<void>((done) => {
        child.once('exit', () => done());
        child.once('error', () => done());
      });
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        sendProcessTreeSignal(child, 'SIGKILL');
      }, VERSION_PROBE_TIMEOUT_MS);
      timeoutHandle.unref();
      const onAbort = () => sendProcessTreeSignal(child, 'SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 4096) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });

      let spawnErr: Error | null = null;
      child.once('error', (err) => {
        spawnErr = err;
      });
      child.once('close', (code) => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          rejectPromise(
            new DOMException('Version probe aborted.', 'AbortError'),
          );
        } else if (spawnErr) {
          rejectPromise(spawnErr);
        } else if (timedOut) {
          rejectPromise(new Error('本地 OCR 运行时 --version 检测超时。'));
        } else if (code !== 0) {
          rejectPromise(
            new Error(
              `本地 OCR 运行时返回异常退出码 ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
            ),
          );
        } else {
          resolvePromise(stdout.trim() || 'ok');
        }
      });
    });
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    const child = childProcess as ChildProcess | null;
    if (child) {
      await terminateProcessTree({
        child,
        exitPromise,
        isAlive: () =>
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null,
      });
    }
  }
}

interface ActiveDownloadEntry {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

interface LocalPpocrModelManagerOptions {
  readonly dataDir: DataDirLayout;
  readonly appRoot: string;
  readonly localOcrBinPath?: string;
  readonly localOcrModelDir?: string;
  readonly executableDir?: string;
  readonly clock: Clock;
  readonly redactor: SecretRedactor;
  readonly manifest?: Readonly<Record<LocalPpocrTier, LocalPpocrTierManifest>>;
}

export function createLocalPpocrModelManager(
  options: LocalPpocrModelManagerOptions,
) {
  const {
    dataDir,
    appRoot,
    localOcrBinPath,
    localOcrModelDir,
    executableDir,
    clock,
    redactor,
  } = options;
  const manifest = options.manifest ?? LOCAL_PPOCR_MODELS;

  const downloadStatuses: Record<LocalPpocrTier, LocalPpocrDownloadStatus> = {
    small: createIdleDownloadStatus(),
    medium: createIdleDownloadStatus(),
  };
  const activeDownloads = new Map<LocalPpocrTier, ActiveDownloadEntry>();
  let shuttingDown = false;

  function locateBinary(): string | null {
    return locateLocalOcrBinary({
      localOcrBinPath,
      appRoot,
      executableDir,
    });
  }

  function derivedModelsRoot(): string {
    return dataDir.resolveRelative('derived', LOCAL_PPOCR_DERIVED_MODELS_SUBDIR)
      .absolutePath;
  }

  function derivedTierDir(tier: LocalPpocrTier): string {
    return dataDir.resolveRelative(
      'derived',
      LOCAL_PPOCR_DERIVED_MODELS_SUBDIR,
      tier,
    ).absolutePath;
  }

  function bundledCandidateDirs(tier: LocalPpocrTier): string[] {
    const dirs: string[] = [];
    if (localOcrModelDir?.trim()) {
      const configured = localOcrModelDir.trim();
      dirs.push(join(configured, tier), configured);
    }
    const probeRoots: string[] = [];
    for (const root of [appRoot, executableDir ?? dirname(process.execPath)]) {
      if (root && !probeRoots.includes(root)) {
        probeRoots.push(root);
      }
    }
    for (const root of probeRoots) {
      dirs.push(
        join(root, LOCAL_PPOCR_BUNDLED_DIR_NAME, 'models', tier),
        join(root, 'resources', LOCAL_PPOCR_BUNDLED_DIR_NAME, 'models', tier),
      );
    }
    return dirs;
  }

  function resolveBundledTier(
    tier: LocalPpocrTier,
  ): LocalPpocrResolvedModelPaths | null {
    const tierManifest = manifest[tier];
    for (const dir of bundledCandidateDirs(tier)) {
      const found = checkDirectoryHasAllFiles(dir, tierManifest);
      if (found) {
        return { tier, source: 'bundled', dir, ...found };
      }
    }
    return null;
  }

  function resolveDerivedTier(
    tier: LocalPpocrTier,
  ): LocalPpocrResolvedModelPaths | null {
    const dir = derivedTierDir(tier);
    const found = checkDirectoryHasAllFiles(dir, manifest[tier]);
    if (!found) return null;
    return { tier, source: 'derived', dir, ...found };
  }

  function resolveCustomTier(
    tier: LocalPpocrTier,
    customModelDir?: string,
  ): LocalPpocrResolvedModelPaths | null {
    const trimmed = customModelDir?.trim() ?? '';
    if (!trimmed) return null;
    const tierManifest = manifest[tier];
    for (const candidate of [join(trimmed, tier), trimmed]) {
      const found = checkDirectoryHasAllFiles(candidate, tierManifest);
      if (found) {
        return { tier, source: 'custom', dir: candidate, ...found };
      }
    }
    return null;
  }

  /**
   * Lookup priority: custom → derived (`derived/ocr-models/<tier>/`) → bundled.
   */
  function resolveTierModelPaths(
    tier: LocalPpocrTier,
    customModelDir?: string,
  ): LocalPpocrResolvedModelPaths | null {
    return (
      resolveCustomTier(tier, customModelDir) ??
      resolveDerivedTier(tier) ??
      resolveBundledTier(tier)
    );
  }

  function isTierReady(tier: LocalPpocrTier, customModelDir?: string): boolean {
    return (
      locateBinary() !== null &&
      resolveTierModelPaths(tier, customModelDir) !== null
    );
  }

  function isBundledSmallReady(): boolean {
    return locateBinary() !== null && resolveBundledTier('small') !== null;
  }

  function buildTierStatus(
    tier: LocalPpocrTier,
    customModelDir?: string,
  ): LocalPpocrTierStatus {
    const tierManifest = manifest[tier];
    const resolved = resolveTierModelPaths(tier, customModelDir);
    const derived = resolveDerivedTier(tier);
    const bundled = resolveBundledTier(tier);
    return {
      tier,
      displayName: tierManifest.displayName,
      ready: resolved !== null,
      source: resolved?.source ?? 'missing',
      activeDir: resolved?.dir ?? null,
      derivedPresent: derived !== null,
      bundledPresent: bundled !== null,
      totalBytes: tierManifest.totalBytes,
      installedBytes: resolved?.installedBytes ?? 0,
      download: { ...downloadStatuses[tier] },
    };
  }

  async function getStatus(
    customModelDir?: string,
    signal?: AbortSignal,
  ): Promise<LocalModelsStatusResponse> {
    const runtimePath = locateBinary();
    let runtimeVersion: string | null = null;
    let runtimeReady = false;
    if (runtimePath !== null) {
      try {
        runtimeVersion = await probeLocalOcrBinaryVersion(runtimePath, signal);
        runtimeReady = true;
      } catch {
        runtimeReady = false;
        runtimeVersion = null;
      }
    }
    return {
      runtimeReady,
      runtimePath,
      runtimeVersion,
      defaultMirrorUrl: DEFAULT_LOCAL_PPOCR_MIRROR_URL,
      tiers: LOCAL_PPOCR_TIERS.map((tier) =>
        buildTierStatus(tier, customModelDir),
      ),
    };
  }

  function setDownloadStatus(
    tier: LocalPpocrTier,
    patch: Partial<LocalPpocrDownloadStatus>,
  ): void {
    downloadStatuses[tier] = {
      ...downloadStatuses[tier],
      ...patch,
      updatedAt: clock.toIsoString(),
    };
  }

  async function runDownloadTask(
    tier: LocalPpocrTier,
    mirrorBaseUrl: string,
    controller: AbortController,
  ): Promise<void> {
    const tierManifest = manifest[tier];
    const rootDir = derivedModelsRoot();
    mkdirSync(rootDir, { recursive: true });
    const stagingDir = join(
      rootDir,
      `.staging-${tier}-${randomBytes(6).toString('hex')}`,
    );
    mkdirSync(stagingDir, { recursive: true });
    const targetDir = derivedTierDir(tier);
    const totalBytes = tierManifest.totalBytes;
    let completedBytes = 0;

    try {
      for (const spec of tierManifest.files) {
        if (controller.signal.aborted) {
          throw new DOMException('Download canceled', 'AbortError');
        }
        const artifact = resolveArtifactDownloadTarget(mirrorBaseUrl, spec);
        setDownloadStatus(tier, {
          state: 'downloading',
          currentFile: spec.filename,
          downloadedBytes: completedBytes,
          totalBytes,
          percent:
            totalBytes > 0
              ? Math.min(99, Math.round((completedBytes / totalBytes) * 100))
              : 0,
          error: null,
        });

        const timeoutSignal = AbortSignal.timeout(DOWNLOAD_REQUEST_TIMEOUT_MS);
        const combinedSignal = AbortSignal.any([
          controller.signal,
          timeoutSignal,
        ]);

        const res = await fetchWithSafeRedirects(
          artifact.url,
          mirrorBaseUrl,
          combinedSignal,
        );
        if (!res.ok || !res.body) {
          throw new Error(
            `下载 ${spec.filename} 失败：HTTP ${res.status}（${artifact.url}）`,
          );
        }

        const destPath = join(stagingDir, spec.filename);
        if (artifact.extractFromInferenceYml) {
          const ymlText = await readResponseTextWithByteCap(
            res,
            MAX_INFERENCE_YML_BYTES,
            'inference.yml',
          );
          if (spec.inferenceYmlSha256) {
            const ymlDigest = createHash('sha256')
              .update(ymlText, 'utf8')
              .digest('hex');
            if (ymlDigest !== spec.inferenceYmlSha256) {
              throw new Error(
                `SHA-256 校验失败：inference.yml 期望 ${spec.inferenceYmlSha256}，实际 ${ymlDigest}`,
              );
            }
          }
          const dictText = extractCharacterDictFromInferenceYml(ymlText);
          const dictBytes = Buffer.from(dictText, 'utf8');
          const dictDigest = createHash('sha256')
            .update(dictBytes)
            .digest('hex');
          if (dictDigest !== spec.sha256) {
            throw new Error(
              `SHA-256 校验失败：${spec.filename} 期望 ${spec.sha256}，实际 ${dictDigest}`,
            );
          }
          writeFileSync(destPath, dictBytes);
          completedBytes += dictBytes.byteLength;
        } else {
          const hash = createHash('sha256');
          const writer = createWriteStream(destPath);
          let fileBytes = 0;
          try {
            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (controller.signal.aborted) {
                throw new DOMException('Download canceled', 'AbortError');
              }
              const chunk = Buffer.from(value);
              hash.update(chunk);
              fileBytes += chunk.byteLength;
              const ok = writer.write(chunk);
              if (!ok) {
                await waitForWriteDrain(writer);
              }
              const overall = completedBytes + fileBytes;
              setDownloadStatus(tier, {
                state: 'downloading',
                currentFile: spec.filename,
                downloadedBytes: overall,
                totalBytes,
                percent:
                  totalBytes > 0
                    ? Math.min(99, Math.round((overall / totalBytes) * 100))
                    : 0,
              });
            }
            await new Promise<void>((resolveWrite, rejectWrite) => {
              writer.end((err?: Error | null) =>
                err ? rejectWrite(err) : resolveWrite(),
              );
            });
          } catch (err) {
            writer.destroy();
            throw err;
          }

          setDownloadStatus(tier, {
            state: 'verifying',
            currentFile: spec.filename,
            downloadedBytes: completedBytes + fileBytes,
            totalBytes,
          });
          const actualDigest = hash.digest('hex');
          if (actualDigest !== spec.sha256) {
            throw new Error(
              `SHA-256 校验失败：${spec.filename} 期望 ${spec.sha256}，实际 ${actualDigest}`,
            );
          }
          completedBytes += fileBytes;
        }
      }

      // Atomic promotion: swap existing target to temporary backup so failed rename rolls back.
      const backupDir = join(
        rootDir,
        `.backup-${tier}-${randomBytes(6).toString('hex')}`,
      );
      const hadExisting = existsSync(targetDir);
      if (hadExisting) {
        renameSync(targetDir, backupDir);
      }
      try {
        renameSync(stagingDir, targetDir);
      } catch (swapErr) {
        if (hadExisting && existsSync(backupDir)) {
          renameSync(backupDir, targetDir);
        }
        throw swapErr;
      }
      if (hadExisting && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true });
      }

      setDownloadStatus(tier, {
        state: 'completed',
        currentFile: null,
        downloadedBytes: completedBytes,
        totalBytes: Math.max(totalBytes, completedBytes),
        percent: 100,
        error: null,
      });
    } catch (error) {
      rmSync(stagingDir, { recursive: true, force: true });
      if (controller.signal.aborted) {
        setDownloadStatus(tier, {
          state: 'canceled',
          currentFile: null,
          error: '下载已取消。',
        });
      } else {
        const message =
          error instanceof Error ? error.message : '模型下载失败。';
        setDownloadStatus(tier, {
          state: 'error',
          currentFile: null,
          error: redactor.redact(message),
        });
      }
    } finally {
      activeDownloads.delete(tier);
    }
  }

  async function startDownload(
    tier: LocalPpocrTier,
    mirrorUrlInput?: string,
    customModelDir?: string,
  ): Promise<LocalModelDownloadResponse> {
    if (shuttingDown) {
      throw new LocalPpocrManagerError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: '服务正在关闭，无法启动模型下载。',
      });
    }
    if (activeDownloads.has(tier)) {
      throw new LocalPpocrManagerError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: `PP-OCRv6 ${tier} 模型正在下载中，请勿重复提交。`,
      });
    }

    const rawMirror =
      mirrorUrlInput?.trim() && mirrorUrlInput.trim().length > 0
        ? mirrorUrlInput.trim()
        : DEFAULT_LOCAL_PPOCR_MIRROR_URL;
    let validatedMirrorUrl: string;
    try {
      validatedMirrorUrl = validateOcrBaseUrl(rawMirror);
    } catch (error) {
      throw new LocalPpocrManagerError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message:
          error instanceof Error ? error.message : '模型下载镜像地址不合法。',
      });
    }

    const controller = new AbortController();
    setDownloadStatus(tier, {
      state: 'downloading',
      downloadedBytes: 0,
      totalBytes: manifest[tier].totalBytes,
      percent: 0,
      currentFile: manifest[tier].files[0].filename,
      error: null,
    });
    const promise = runDownloadTask(tier, validatedMirrorUrl, controller);
    activeDownloads.set(tier, { controller, promise });

    return {
      tier,
      download: { ...downloadStatuses[tier] },
      status: await getStatus(customModelDir),
    };
  }

  async function waitForDownload(tier: LocalPpocrTier): Promise<void> {
    const entry = activeDownloads.get(tier);
    if (entry) {
      await entry.promise;
    }
  }

  async function cancelDownload(
    tier?: LocalPpocrTier,
    customModelDir?: string,
  ): Promise<LocalModelsStatusResponse> {
    const targets: LocalPpocrTier[] = tier
      ? [tier]
      : [...activeDownloads.keys()];
    const waiters: Promise<void>[] = [];
    for (const target of targets) {
      const entry = activeDownloads.get(target);
      if (entry) {
        entry.controller.abort(
          new DOMException('User canceled model download', 'AbortError'),
        );
        waiters.push(entry.promise);
      }
    }
    await Promise.allSettled(waiters);
    return getStatus(customModelDir);
  }

  async function deleteDerivedTier(
    tier: LocalPpocrTier,
    customModelDir?: string,
  ): Promise<LocalModelsStatusResponse> {
    if (activeDownloads.has(tier)) {
      throw new LocalPpocrManagerError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: `PP-OCRv6 ${tier} 模型正在下载中，请先取消下载再删除。`,
      });
    }
    const targetDir = derivedTierDir(tier);
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    const rootDir = derivedModelsRoot();
    if (existsSync(rootDir)) {
      const stagingPrefix = `.staging-${tier}-`;
      const backupPrefix = `.backup-${tier}-`;
      for (const entry of readdirSync(rootDir)) {
        if (entry.startsWith(stagingPrefix) || entry.startsWith(backupPrefix)) {
          rmSync(join(rootDir, entry), { recursive: true, force: true });
        }
      }
    }
    downloadStatuses[tier] = createIdleDownloadStatus();
    return getStatus(customModelDir);
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    const waiters: Promise<void>[] = [];
    for (const entry of activeDownloads.values()) {
      entry.controller.abort(
        new DOMException('Server shutting down', 'AbortError'),
      );
      waiters.push(entry.promise);
    }
    await Promise.allSettled(waiters);
  }

  return {
    locateBinary,
    isTierReady,
    isBundledSmallReady,
    resolveTierModelPaths,
    getStatus,
    startDownload,
    waitForDownload,
    cancelDownload,
    deleteDerivedTier,
    shutdown,
  };
}

export type LocalPpocrModelManager = ReturnType<
  typeof createLocalPpocrModelManager
>;
