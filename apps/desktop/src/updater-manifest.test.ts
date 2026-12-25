import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkForUpdate,
  checkInstallDirWritable,
  compareSemver,
  resolveUpdateSourceUrl,
} from './updater-manifest.ts';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(handler: RequestListener): Promise<string> {
  const server: HttpServer = createHttpServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address() as AddressInfo;
  closers.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  );
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) {
      await close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // Ignore chmod cleanup errors.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_SHA256 = 'a'.repeat(64);

describe('updater manifest and version checks', () => {
  it('compares semantic versions accurately with optional v prefix', () => {
    expect(compareSemver('v0.2.0', '0.1.0')).toBeGreaterThan(0);
    expect(compareSemver('0.1.0', 'v0.1.0')).toBe(0);
    expect(compareSemver('0.1.9', '0.1.10')).toBeLessThan(0);
    expect(compareSemver('1.0.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareSemver('0.2.0-beta.1', '0.2.0')).toBeLessThan(0);
  });

  it('ignores draft and prerelease GitHub releases and selects the latest stable release', async () => {
    let baseUrl = '';
    baseUrl = await startMockServer((req, res) => {
      if (req.url === '/releases') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.9.0',
              draft: true,
              prerelease: false,
              html_url: `${baseUrl}/release/v0.9.0`,
              assets: [
                {
                  name: 'latest-win-x64.json',
                  browser_download_url: `${baseUrl}/manifest-0.9.0.json`,
                },
              ],
            },
            {
              tag_name: 'v0.3.0-rc.1',
              draft: false,
              prerelease: true,
              html_url: `${baseUrl}/release/v0.3.0-rc.1`,
              assets: [
                {
                  name: 'latest-win-x64.json',
                  browser_download_url: `${baseUrl}/manifest-0.3.0-rc.1.json`,
                },
              ],
            },
            {
              tag_name: 'v0.2.0',
              draft: false,
              prerelease: false,
              html_url: `${baseUrl}/release/v0.2.0`,
              body: '稳定版更新说明',
              assets: [
                {
                  name: 'latest-win-x64.json',
                  browser_download_url: `${baseUrl}/manifest-0.2.0.json`,
                },
                {
                  name: 'Qiandu-0.2.0-win-x64-portable.zip',
                  browser_download_url: `${baseUrl}/Qiandu-0.2.0-win-x64-portable.zip`,
                },
              ],
            },
            {
              tag_name: 'v0.1.5',
              draft: false,
              prerelease: false,
              html_url: `${baseUrl}/release/v0.1.5`,
              assets: [
                {
                  name: 'latest-win-x64.json',
                  browser_download_url: `${baseUrl}/manifest-0.1.5.json`,
                },
              ],
            },
          ]),
        );
        return;
      }
      if (req.url === '/manifest-0.2.0.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: SAMPLE_SHA256,
            size: 12345,
            releaseNotes: '修复了若干问题',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const result = await checkForUpdate({
      currentVersion: '0.1.0',
      sourceUrl: `${baseUrl}/releases`,
      fetchImpl: fetch,
    });

    expect(result.status).toBe('update-available');
    if (result.status !== 'update-available') {
      throw new Error('expected update-available');
    }
    expect(result.manifest.version).toBe('0.2.0');
    expect(result.manifest.tag).toBe('v0.2.0');
    expect(result.manifest.assetName).toBe('Qiandu-0.2.0-win-x64-portable.zip');
    expect(result.manifest.downloadUrl).toBe(
      `${baseUrl}/Qiandu-0.2.0-win-x64-portable.zip`,
    );
    expect(result.manifest.releasePageUrl).toBe(`${baseUrl}/release/v0.2.0`);
    expect(result.manifest.releaseNotes).toBe('修复了若干问题');
  });

  it('supports direct latest-win-x64.json manifest overrides and reports up-to-date', async () => {
    const baseUrl = await startMockServer((req, res) => {
      if (req.url === '/latest-win-x64.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '0.1.0',
            tag: 'v0.1.0',
            assetName: 'Qiandu-0.1.0-win-x64-portable.zip',
            sha256: SAMPLE_SHA256,
            size: 99,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const result = await checkForUpdate({
      currentVersion: '0.1.0',
      sourceUrl: `${baseUrl}/latest-win-x64.json`,
      fetchImpl: fetch,
    });

    expect(result.status).toBe('up-to-date');
    if (result.status !== 'up-to-date') {
      throw new Error('expected up-to-date');
    }
    expect(result.latestVersion).toBe('0.1.0');
  });

  it('resolves update source URL from env override, local config.json, then default GitHub release download URL', () => {
    const dir = makeTempDir('qiandu-updater-cfg-');
    const configPath = join(dir, 'config.json');
    expect(resolveUpdateSourceUrl({}, configPath)).toBe(
      'https://github.com/WuMingShenGun/Qiandu/releases/latest/download/latest-win-x64.json',
    );

    writeFileSync(
      configPath,
      JSON.stringify({ updateUrl: 'https://mirror.example.com/latest.json' }),
    );
    expect(resolveUpdateSourceUrl({}, configPath)).toBe(
      'https://mirror.example.com/latest.json',
    );
    expect(
      resolveUpdateSourceUrl(
        { QIANDU_UPDATE_URL: 'http://127.0.0.1:9999/releases' },
        configPath,
      ),
    ).toBe('http://127.0.0.1:9999/releases');
  });

  it('resolves immutable tag download and release page URLs from GitHub latest/download manifests', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          version: '0.2.1',
          tag: 'v0.2.1',
          assetName: 'Qiandu-0.2.1-win-x64-portable.zip',
          sha256: SAMPLE_SHA256,
          size: 54321,
          releaseNotes: '',
          publishedAt: '2026-12-25T05:36:08.786Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const result = await checkForUpdate({
      currentVersion: '0.2.0',
      sourceUrl:
        'https://github.com/WuMingShenGun/Qiandu/releases/latest/download/latest-win-x64.json',
      fetchImpl: mockFetch,
    });

    expect(result.status).toBe('update-available');
    if (result.status !== 'update-available') {
      throw new Error('expected update-available');
    }
    expect(result.manifest.downloadUrl).toBe(
      'https://github.com/WuMingShenGun/Qiandu/releases/download/v0.2.1/Qiandu-0.2.1-win-x64-portable.zip',
    );
    expect(result.manifest.releasePageUrl).toBe(
      'https://github.com/WuMingShenGun/Qiandu/releases/tag/v0.2.1',
    );
  });

  it('surfaces a clear rate-limit error message when an HTTP 403 response exhausts GitHub API quota', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: {
          'content-type': 'application/json',
          'x-ratelimit-remaining': '0',
        },
      });

    await expect(
      checkForUpdate({
        currentVersion: '0.2.0',
        sourceUrl:
          'https://api.github.com/repos/WuMingShenGun/Qiandu/releases?per_page=10',
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/HTTP 403.*限流/);
  });

  it('rejects manifest with path-traversal assetName, invalid sha256, or non-positive size', async () => {
    const baseUrl = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/zero-size.json') {
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: SAMPLE_SHA256,
            size: 0,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      if (req.url === '/single-release') {
        res.end(
          JSON.stringify({
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            html_url: 'https://example.com/release/v0.2.0',
            body: 'single release notes',
            assets: [
              {
                name: 'latest-win-x64.json',
                browser_download_url: `${baseUrl}/valid-manifest.json`,
              },
              {
                name: 'Qiandu-0.2.0-win-x64-portable.zip',
                browser_download_url: `${baseUrl}/Qiandu-0.2.0-win-x64-portable.zip`,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/valid-manifest.json') {
        res.end(
          JSON.stringify({
            version: '0.2.0',
            tag: 'v0.2.0',
            assetName: 'Qiandu-0.2.0-win-x64-portable.zip',
            sha256: SAMPLE_SHA256,
            size: 123,
            releaseNotes: '',
            publishedAt: '2026-12-23T00:00:00.000Z',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          version: '0.2.0',
          tag: 'v0.2.0',
          assetName: '../evil.zip',
          sha256: 'not-a-hash',
          size: 100,
          releaseNotes: '',
          publishedAt: '2026-12-23T00:00:00.000Z',
        }),
      );
    });

    await expect(
      checkForUpdate({
        currentVersion: '0.1.0',
        sourceUrl: `${baseUrl}/latest-win-x64.json`,
        fetchImpl: fetch,
      }),
    ).rejects.toThrow();

    await expect(
      checkForUpdate({
        currentVersion: '0.1.0',
        sourceUrl: `${baseUrl}/zero-size.json`,
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/大小/);

    const singleRelease = await checkForUpdate({
      currentVersion: '0.1.0',
      sourceUrl: `${baseUrl}/single-release`,
      fetchImpl: fetch,
    });
    expect(singleRelease.status).toBe('update-available');
    if (singleRelease.status === 'update-available') {
      expect(singleRelease.manifest.releaseNotes).toBe('single release notes');
      expect(singleRelease.manifest.downloadUrl).toBe(
        `${baseUrl}/Qiandu-0.2.0-win-x64-portable.zip`,
      );
    }
  });

  it('detects writable vs read-only install directories before downloading', () => {
    const writableDir = makeTempDir('qiandu-writable-');
    const writableUpdater = join(writableDir, 'data', 'updater');
    mkdirSync(writableUpdater, { recursive: true });
    expect(checkInstallDirWritable(writableDir, writableUpdater).writable).toBe(
      true,
    );

    // Only enforce POSIX chmod read-only check when running as non-root.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const readOnlyDir = makeTempDir('qiandu-readonly-');
      const readOnlyUpdater = join(readOnlyDir, 'data', 'updater');
      mkdirSync(readOnlyUpdater, { recursive: true });
      chmodSync(readOnlyDir, 0o555);
      const result = checkInstallDirWritable(readOnlyDir, readOnlyUpdater);
      expect(result.writable).toBe(false);
    }
  });
});
