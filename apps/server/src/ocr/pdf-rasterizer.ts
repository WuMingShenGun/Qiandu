import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_OCR_DPI, MIN_OCR_DPI } from '@qiandu/shared';
import { OcrEngineError } from './ocr-engine.ts';
import {
  getDetachedSpawnOption,
  sendProcessTreeSignal,
  terminateProcessTree,
} from '../acp/acp-process-kill.ts';

const DEFAULT_RASTERIZE_TIMEOUT_MS = 60_000;

function stripQianduEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^QIANDU_/i.test(key)),
  );
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

interface RasterizePdfPageInput {
  readonly crop?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly pdfPath: string;
  readonly pageNumber: number;
  readonly dpi: number;
  readonly tempDir: string;
  readonly signal?: AbortSignal;
  readonly binaryPath?: string;
  readonly pdftoppmPath?: string;
  readonly appRoot?: string;
  readonly timeoutMs?: number;
}

/**
 * Resolves the pdftoppm executable in priority order: explicit binaryPath,
 * configured pdftoppmPath / QIANDU_PDFTOPPM_PATH, bundled Poppler layouts
 * relative to appRoot or the running executable directory, then system PATH.
 */
export function resolvePdftoppmBinary(
  input: {
    readonly binaryPath?: string;
    readonly pdftoppmPath?: string;
    readonly appRoot?: string;
    readonly executableDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  const explicit = input.binaryPath?.trim();
  if (explicit) {
    return explicit;
  }

  const env = input.env ?? process.env;
  const configured =
    input.pdftoppmPath?.trim() || env.QIANDU_PDFTOPPM_PATH?.trim();
  if (configured) {
    if (isAbsolute(configured) || !/[\\/]/.test(configured) || !input.appRoot) {
      return configured;
    }
    return resolve(input.appRoot, configured);
  }

  const platform = input.platform ?? process.platform;
  const binaryName = platform === 'win32' ? 'pdftoppm.exe' : 'pdftoppm';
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
    for (const relativeDir of [
      'poppler',
      join('poppler', 'bin'),
      join('poppler', 'Library', 'bin'),
    ]) {
      const candidate = join(root, relativeDir, binaryName);
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
  }
  return 'pdftoppm';
}

interface RasterizedPdfPage {
  readonly pngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
}

export function readPngDimensions(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
} {
  if (pngBytes.byteLength < 24) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: 'Rasterized PNG buffer is too small to contain an IHDR header.',
    });
  }
  const buf = Buffer.from(
    pngBytes.buffer,
    pngBytes.byteOffset,
    pngBytes.byteLength,
  );
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: 'Rasterized output is not a valid PNG image.',
    });
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new OcrEngineError({
      category: 'task_failed',
      message: `Unexpected PNG first chunk "${chunkType}" (expected IHDR).`,
    });
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: `Invalid PNG dimensions: ${width}x${height}.`,
    });
  }
  return { width, height };
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('PDF rasterization was aborted.', 'AbortError');
}

