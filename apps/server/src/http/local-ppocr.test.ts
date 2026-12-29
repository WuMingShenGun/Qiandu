import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  buildBookOcrRoute,
  buildJobRoute,
  buildLocalModelTierRoute,
  createManualClock,
  type CapabilitiesResponse,
  type JobResponse,
  type LocalModelDownloadResponse,
  type LocalModelsStatusResponse,
  type OcrSettingsResponse,
  type TestOcrConnectionResponse,
  type TriggerBookOcrResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { holdRequest } from '../../test/controlled-io.ts';
import {
  startPaddleOcrStubServer,
  type PaddleOcrStubServer,
} from '../../test/paddleocr-stub.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';
import type {
  LocalPpocrModelFileSpec,
  LocalPpocrTier,
  LocalPpocrTierManifest,
} from '@qiandu/shared';

const PROMPTS_DIR = resolve(process.cwd(), 'apps/server/prompts');
const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const httpServers: Server[] = [];
const stubServers: PaddleOcrStubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeExecutableStubSidecar(dir: string): string {
  const scriptPath = join(dir, 'qiandu-local-ocr');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('qiandu-local-ocr 1.2.3-stub\\n');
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
if (!det || !rec || !dict || !image) {
  process.stderr.write('missing args\\n');
  process.exit(2);
}
process.stdout.write(JSON.stringify({
  width: 1000,
  height: 1000,
  lines: [
    {
      text: '隐私离线识别正文',
      score: 0.99,
      box: [[80, 100], [520, 100], [520, 145], [80, 145]],
    },
  ],
}));
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function buildManifest(
  files: Record<string, Buffer>,
): Readonly<Record<LocalPpocrTier, LocalPpocrTierManifest>> {
  const spec = (
    role: LocalPpocrModelFileSpec['role'],
    filename: string,
  ): LocalPpocrModelFileSpec => ({
    role,
    filename,
    bytes: files[filename]!.byteLength,
    sha256: sha256Hex(files[filename]!),
  });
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
        spec('det', 'pp-ocrv6_small_det.onnx'),
        spec('rec', 'pp-ocrv6_small_rec.onnx'),
        spec('dict', 'ppocrv6_dict.txt'),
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
        spec('det', 'pp-ocrv6_medium_det.onnx'),
        spec('rec', 'pp-ocrv6_medium_rec.onnx'),
        spec('dict', 'ppocrv6_dict.txt'),
      ],
    },
  };
}

async function startMirrorServer(
  handler: (
    key: string,
    res: import('node:http').ServerResponse,
    req: import('node:http').IncomingMessage,
  ) => void,
): Promise<string> {
  const srv = createServer((req, res) => {
    const key = (req.url ?? '/').replace(/^\/+/, '');
    handler(key, res, req);
  });
  httpServers.push(srv);
  await new Promise<void>((resolve) =>
    srv.listen(0, '127.0.0.1', () => resolve()),
  );
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bad mirror addr');
  return `http://127.0.0.1:${addr.port}`;
}

