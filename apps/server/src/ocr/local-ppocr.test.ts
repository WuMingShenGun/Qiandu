import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  type LocalPpocrModelFileSpec,
  type LocalPpocrTierManifest,
  type LocalPpocrTier,
} from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { createLocalPpocrAdapter } from './local-ppocr-adapter.ts';
import {
  createLocalPpocrModelManager,
  extractCharacterDictFromInferenceYml,
} from './local-ppocr-model-manager.ts';

const tempDirs: string[] = [];
const httpServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeExecutableStubSidecar(dir: string): string {
  const scriptPath = join(dir, 'qiandu-local-ocr');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('qiandu-local-ocr 1.0.0-stub\\n');
  process.exit(0);
}
const getArg = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const det = getArg('--det');
const rec = getArg('--rec');
const dict = getArg('--dict');
const image = getArg('--image');
const threads = getArg('--threads');
const format = getArg('--format');
if (!det || !rec || !dict || !image || !threads || format !== 'json') {
  process.stderr.write('missing required cli args\\n');
  process.exit(2);
}
const leakedEnv = Object.keys(process.env).filter((k) => /^QIANDU_/i.test(k));
if (leakedEnv.length > 0) {
  process.stderr.write('leaked env: ' + leakedEnv.join(',') + '\\n');
  process.exit(3);
}
const payload = {
  width: 1000,
  height: 1000,
  lines: [
    {
      text: '本地离线识别测试',
      score: 0.98,
      box: [[100, 120], [500, 120], [500, 160], [100, 160]],
    },
    {
      text: 'Hello World',
      score: 0.95,
      box: [[100, 300], [420, 300], [420, 340], [100, 340]],
    },
  ],
};
process.stdout.write(JSON.stringify(payload));
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeStubManifest(
  files: Record<string, Buffer>,
): Readonly<Record<LocalPpocrTier, LocalPpocrTierManifest>> {
  const buildSpec = (
    role: LocalPpocrModelFileSpec['role'],
    filename: string,
    extra?: Partial<LocalPpocrModelFileSpec>,
  ): LocalPpocrModelFileSpec => {
    const buf = files[filename]!;
    return {
      role,
      filename,
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
      ...extra,
    };
  };
  return {
    small: {
      tier: 'small',
      displayName: 'PP-OCRv6 Small',
      license: 'Apache-2.0',
      totalBytes:
        files['pp-ocrv6_small_det.onnx']!.byteLength +
        files['pp-ocrv6_small_rec.onnx']!.byteLength +
        files['ppocrv6_dict.txt']!.byteLength,
      files: [
        buildSpec('det', 'pp-ocrv6_small_det.onnx'),
        buildSpec('rec', 'pp-ocrv6_small_rec.onnx'),
        buildSpec('dict', 'ppocrv6_dict.txt'),
      ],
    },
    medium: {
      tier: 'medium',
      displayName: 'PP-OCRv6 Medium',
      license: 'Apache-2.0',
      totalBytes:
        files['pp-ocrv6_medium_det.onnx']!.byteLength +
        files['pp-ocrv6_medium_rec.onnx']!.byteLength +
        files['ppocrv6_dict.txt']!.byteLength,
      files: [
        buildSpec('det', 'pp-ocrv6_medium_det.onnx'),
        buildSpec('rec', 'pp-ocrv6_medium_rec.onnx'),
        buildSpec('dict', 'ppocrv6_dict.txt'),
      ],
    },
  };
}

