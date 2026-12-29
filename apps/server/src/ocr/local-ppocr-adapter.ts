import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LOCAL_PPOCR_TIER, type LocalPpocrTier } from '@qiandu/shared';
import {
  getDetachedSpawnOption,
  sendProcessTreeSignal,
  terminateProcessTree,
} from '../acp/acp-process-kill.ts';
import {
  probeLocalOcrBinaryVersion,
  type LocalPpocrModelManager,
} from './local-ppocr-model-manager.ts';
import {
  OcrEngineError,
  type OcrEngine,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
  type OcrRuntimeConfig,
  type OcrTestConnectionResult,
} from './ocr-engine.ts';
import {
  buildNormalizedLayoutFromLines,
  type DetectedLineInput,
} from './wordbox-layout.ts';

const DEFAULT_LOCAL_OCR_TIMEOUT_MS = 120_000;
const MAX_SIDE_STDOUT_BYTES = 16 * 1024 * 1024;

function stripQianduEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^QIANDU_/i.test(key)),
  );
}

function defaultCpuThreads(): number {
  const cpus =
    typeof availableParallelism === 'function' ? availableParallelism() : 2;
  return Math.max(1, Math.min(4, Math.floor(cpus / 2) || 1));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractLineEntry(raw: unknown): DetectedLineInput | null {
  if (!isRecord(raw)) {
    return null;
  }
  const text =
    typeof raw.text === 'string'
      ? raw.text
      : typeof raw.rec_text === 'string'
        ? raw.rec_text
        : '';
  if (text.trim().length === 0) {
    return null;
  }
  const rawScore = raw.score ?? raw.confidence;
  const confidence =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? rawScore
      : undefined;

  let box: unknown =
    raw.box ?? raw.polygon ?? raw.poly ?? raw.bbox ?? raw.bounding_box;
  if (
    isRecord(box) &&
    'x1' in box &&
    'y1' in box &&
    'x2' in box &&
    'y2' in box
  ) {
    const { x1, y1, x2, y2 } = box;
    if (
      typeof x1 === 'number' &&
      typeof y1 === 'number' &&
      typeof x2 === 'number' &&
      typeof y2 === 'number'
    ) {
      box = [x1, y1, x2, y2];
    }
  }
  if (!box) {
    return null;
  }
  return { text, box, ...(confidence !== undefined ? { confidence } : {}) };
}

function parseSidecarJsonOutput(
  rawStdout: string,
  fallbackWidth: number,
  fallbackHeight: number,
): {
  readonly lines: readonly DetectedLineInput[];
  readonly width: number;
  readonly height: number;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (error) {
    throw new OcrEngineError({
      category: 'upstream',
      code: 'UPSTREAM_ERROR',
      retryable: false,
      message: `本地 PP-OCRv6 侧车返回了非法 JSON：${error instanceof Error ? error.message : String(error)}`,
    });
  }

  let width = fallbackWidth;
  let height = fallbackHeight;
  let rawList: unknown[] = [];

  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (isRecord(parsed)) {
    if (
      typeof parsed.width === 'number' &&
      Number.isFinite(parsed.width) &&
      parsed.width > 0
    ) {
      width = parsed.width;
    }
    if (
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.height) &&
      parsed.height > 0
    ) {
      height = parsed.height;
    }
    if (Array.isArray(parsed.lines)) {
      rawList = parsed.lines;
    } else if (Array.isArray(parsed.text_regions)) {
      rawList = parsed.text_regions;
    } else if (Array.isArray(parsed.results)) {
      rawList = parsed.results;
    }
  }

  const lines: DetectedLineInput[] = [];
  for (const item of rawList) {
    const entry = extractLineEntry(item);
    if (entry) {
      lines.push(entry);
    }
  }
  return { lines, width, height };
}

interface LocalPpocrAdapterOptions {
  readonly modelManager: LocalPpocrModelManager;
  readonly tempDir?: string;
  readonly threads?: number;
  readonly timeoutMs?: number;
}