async function login(url: string, password: string): Promise<string> {
  const res = await fetch(`${url}${API_ROUTES.authLogin}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function pollDownloadDone(
  url: string,
  cookie: string,
  tier: LocalPpocrTier,
): Promise<LocalModelsStatusResponse> {
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`${url}${OCR_API_ROUTES.localModels}`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as LocalModelsStatusResponse;
    const t = body.tiers.find((x) => x.tier === tier)!;
    if (
      t.download.state !== 'downloading' &&
      t.download.state !== 'verifying'
    ) {
      return body;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${tier} download to settle`);
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()?.stop();
  }
  while (stubServers.length > 0) {
    await stubServers.pop()?.close();
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop();
    if (srv) await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Local PP-OCRv6 HTTP routes, model manager lifecycle, fresh-install default & privacy auto-fallback', () => {
  it('supports authenticated download, SHA-256 verification, corruption rollback, cancel, SSRF rejection, delete scope & restart persistence', async () => {
    const dataDir = makeTempDir('qiandu-lp-http-data-');
    const webDistDir = makeTempDir('qiandu-lp-http-web-');
    const binDir = makeTempDir('qiandu-lp-http-bin-');
    const sidecarPath = writeExecutableStubSidecar(binDir);
    const files: Record<string, Buffer> = {
      'pp-ocrv6_small_det.onnx': Buffer.from('s-det-ok'),
      'pp-ocrv6_small_rec.onnx': Buffer.from('s-rec-ok'),
      'pp-ocrv6_medium_det.onnx': Buffer.from('m-det-ok'),
      'pp-ocrv6_medium_rec.onnx': Buffer.from('m-rec-ok'),
      'ppocrv6_dict.txt': Buffer.from('字\n词\n'),
    };
    const manifest = buildManifest(files);

    let mode: 'good' | 'corrupt' | 'hold' = 'good';
    const held = holdRequest<string, void>();
    const mirrorUrl = await startMirrorServer((key, res, req) => {
      if (mode === 'hold' && key === 'pp-ocrv6_medium_det.onnx') {
        const controller = new AbortController();
        req.once('close', () => controller.abort());
        void held
          .handle(key, controller.signal)
          .then(() => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            res.end(files[key]);
          })
          .catch(() => {
            if (!res.headersSent) res.writeHead(499);
            res.end();
          });
        return;
      }
      const body =
        mode === 'corrupt' && key === 'pp-ocrv6_small_rec.onnx'
          ? Buffer.from('bad-bytes')
          : files[key];
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(body.byteLength),
      });
      res.end(body);
    });

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'owner-lp-password!',
      localOcrBinPath: sidecarPath,
      localPpocrManifest: manifest,
      clock: createManualClock('2026-12-29T07:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Unauthenticated requests fail closed.
    expect((await fetch(`${url}${OCR_API_ROUTES.localModels}`)).status).toBe(
      401,
    );
    expect(
      (
        await fetch(`${url}${OCR_API_ROUTES.localModelsDownload}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tier: 'small' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}${buildLocalModelTierRoute('small')}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(401);

    const cookie = await login(url, 'owner-lp-password!');

    // SSRF mirror rejection.
    const badMirrorRes = await fetch(
      `${url}${OCR_API_ROUTES.localModelsDownload}`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          tier: 'small',
          mirrorUrl: 'http://169.254.169.254/latest/meta-data',
        }),
      },
    );
    expect(badMirrorRes.status).toBe(400);

    // Download valid small model into derived/ocr-models/small/.
    const dlRes = await fetch(`${url}${OCR_API_ROUTES.localModelsDownload}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'small', mirrorUrl }),
    });
    expect(dlRes.status).toBe(202);
    const dlBody = (await dlRes.json()) as LocalModelDownloadResponse;
    expect(dlBody.tier).toBe('small');

    let status = await pollDownloadDone(url, cookie, 'small');
    expect(status.runtimeReady).toBe(true);
    expect(status.runtimeVersion).toContain('1.2.3-stub');
    const smallStatus = status.tiers.find((t) => t.tier === 'small')!;
    expect(smallStatus.ready).toBe(true);
    expect(smallStatus.source).toBe('derived');
    expect(smallStatus.derivedPresent).toBe(true);
    expect(smallStatus.download.state).toBe('completed');
    expect(
      existsSync(
        join(
          dataDir,
          'derived',
          'ocr-models',
          'small',
          'pp-ocrv6_small_det.onnx',
        ),
      ),
    ).toBe(true);

    // No stray staging dirs left behind.
    const entries = readdirSync(join(dataDir, 'derived', 'ocr-models'));
    expect(entries.filter((e) => e.startsWith('.staging-'))).toEqual([]);

    // Corrupt re-download fails SHA-256 and leaves existing valid small intact.
    mode = 'corrupt';
    await fetch(`${url}${OCR_API_ROUTES.localModelsDownload}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'small', mirrorUrl }),
    });
    status = await pollDownloadDone(url, cookie, 'small');
    const smallAfterFail = status.tiers.find((t) => t.tier === 'small')!;
    expect(smallAfterFail.download.state).toBe('error');
    expect(smallAfterFail.download.error).toMatch(/SHA-256/i);
    expect(smallAfterFail.ready).toBe(true);

    // Cancel in-flight medium download.
    mode = 'hold';
    const medRes = await fetch(`${url}${OCR_API_ROUTES.localModelsDownload}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'medium', mirrorUrl }),
    });
    expect(medRes.status).toBe(202);
    await held.started;

    const cancelRes = await fetch(`${url}${OCR_API_ROUTES.localModelsCancel}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'medium' }),
    });
    expect(cancelRes.status).toBe(200);
    const canceledStatus =
      (await cancelRes.json()) as LocalModelsStatusResponse;
    expect(
      canceledStatus.tiers.find((t) => t.tier === 'medium')?.download.state,
    ).toBe('canceled');
    await held.canceled;
    held.release();

    // Switch primary engine to local_ppocr, test connectivity, verify capabilities.
    const putRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ primaryEngine: 'local_ppocr' }),
    });
    expect(putRes.status).toBe(200);

    const testRes = await fetch(`${url}${OCR_API_ROUTES.test}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'local_ppocr', tier: 'small' }),
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as TestOcrConnectionResponse;
    expect(testBody.ok).toBe(true);
    expect(testBody.engine).toBe('local_ppocr');

    const caps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`, { headers: { cookie } })
    ).json()) as CapabilitiesResponse;
    expect(caps.features.ocr).toEqual({ available: true, reason: null });

    // Delete derived small model.
    const delRes = await fetch(`${url}${buildLocalModelTierRoute('small')}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);
    const afterDel = (await delRes.json()) as LocalModelsStatusResponse;
    expect(afterDel.tiers.find((t) => t.tier === 'small')?.ready).toBe(false);
    expect(afterDel.tiers.find((t) => t.tier === 'small')?.source).toBe(
      'missing',
    );
  });

  it('auto-defaults fresh installs to bundled local_ppocr (small) while preserving upgraded user paddleocr settings', async () => {
    const appRoot = makeTempDir('qiandu-lp-bundled-app-');
    const binDir = makeTempDir('qiandu-lp-bundled-bin-');
    const sidecarPath = writeExecutableStubSidecar(binDir);
    const bundledSmall = join(appRoot, 'local-ocr', 'models', 'small');
    mkdirSync(bundledSmall, { recursive: true });
    writeFileSync(join(bundledSmall, 'pp-ocrv6_small_det.onnx'), 'det');
    writeFileSync(join(bundledSmall, 'pp-ocrv6_small_rec.onnx'), 'rec');
    writeFileSync(join(bundledSmall, 'ppocrv6_dict.txt'), '中\n');

    // 1. Fresh DB -> auto-defaults to local_ppocr small.
    const freshData = makeTempDir('qiandu-lp-fresh-data-');
    const webDist = makeTempDir('qiandu-lp-fresh-web-');
    const freshServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: freshData,
      webDistDir: webDist,
      appRoot,
      promptsDir: PROMPTS_DIR,
      authMode: 'password',
      ownerPassword: 'fresh-password!',
      localOcrBinPath: sidecarPath,
    });
    runningServers.push(freshServer);
    const freshAddr = await freshServer.start();
    const freshCookie = await login(freshAddr.url, 'fresh-password!');
    const freshSettings = (await (
      await fetch(`${freshAddr.url}${OCR_API_ROUTES.settings}`, {
        headers: { cookie: freshCookie },
      })
    ).json()) as OcrSettingsResponse;
    expect(freshSettings.settings.primaryEngine).toBe('local_ppocr');
    expect(freshSettings.settings.localPpocr.tier).toBe('small');

    // Verify DELETE never removes bundled small.
    const delBundled = await fetch(
      `${freshAddr.url}${buildLocalModelTierRoute('small')}`,
      { method: 'DELETE', headers: { cookie: freshCookie } },
    );
    expect(delBundled.status).toBe(200);
    const delBundledBody =
      (await delBundled.json()) as LocalModelsStatusResponse;
    expect(delBundledBody.tiers.find((t) => t.tier === 'small')?.source).toBe(
      'bundled',
    );
    expect(existsSync(join(bundledSmall, 'pp-ocrv6_small_det.onnx'))).toBe(
      true,
    );

    // 2. Existing user DB with saved PaddleOCR key -> restart WITH bundled model preserves paddleocr & key.
    const upgradeData = makeTempDir('qiandu-lp-upgrade-data-');
    const oldServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: upgradeData,
      webDistDir: webDist,
      authMode: 'password',
      ownerPassword: 'upgrade-password!',
    });
    const oldAddr = await oldServer.start();
    const oldCookie = await login(oldAddr.url, 'upgrade-password!');
    await fetch(`${oldAddr.url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie: oldCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        primaryEngine: 'paddleocr',
        paddleocr: { apiKey: 'legacy-paddle-key-4321' },
      }),
    });
    await oldServer.stop();

    const upgradedServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: upgradeData,
      webDistDir: webDist,
      appRoot,
      promptsDir: PROMPTS_DIR,
      authMode: 'password',
      ownerPassword: 'upgrade-password!',
      localOcrBinPath: sidecarPath,
    });
    runningServers.push(upgradedServer);
    const upgradedAddr = await upgradedServer.start();
    const upgradedCookie = await login(upgradedAddr.url, 'upgrade-password!');
    const upgradedSettings = (await (
      await fetch(`${upgradedAddr.url}${OCR_API_ROUTES.settings}`, {
        headers: { cookie: upgradedCookie },
      })
    ).json()) as OcrSettingsResponse;
    expect(upgradedSettings.settings.primaryEngine).toBe('paddleocr');
    expect(upgradedSettings.settings.paddleocr.hasApiKey).toBe(true);
    expect(upgradedSettings.settings.paddleocr.apiKeyMasked).toBe('****4321');
  });

  it('exempts local_ppocr from privacy & global AI switch and auto-routes cloud-primary privacy books to local fallback with zero outbound requests', async () => {
    const appRoot = makeTempDir('qiandu-lp-priv-app-');
    const dataDir = makeTempDir('qiandu-lp-priv-data-');
    const webDist = makeTempDir('qiandu-lp-priv-web-');
    const binDir = makeTempDir('qiandu-lp-priv-bin-');
    const sidecarPath = writeExecutableStubSidecar(binDir);
    const bundledSmall = join(appRoot, 'local-ocr', 'models', 'small');
    mkdirSync(bundledSmall, { recursive: true });
    writeFileSync(join(bundledSmall, 'pp-ocrv6_small_det.onnx'), 'det');
    writeFileSync(join(bundledSmall, 'pp-ocrv6_small_rec.onnx'), 'rec');
    writeFileSync(join(bundledSmall, 'ppocrv6_dict.txt'), '中\n');

    const paddleStub = await startPaddleOcrStubServer({
      expectedApiKey: 'cloud-secret-9999',
    });
    stubServers.push(paddleStub);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: webDist,
      appRoot,
      promptsDir: PROMPTS_DIR,
      authMode: 'password',
      ownerPassword: 'priv-password!',
      localOcrBinPath: sidecarPath,
    });
    runningServers.push(server);
    const { url } = await server.start();
    const cookie = await login(url, 'priv-password!');

    // Configure cloud primary + local fallback, turn OFF global AI switch.
    const saveRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        primaryEngine: 'paddleocr',
        fallbackEngine: 'local_ppocr',
        paddleocr: {
          baseUrl: paddleStub.baseUrl,
          apiKey: 'cloud-secret-9999',
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    const aiOffRes = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ aiEnabled: false }),
    });
    expect(aiOffRes.status).toBe(200);

    // Upload a scanned (empty text + embedded image) PDF with allowOutboundContent=false.
    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [], scannedImage: { width: 200, height: 260 } }],
    });
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
      'private-scan.pdf',
    );
    form.append('title', '隐私扫描测试书');
    form.append('allowOutboundContent', 'false');

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.books}`, {
      method: 'POST',
      headers: { cookie },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;

    const caps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(uploaded.book.id)}`,
        { headers: { cookie } },
      )
    ).json()) as CapabilitiesResponse;
    expect(caps.features.ocr).toEqual({ available: true, reason: null });

    // Wait for initial parse job to settle before triggering explicit page OCR.
    expect(uploaded.job).not.toBeNull();
    const initialJobId = uploaded.job!.id;
    for (let i = 0; i < 60; i += 1) {
      const jr = (await (
        await fetch(`${url}${buildJobRoute(initialJobId)}`, {
          headers: { cookie },
        })
      ).json()) as JobResponse;
      if (jr.job.status === 'succeeded' || jr.job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 30));
    }

    // Trigger explicit OCR on page 1 if not already completed with sidecar output.
    const pagesBefore = (await (
      await fetch(
        `${url}${LIBRARY_API_ROUTES.books}/${encodeURIComponent(uploaded.book.id)}/pages?layer=ocr`,
        { headers: { cookie } },
      )
    ).json()) as {
      pages: Array<{
        physicalPage: number;
        canonicalText: string;
        wordBoxes: Array<{
          text: string;
          startOffset: number;
          endOffset: number;
          x: number;
          y: number;
        }>;
      }>;
    };

    if (
      !pagesBefore.pages.some((p) =>
        p.canonicalText.includes('隐私离线识别正文'),
      )
    ) {
      const trigRes = await fetch(
        `${url}${buildBookOcrRoute(uploaded.book.id)}`,
        {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ pages: [1] }),
        },
      );
      expect(trigRes.status).toBe(202);
      const trigBody = (await trigRes.json()) as TriggerBookOcrResponse;
      for (let i = 0; i < 60; i += 1) {
        const jr = (await (
          await fetch(`${url}${buildJobRoute(trigBody.job.id)}`, {
            headers: { cookie },
          })
        ).json()) as JobResponse;
        if (jr.job.status === 'succeeded' || jr.job.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 30));
      }
    }

    // CRITICAL: Zero outbound calls reached the cloud PaddleOCR stub!
    expect(paddleStub.submissions.length).toBe(0);
    expect(paddleStub.polls.length).toBe(0);

    // Check segregated OCR text layer contains interpolated normalized wordBoxes.
    const pagesAfter = (await (
      await fetch(
        `${url}${LIBRARY_API_ROUTES.books}/${encodeURIComponent(uploaded.book.id)}/pages?layer=ocr`,
        { headers: { cookie } },
      )
    ).json()) as typeof pagesBefore;
    const p1 = pagesAfter.pages.find((p) => p.physicalPage === 1);
    expect(p1?.canonicalText).toContain('隐私离线识别正文');
    expect(p1?.wordBoxes.length).toBeGreaterThan(0);
    for (const wb of p1!.wordBoxes) {
      expect(p1!.canonicalText.slice(wb.startOffset, wb.endOffset)).toBe(
        wb.text,
      );
      expect(wb.x).toBeGreaterThanOrEqual(0);
      expect(wb.x).toBeLessThanOrEqual(1);
    }
  });
});