async function startMirrorStub(
  routes: Readonly<Record<string, Buffer>>,
): Promise<string> {
  const server = createServer((req, res) => {
    const key = (req.url ?? '/').replace(/^\/+/, '');
    const body = routes[key];
    if (!body) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
    });
    res.end(body);
  });
  httpServers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mirror stub');
  }
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (httpServers.length > 0) {
    const srv = httpServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Local PP-OCRv6 model manager and sidecar adapter', () => {
  it('extracts character_dict cleanly from PaddleX inference.yml', () => {
    const yml = [
      'Global:',
      '  model_name: PP-OCRv6_small_rec',
      'PostProcess:',
      '  name: CTCLabelDecode',
      '  character_dict:',
      '    - "0"',
      "    - ' '",
      '    - "\\""',
      "    - ''''",
      '    - 中',
      '    - 文',
      'PreProcess:',
      '  transform_ops: []',
      '',
    ].join('\n');

    expect(extractCharacterDictFromInferenceYml(yml)).toBe(
      ['0', ' ', '"', "'", '中', '文'].join('\n') + '\n',
    );
  });

  it('resolves model priority custom > derived > bundled > missing and runs sidecar CLI with stripped env and normalized wordBoxes', async () => {
    const dataRoot = makeTempDir('qiandu-local-ocr-data-');
    const appRoot = makeTempDir('qiandu-local-ocr-app-');
    const customRoot = makeTempDir('qiandu-local-ocr-custom-');
    const binDir = makeTempDir('qiandu-local-ocr-bin-');
    const sidecarPath = writeExecutableStubSidecar(binDir);
    const dataDir = initializeDataDir(dataRoot);
    const redactor = createSecretRedactor(['secret-token-xyz']);
    const clock = createManualClock('2026-12-29T06:00:00.000Z');

    const bundledSmallDir = join(appRoot, 'local-ocr', 'models', 'small');
    mkdirSync(bundledSmallDir, { recursive: true });
    const files: Record<string, Buffer> = {
      'pp-ocrv6_small_det.onnx': Buffer.from('small-det-bytes'),
      'pp-ocrv6_small_rec.onnx': Buffer.from('small-rec-bytes'),
      'pp-ocrv6_medium_det.onnx': Buffer.from('medium-det-bytes'),
      'pp-ocrv6_medium_rec.onnx': Buffer.from('medium-rec-bytes'),
      'ppocrv6_dict.txt': Buffer.from('中\n文\n'),
    };
    for (const name of [
      'pp-ocrv6_small_det.onnx',
      'pp-ocrv6_small_rec.onnx',
      'ppocrv6_dict.txt',
    ]) {
      writeFileSync(join(bundledSmallDir, name), files[name]!);
    }

    const manager = createLocalPpocrModelManager({
      dataDir,
      appRoot,
      localOcrBinPath: sidecarPath,
      clock,
      redactor,
      manifest: makeStubManifest(files),
    });

    expect(manager.isBundledSmallReady()).toBe(true);
    let status = await manager.getStatus();
    expect(status.runtimeReady).toBe(true);
    expect(status.runtimeVersion).toContain('1.0.0-stub');
    expect(status.tiers.find((t) => t.tier === 'small')?.source).toBe(
      'bundled',
    );
    expect(status.tiers.find((t) => t.tier === 'medium')?.source).toBe(
      'missing',
    );

    // Derived overrides bundled.
    const derivedSmallDir = dataDir.resolveRelative(
      'derived',
      'ocr-models',
      'small',
    ).absolutePath;
    mkdirSync(derivedSmallDir, { recursive: true });
    for (const name of [
      'pp-ocrv6_small_det.onnx',
      'pp-ocrv6_small_rec.onnx',
      'ppocrv6_dict.txt',
    ]) {
      writeFileSync(join(derivedSmallDir, name), files[name]!);
    }
    status = await manager.getStatus();
    expect(status.tiers.find((t) => t.tier === 'small')?.source).toBe(
      'derived',
    );

    // Custom overrides derived.
    const customSmallDir = join(customRoot, 'small');
    mkdirSync(customSmallDir, { recursive: true });
    for (const name of [
      'pp-ocrv6_small_det.onnx',
      'pp-ocrv6_small_rec.onnx',
      'ppocrv6_dict.txt',
    ]) {
      writeFileSync(join(customSmallDir, name), files[name]!);
    }
    status = await manager.getStatus(customRoot);
    expect(status.tiers.find((t) => t.tier === 'small')?.source).toBe('custom');

    // Run adapter recognition & verify QIANDU_* env stripping + wordBox interpolation.
    process.env.QIANDU_TEST_SECRET_SENTINEL = 'must-be-stripped';
    try {
      const adapter = createLocalPpocrAdapter({ modelManager: manager });
      const testRes = await adapter.testConnection({
        engine: 'local_ppocr',
        model: 'PP-OCRv6',
        tier: 'small',
        modelDir: customRoot,
        baseUrl: '',
        apiKey: '',
        pollIntervalMs: 1000,
        timeoutMs: 10_000,
      });
      expect(testRes.ok).toBe(true);
      expect(testRes.engine).toBe('local_ppocr');

      const recognized = await adapter.recognizePage({
        imageBytes: new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]),
        mimeType: 'image/png',
        filename: 'page-1.png',
        imageWidth: 1000,
        imageHeight: 1000,
        config: {
          engine: 'local_ppocr',
          model: 'PP-OCRv6',
          tier: 'small',
          modelDir: customRoot,
          baseUrl: '',
          apiKey: '',
          pollIntervalMs: 1000,
          timeoutMs: 10_000,
        },
      });
      expect(recognized.canonicalText).toBe('本地离线识别测试\n\nHello World');
      expect(recognized.wordBoxes.length).toBeGreaterThan(2);
      for (const wb of recognized.wordBoxes) {
        expect(wb.x).toBeGreaterThanOrEqual(0);
        expect(wb.x).toBeLessThanOrEqual(1);
        expect(wb.y).toBeGreaterThanOrEqual(0);
        expect(wb.y).toBeLessThanOrEqual(1);
        expect(
          recognized.canonicalText.slice(wb.startOffset, wb.endOffset),
        ).toBe(wb.text);
      }
      // Verify deleting derived never touches bundled or custom.
      await manager.deleteDerivedTier('small');
      expect(existsSync(join(bundledSmallDir, 'pp-ocrv6_small_det.onnx'))).toBe(
        true,
      );
      expect(existsSync(join(customSmallDir, 'pp-ocrv6_small_det.onnx'))).toBe(
        true,
      );
      expect(existsSync(join(derivedSmallDir, 'pp-ocrv6_small_det.onnx'))).toBe(
        false,
      );
    } finally {
      delete process.env.QIANDU_TEST_SECRET_SENTINEL;
      await manager.shutdown();
    }
  });

  it('downloads from mirror with SHA-256 verification and rolls back corrupted files without losing existing model', async () => {
    const dataRoot = makeTempDir('qiandu-local-dl-data-');
    const appRoot = makeTempDir('qiandu-local-dl-app-');
    const dataDir = initializeDataDir(dataRoot);
    const files: Record<string, Buffer> = {
      'pp-ocrv6_small_det.onnx': Buffer.from('good-small-det'),
      'pp-ocrv6_small_rec.onnx': Buffer.from('good-small-rec'),
      'pp-ocrv6_medium_det.onnx': Buffer.from('good-medium-det'),
      'pp-ocrv6_medium_rec.onnx': Buffer.from('good-medium-rec'),
      'ppocrv6_dict.txt': Buffer.from('a\nb\n'),
    };
    const manifest = makeStubManifest(files);
    const goodMirror = await startMirrorStub(files);
    const corruptMirror = await startMirrorStub({
      ...files,
      'pp-ocrv6_small_rec.onnx': Buffer.from('CORRUPTED-BYTES'),
    });

    const manager = createLocalPpocrModelManager({
      dataDir,
      appRoot,
      clock: createManualClock('2026-12-29T06:00:00.000Z'),
      redactor: createSecretRedactor([]),
      manifest,
    });

    await manager.startDownload('small', goodMirror);
    await manager.waitForDownload('small');
    let status = await manager.getStatus();
    const small = status.tiers.find((t) => t.tier === 'small')!;
    expect(small.ready).toBe(true);
    expect(small.source).toBe('derived');
    expect(small.download.state).toBe('completed');

    // Re-download from corrupt mirror: must fail SHA-256 and preserve existing good derived files.
    await manager.startDownload('small', corruptMirror);
    await manager.waitForDownload('small');
    status = await manager.getStatus();
    const afterFail = status.tiers.find((t) => t.tier === 'small')!;
    expect(afterFail.download.state).toBe('error');
    expect(afterFail.download.error).toMatch(/SHA-256/i);
    expect(afterFail.ready).toBe(true);
    expect(afterFail.source).toBe('derived');

    await manager.shutdown();
  });
});