export function createLocalPpocrAdapter(
  options: LocalPpocrAdapterOptions,
): OcrEngine {
  const { modelManager } = options;
  const baseTempDir = options.tempDir ?? join(tmpdir(), 'qiandu-local-ocr');
  const threads =
    options.threads !== undefined && options.threads >= 1
      ? Math.floor(options.threads)
      : defaultCpuThreads();

  function tierLabel(tier: LocalPpocrTier): string {
    return `PP-OCRv6-${tier}`;
  }

  function isConfigured(config: OcrRuntimeConfig): boolean {
    const tier = config.tier ?? DEFAULT_LOCAL_PPOCR_TIER;
    return modelManager.isTierReady(tier, config.modelDir);
  }

  async function recognizePage(
    input: OcrRecognizePageInput,
    signal?: AbortSignal,
  ): Promise<OcrRecognizePageResult> {
    if (signal?.aborted) {
      throw new OcrEngineError({
        category: 'task_failed',
        code: 'TASK_FAILED',
        message: '本地 PP-OCRv6 识别已取消。',
        isAbort: true,
      });
    }

    const tier = input.config.tier ?? DEFAULT_LOCAL_PPOCR_TIER;
    const binaryPath = modelManager.locateBinary();
    if (!binaryPath) {
      throw new OcrEngineError({
        category: 'model_unavailable',
        code: 'MODEL_UNAVAILABLE',
        retryable: false,
        message:
          '未检测到本地 PP-OCRv6 推理运行时（qiandu-local-ocr），请安装内置运行时或设置 QIANDU_LOCAL_OCR_BIN。',
      });
    }

    const modelPaths = modelManager.resolveTierModelPaths(
      tier,
      input.config.modelDir,
    );
    if (!modelPaths) {
      throw new OcrEngineError({
        category: 'model_unavailable',
        code: 'MODEL_UNAVAILABLE',
        retryable: false,
        message: `本地 PP-OCRv6 (${tier}) 模型文件缺失，请先在「设置 → OCR 设置」中下载或指定模型目录。`,
      });
    }

    const runDir = join(baseTempDir, `run-${randomBytes(6).toString('hex')}`);
    mkdirSync(runDir, { recursive: true });
    const imagePath = join(runDir, 'page.png');
    writeFileSync(imagePath, input.imageBytes);

    const timeoutMs =
      options.timeoutMs ??
      input.config.timeoutMs ??
      DEFAULT_LOCAL_OCR_TIMEOUT_MS;
    let childProcess: ChildProcess | null = null;
    let exitPromise = Promise.resolve();
    let timeoutHandle: NodeJS.Timeout | null = null;

    try {
      const rawStdout = await new Promise<string>((resolveOut, rejectOut) => {
        if (signal?.aborted) {
          rejectOut(
            new OcrEngineError({
              category: 'task_failed',
              code: 'TASK_FAILED',
              message: '本地 PP-OCRv6 识别已取消。',
              isAbort: true,
            }),
          );
          return;
        }
        const args = [
          '--det',
          modelPaths.detPath,
          '--rec',
          modelPaths.recPath,
          '--dict',
          modelPaths.dictPath,
          '--image',
          imagePath,
          '--threads',
          String(threads),
          '--format',
          'json',
        ];
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let overflow = false;
        let spawnErr: Error | null = null;

        const child = spawn(binaryPath, args, {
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
        }, timeoutMs);
        timeoutHandle.unref();
        const onAbort = () => sendProcessTreeSignal(child, 'SIGKILL');
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length + chunk.length > MAX_SIDE_STDOUT_BYTES) {
            overflow = true;
            sendProcessTreeSignal(child, 'SIGKILL');
            return;
          }
          stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 16_384) {
            stderr += chunk.toString('utf8');
          }
        });
        child.once('error', (error) => {
          spawnErr = error;
        });
        child.once('close', (code) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            rejectOut(
              new OcrEngineError({
                category: 'task_failed',
                code: 'TASK_FAILED',
                message: '本地 PP-OCRv6 识别已取消。',
                isAbort: true,
              }),
            );
          } else if (spawnErr) {
            rejectOut(
              new OcrEngineError({
                category: 'model_unavailable',
                code: 'MODEL_UNAVAILABLE',
                retryable: false,
                message: `启动本地 PP-OCRv6 运行时失败：${spawnErr.message}`,
              }),
            );
          } else if (timedOut) {
            rejectOut(
              new OcrEngineError({
                category: 'task_failed',
                code: 'TASK_FAILED',
                retryable: true,
                isTimeout: true,
                message: `本地 PP-OCRv6 推理超时（>${timeoutMs}ms）。`,
              }),
            );
          } else if (overflow) {
            rejectOut(
              new OcrEngineError({
                category: 'task_failed',
                code: 'TASK_FAILED',
                retryable: false,
                message: '本地 PP-OCRv6 输出超出大小限制。',
              }),
            );
          } else if (code !== 0) {
            rejectOut(
              new OcrEngineError({
                category: 'task_failed',
                code: 'TASK_FAILED',
                retryable: true,
                message: `本地 PP-OCRv6 退出码异常（${String(code)}）：${stderr.trim() || '未知错误'}`,
              }),
            );
          } else {
            resolveOut(stdout);
          }
        });
      });

      const parsed = parseSidecarJsonOutput(
        rawStdout,
        input.imageWidth,
        input.imageHeight,
      );
      const layout = buildNormalizedLayoutFromLines({
        lines: parsed.lines,
        fallbackWidth: parsed.width,
        fallbackHeight: parsed.height,
      });

      return {
        canonicalText: layout.canonicalText,
        paragraphs: layout.paragraphs,
        wordBoxes: layout.wordBoxes,
        pageWidth: layout.pageWidth,
        pageHeight: layout.pageHeight,
        model: tierLabel(tier),
      };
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
      rmSync(runDir, { recursive: true, force: true });
    }
  }

  async function testConnection(
    config: OcrRuntimeConfig,
    signal?: AbortSignal,
  ): Promise<OcrTestConnectionResult> {
    const startedAt = Date.now();
    const tier = config.tier ?? DEFAULT_LOCAL_PPOCR_TIER;
    const model = tierLabel(tier);
    const binaryPath = modelManager.locateBinary();
    if (!binaryPath) {
      return {
        ok: false,
        engine: 'local_ppocr',
        model,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCategory: 'model_unavailable',
        message:
          '未检测到本地 PP-OCRv6 运行时（qiandu-local-ocr），请确认已随包内置或通过 QIANDU_LOCAL_OCR_BIN 指定路径。',
      };
    }

    let version: string;
    try {
      version = await probeLocalOcrBinaryVersion(binaryPath, signal);
    } catch (error) {
      return {
        ok: false,
        engine: 'local_ppocr',
        model,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCategory: 'model_unavailable',
        message: `本地 PP-OCRv6 运行时自检失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const modelPaths = modelManager.resolveTierModelPaths(
      tier,
      config.modelDir,
    );
    if (!modelPaths) {
      return {
        ok: false,
        engine: 'local_ppocr',
        model,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCategory: 'model_unavailable',
        message: `运行时就绪（${version}），但 ${model} 模型文件尚未安装。请先一键下载或填写自定义模型目录。`,
      };
    }

    return {
      ok: true,
      engine: 'local_ppocr',
      model,
      latencyMs: Math.max(0, Date.now() - startedAt),
      message: `本地 PP-OCRv6 就绪：${version}，模型来源=${modelPaths.source}（${modelPaths.dir}）`,
    };
  }

  return {
    kind: 'local_ppocr',
    isConfigured,
    recognizePage,
    testConnection,
  };
}