function cleanupRunDirectory(runTempDir: string): void {
  try {
    rmSync(runTempDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup in finally.
  }
}

/**
 * Rasterizes a single 1-based PDF page to PNG via `pdftoppm -png -r <dpi> -f <p> -l <p> -singlefile`,
 * enforcing a finite per-page timeout, clean SIGKILL + exit/close teardown on AbortSignal,
 * and isolated per-invocation subdirectories under `tempDir/<runId>/`.
 */
export async function rasterizePdfPage(
  input: RasterizePdfPageInput,
): Promise<RasterizedPdfPage> {
  const { pdfPath, pageNumber, dpi, tempDir, signal } = input;
  const binaryPath = resolvePdftoppmBinary({
    binaryPath: input.binaryPath,
    pdftoppmPath: input.pdftoppmPath,
    appRoot: input.appRoot,
  });
  const timeoutMs = input.timeoutMs ?? DEFAULT_RASTERIZE_TIMEOUT_MS;

  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: `Invalid page number for rasterization: ${String(pageNumber)}`,
    });
  }
  if (!Number.isInteger(dpi) || dpi < MIN_OCR_DPI || dpi > MAX_OCR_DPI) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: `Invalid rasterization DPI ${String(dpi)} (expected ${MIN_OCR_DPI}-${MAX_OCR_DPI}).`,
    });
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new OcrEngineError({
      category: 'task_failed',
      message: `Invalid rasterization timeoutMs: ${String(timeoutMs)}`,
    });
  }

  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const runId = `run-${pageNumber}-${randomBytes(6).toString('hex')}`;
  const runTempDir = join(tempDir, runId);
  mkdirSync(runTempDir, { recursive: true });
  const outPrefix = join(runTempDir, `page-${pageNumber}`);
  const expectedPngPath = `${outPrefix}.png`;
  let childProcess: ChildProcess | null = null;
  let exitPromise = Promise.resolve();
  let groupTimeout: NodeJS.Timeout | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError(signal));
        return;
      }

      const args = [
        '-r',
        String(dpi),
        '-f',
        String(pageNumber),
        '-l',
        String(pageNumber),
        ...(input.crop
          ? [
              '-x',
              String(input.crop.x),
              '-y',
              String(input.crop.y),
              '-W',
              String(input.crop.width),
              '-H',
              String(input.crop.height),
            ]
          : []),
        '-png',
        '-singlefile',
        pdfPath,
        outPrefix,
      ];

      let timedOut = false;
      let tooLarge = false;
      let outputBytes = 0;
      let stderr = '';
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
      groupTimeout = setTimeout(() => {
        timedOut = true;
        sendProcessTreeSignal(child, 'SIGKILL');
      }, timeoutMs);
      groupTimeout.unref();
      const onAbort = () => sendProcessTreeSignal(child, 'SIGKILL');
      signal?.addEventListener('abort', onAbort, { once: true });
      const recordOutput = (chunk: Buffer, errorOutput: boolean) => {
        outputBytes += chunk.length;
        if (outputBytes > 1024 * 1024) {
          tooLarge = true;
          sendProcessTreeSignal(child, 'SIGKILL');
        } else if (errorOutput) stderr += chunk.toString('utf8');
      };
      child.stdout?.on('data', (chunk: Buffer) => recordOutput(chunk, false));
      child.stderr?.on('data', (chunk: Buffer) => recordOutput(chunk, true));
      let spawnError: Error | null = null;
      child.once('error', (error: NodeJS.ErrnoException) => {
        spawnError = new OcrEngineError({
          category: 'task_failed',
          message:
            error.code === 'ENOENT'
              ? 'pdftoppm binary not found. Install poppler-utils to enable scanned-page OCR rasterization.'
              : `pdftoppm failed on page ${pageNumber}: ${error.message}`,
          retryable: false,
        });
      });
      child.once('close', (code) => {
        if (groupTimeout) clearTimeout(groupTimeout);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) reject(createAbortError(signal));
        else if (spawnError) reject(spawnError);
        else if (timedOut)
          reject(
            new OcrEngineError({
              category: 'task_failed',
              message: `pdftoppm timed out after ${timeoutMs}ms on page ${pageNumber}.`,
              retryable: true,
              isTimeout: true,
            }),
          );
        else if (code !== 0 || tooLarge)
          reject(
            new OcrEngineError({
              category: 'task_failed',
              message: `pdftoppm failed on page ${pageNumber}: ${tooLarge ? 'output exceeded 1 MiB' : stderr.trim() || String(code)}`,
              retryable: true,
            }),
          );
        else resolve();
      });
    });

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    if (!existsSync(expectedPngPath)) {
      throw new OcrEngineError({
        category: 'task_failed',
        message: `pdftoppm completed without generating expected PNG for page ${pageNumber}.`,
        retryable: true,
      });
    }

    const fileBuf = readFileSync(expectedPngPath);
    const pngBytes = new Uint8Array(
      fileBuf.buffer,
      fileBuf.byteOffset,
      fileBuf.byteLength,
    );
    const { width, height } = readPngDimensions(pngBytes);

    return {
      pngBytes,
      width,
      height,
      dpi,
    };
  } finally {
    if (groupTimeout) clearTimeout(groupTimeout);
    const child = childProcess as ChildProcess | null;
    if (child)
      await terminateProcessTree({
        child,
        exitPromise,
        isAlive: () =>
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null,
      });
    cleanupRunDirectory(runTempDir);
  }
}
