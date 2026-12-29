import { X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import {
  API_ROUTES,
  SYSTEM_TLS_API_ROUTES,
  type SystemTlsStatusResponse,
} from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loadServerConfig } from '../config.ts';
import { createQianduServer } from '../http/server.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createLocalTlsCa } from './local-tls-ca.ts';

function makeIpv4(a: number, b: number, c: number, d: number): string {
  return `${a}.${b}.${c}.${d}`;
}

const DAY_MS = 86_400_000;
const tempDirs: string[] = [];

function makeTempDataDir() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-tls-ca-test-'));
  tempDirs.push(root);
  return initializeDataDir(root);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('createLocalTlsCa', () => {
  it('generates a 10-year Root CA and a <=365-day leaf certificate with 0600 key files', async () => {
    const dataDir = makeTempDataDir();
    const fixedNow = Date.parse('2026-06-01T12:00:00.000Z');
    const ca = createLocalTlsCa({
      dataDir,
      listLanIpv4Addresses: () => ['198.51.100.10'],
      now: () => fixedNow,
    });

    const state = await ca.ensureFreshLeafCertificate();
    expect(state.rootCaPem).toContain('BEGIN CERTIFICATE');
    expect(state.leafCertPem).toContain('BEGIN CERTIFICATE');
    expect(state.leafKeyPem).toContain('BEGIN PRIVATE KEY');

    const rootCa = new X509Certificate(state.rootCaPem);
    const leaf = new X509Certificate(state.leafCertPem);

    expect(rootCa.ca).toBe(true);
    const rootValidityDays =
      (Date.parse(rootCa.validTo) - Date.parse(rootCa.validFrom)) / DAY_MS;
    expect(rootValidityDays).toBeGreaterThanOrEqual(3649);
    expect(rootValidityDays).toBeLessThanOrEqual(3651);
    expect(rootCa.subject).toContain('CN=Qiandu Local Root CA');
    expect(rootCa.subject).toContain('O=Qiandu Self-Hosted');

    expect(leaf.ca).toBe(false);
    expect(leaf.checkIssued(rootCa)).toBe(true);
    expect(leaf.verify(rootCa.publicKey)).toBe(true);
    expect(leaf.subject).toContain('CN=Qiandu Local Server');

    const leafValidityDays =
      (Date.parse(leaf.validTo) - Date.parse(leaf.validFrom)) / DAY_MS;
    expect(leafValidityDays).toBeGreaterThanOrEqual(364);
    expect(leafValidityDays).toBeLessThanOrEqual(365);
    expect(leafValidityDays).toBeLessThan(398);

    expect(leaf.subjectAltName).toContain('DNS:localhost');
    expect(leaf.subjectAltName).toContain('IP Address:127.0.0.1');
    expect(leaf.subjectAltName).toContain('IP Address:198.51.100.10');
    expect(leaf.checkIP('198.51.100.10')).toBe('198.51.100.10');
    expect(leaf.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(leaf.checkHost('localhost')).toBe('localhost');

    const tlsDir = dataDir.resolveRelative('secrets', 'tls').absolutePath;
    for (const fileName of [
      'root-ca.pem',
      'root-ca.key',
      'leaf.pem',
      'leaf.key',
      'tls-meta.json',
    ]) {
      const fullPath = join(tlsDir, fileName);
      expect(existsSync(fullPath)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(fullPath).mode & 0o777).toBe(0o600);
      }
    }
    if (process.platform !== 'win32') {
      expect(statSync(tlsDir).mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(join(tlsDir, 'root-ca.pem'), 'utf8')).toBe(
      state.rootCaPem,
    );
  });

  it('silently resigns leaf cert on DHCP IP change while keeping Root CA unchanged', async () => {
    const dataDir = makeTempDataDir();
    let currentIps = ['198.51.100.10'];
    const fixedNow = Date.parse('2026-06-01T12:00:00.000Z');
    const ca = createLocalTlsCa({
      dataDir,
      listLanIpv4Addresses: () => currentIps,
      now: () => fixedNow,
    });

    const first = await ca.ensureFreshLeafCertificate();
    expect(first.resigned).toBe(true);
    const unchanged = await ca.ensureFreshLeafCertificate();
    expect(unchanged.resigned).toBe(false);

    currentIps = ['203.0.113.88'];
    const second = await ca.ensureFreshLeafCertificate();
    expect(second.resigned).toBe(true);
    expect(second.rootCaFingerprintSha256).toBe(first.rootCaFingerprintSha256);

    const leaf2 = new X509Certificate(second.leafCertPem);
    const rootCa = new X509Certificate(second.rootCaPem);
    expect(leaf2.checkIssued(rootCa)).toBe(true);
    expect(leaf2.checkIP('203.0.113.88')).toBe('203.0.113.88');
  });

  it('auto-rotates leaf cert when remaining validity drops below 30 days', async () => {
    const dataDir = makeTempDataDir();
    let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
    const ca = createLocalTlsCa({
      dataDir,
      listLanIpv4Addresses: () => ['198.51.100.10'],
      now: () => nowMs,
    });

    const first = await ca.ensureFreshLeafCertificate();
    const firstLeaf = new X509Certificate(first.leafCertPem);

    nowMs += 340 * DAY_MS;
    const rotated = await ca.ensureFreshLeafCertificate();
    expect(rotated.resigned).toBe(true);
    expect(rotated.rootCaFingerprintSha256).toBe(first.rootCaFingerprintSha256);

    const rotatedLeaf = new X509Certificate(rotated.leafCertPem);
    expect(Date.parse(rotatedLeaf.validTo)).toBeGreaterThan(
      Date.parse(firstLeaf.validTo),
    );
    const rotatedDays =
      (Date.parse(rotatedLeaf.validTo) - Date.parse(rotatedLeaf.validFrom)) /
      DAY_MS;
    expect(rotatedDays).toBeLessThanOrEqual(365);
    expect(rotatedDays).toBeLessThan(398);
  });

  it('builds a deterministic Apple mobileconfig plist with public Root CA DER only', async () => {
    const dataDir = makeTempDataDir();
    const ca = createLocalTlsCa({
      dataDir,
      listLanIpv4Addresses: () => ['198.51.100.10'],
    });

    const rootPem = await ca.getRootCaPem();
    const rootCert = new X509Certificate(rootPem);
    const xml1 = await ca.getMobileconfigXml();
    const xml2 = await ca.getMobileconfigXml();

    expect(xml1).toBe(xml2);
    expect(xml1).toContain('<string>com.apple.security.root</string>');
    expect(xml1).toContain('<string>Configuration</string>');
    expect(xml1).not.toContain('PRIVATE KEY');

    const dataMatch = xml1.match(/<data>\s*([\s\S]*?)\s*<\/data>/);
    expect(dataMatch).not.toBeNull();
    const embeddedDer = Buffer.from(
      dataMatch![1]!.replace(/\s+/g, ''),
      'base64',
    );
    expect(embeddedDer.equals(rootCert.raw)).toBe(true);
  });

  it('multiplexes plain HTTP and hot-reloaded HTTPS on one port without leaking keys', async () => {
    const dataDirPath = mkdtempSync(join(tmpdir(), 'qiandu-tls-mux-data-'));
    const webDistDir = mkdtempSync(join(tmpdir(), 'qiandu-tls-mux-web-'));
    tempDirs.push(dataDirPath, webDistDir);

    let currentIps = ['198.51.100.10'];
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'test-owner-password-123',
      externalHttpsUrl: 'https://reader.example.com',
      purgeSweepIntervalMs: 0,
      acpUsageRefreshIntervalMs: 0,
      httpCloseGraceMs: 100,
      localTlsCa: {
        listLanIpv4Addresses: () => currentIps,
      },
      logger: {
        warn: () => undefined,
        error: () => undefined,
      },
    });

    const address = await server.start();
    try {
      const httpGet = (path: string, cookie?: string) =>
        new Promise<{
          statusCode: number;
          headers: Record<string, string | string[] | undefined>;
          body: string;
        }>((resolve, reject) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: address.port,
              path,
              method: 'GET',
              headers: cookie ? { cookie } : undefined,
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  headers: res.headers,
                  body,
                });
              });
            },
          );
          req.on('error', reject);
          req.end();
        });

      const httpsHealth = (caPem: string, expectedIp: string) =>
        new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
          const req = httpsRequest(
            {
              hostname: '127.0.0.1',
              port: address.port,
              path: API_ROUTES.health,
              method: 'GET',
              ca: caPem,
              agent: false,
              checkServerIdentity: (_host, cert) =>
                checkServerIdentity(expectedIp, cert),
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => {
                resolve({ statusCode: res.statusCode ?? 0, body });
              });
            },
          );
          req.on('error', reject);
          req.end();
        });

      // Public downloads work without authentication over plain HTTP.
      const crtRes = await httpGet(SYSTEM_TLS_API_ROUTES.localCaCrt);
      expect(crtRes.statusCode).toBe(200);
      expect(crtRes.headers['content-type']).toBe('application/x-x509-ca-cert');
      expect(crtRes.body).toContain('BEGIN CERTIFICATE');
      expect(crtRes.body).not.toContain('PRIVATE KEY');

      const rootCaPem = crtRes.body;
      const initialRootFingerprint = new X509Certificate(
        rootCaPem,
      ).fingerprint256;

      const mcRes = await httpGet(SYSTEM_TLS_API_ROUTES.localCaMobileconfig);
      expect(mcRes.statusCode).toBe(200);
      expect(mcRes.headers['content-type']).toBe(
        'application/x-apple-aspen-config',
      );
      expect(mcRes.body).toContain('com.apple.security.root');
      expect(mcRes.body).not.toContain('PRIVATE KEY');

      // tls-status stays protected under AUTH_MODE=password.
      const unauthStatus = await httpGet(SYSTEM_TLS_API_ROUTES.tlsStatus);
      expect(unauthStatus.statusCode).toBe(401);

      // Initial HTTPS handshake succeeds against the initial LAN IP SAN.
      const initialHttps = await httpsHealth(rootCaPem, '198.51.100.10');
      expect(initialHttps.statusCode).toBe(200);
      expect(JSON.parse(initialHttps.body)).toMatchObject({ status: 'ok' });

      // Log in to call tls-status after simulated DHCP IP reassignment.
      const loginRes = await fetch(`${address.url}${API_ROUTES.authLogin}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-owner-password-123' }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get('set-cookie');
      expect(setCookie).not.toBeNull();
      const cookieHeader = setCookie!.split(';')[0]!;

      // Simulate router DHCP reassignment without restarting server.
      currentIps = ['203.0.113.88'];

      const statusRes = await httpGet(
        SYSTEM_TLS_API_ROUTES.tlsStatus,
        cookieHeader,
      );
      expect(statusRes.statusCode).toBe(200);
      const status = JSON.parse(statusRes.body) as SystemTlsStatusResponse;
      expect(status.externalHttpsOrigin).toBe('https://reader.example.com');
      expect(status.rootCaFingerprintSha256).toBe(initialRootFingerprint);
      expect(status.localCaHttpsOrigins).toEqual([
        `https://203.0.113.88:${address.port}`,
      ]);
      expect(status.lanHttpOrigins).toEqual([
        `http://203.0.113.88:${address.port}`,
      ]);
      expect(status.sanIps).toContain('203.0.113.88');
      expect(status.sanDns).toContain('localhost');

      // Live HTTPS context hot-reloaded with new IP SAN and same Root CA!
      const hotReloadedHttps = await httpsHealth(rootCaPem, '203.0.113.88');
      expect(hotReloadedHttps.statusCode).toBe(200);
      expect(JSON.parse(hotReloadedHttps.body)).toMatchObject({ status: 'ok' });
    } finally {
      await server.stop();
    }
  });

  it('validates QIANDU_EXTERNAL_HTTPS_URL in loadServerConfig', () => {
    const cfg = loadServerConfig(
      { QIANDU_EXTERNAL_HTTPS_URL: 'https://reader.example.com/subpath/' },
      '/tmp/qiandu-config-test',
    );
    expect(cfg.externalHttpsUrl).toBe('https://reader.example.com');

    expect(() =>
      loadServerConfig(
        { QIANDU_EXTERNAL_HTTPS_URL: 'http://reader.example.com' },
        '/tmp/qiandu-config-test',
      ),
    ).toThrow(/https:/);
  });

  it('returns empty LAN origins when bound strictly to loopback without externalHttpsOrigin and invokes onLeafKeyRotated', async () => {
    const dataDir = makeTempDataDir();
    const rotatedKeys: string[] = [];
    const ca = createLocalTlsCa({
      dataDir,
      listLanIpv4Addresses: () => ['198.51.100.10'],
      onLeafKeyRotated: (pem) => rotatedKeys.push(pem),
    });

    const loopbackStatus = await ca.getStatus({
      port: 3721,
      externalHttpsOrigin: null,
      host: '127.0.0.1',
    });
    expect(loopbackStatus.localCaHttpsOrigins).toEqual([]);
    expect(loopbackStatus.lanHttpOrigins).toEqual([]);
    expect(rotatedKeys.length).toBe(1);
    expect(rotatedKeys[0]).toContain('BEGIN PRIVATE KEY');

    const lanStatus = await ca.getStatus({
      port: 3721,
      externalHttpsOrigin: null,
      host: '0.0.0.0',
    });
    expect(lanStatus.localCaHttpsOrigins).toEqual([
      'https://198.51.100.10:3721',
    ]);
    expect(lanStatus.lanHttpOrigins).toEqual(['http://198.51.100.10:3721']);
  });

  it('ranks physical LAN IPv4 interfaces ahead of virtual adapters while retaining all unique candidates', async () => {
    const wifiIp = makeIpv4(192, 168, 50, 12);
    const wifiSecondIp = makeIpv4(192, 168, 1, 88);
    const corpEthIp = makeIpv4(10, 0, 2, 15);
    const wslIp = makeIpv4(172, 24, 160, 1);
    const dockerIp = makeIpv4(172, 17, 0, 1);
    const clashFakeIp = makeIpv4(198, 18, 0, 1);
    const tailscaleIp = makeIpv4(100, 101, 102, 103);
    const linkLocalIp = makeIpv4(169, 254, 12, 34);

    const dataDir = makeTempDataDir();
    const ca = createLocalTlsCa({
      dataDir,
      listLanNetworkInterfaces: () => [
        { name: 'vEthernet (WSL)', address: wslIp },
        { name: 'docker0', address: dockerIp },
        { name: 'Tailscale', address: tailscaleIp },
        { name: 'Clash', address: clashFakeIp },
        { name: 'vEthernet (Default Switch)', address: wifiIp },
        { name: 'utun0', address: '198.51.100.99' },
        { name: 'eth0', address: corpEthIp },
        { name: 'Wi-Fi', address: wifiIp },
        { name: 'en0', address: wifiSecondIp },
        { name: 'lo', address: makeIpv4(127, 0, 0, 1) },
        { name: 'apipa0', address: linkLocalIp },
        { name: 'eth1', address: '203.0.113.5' },
      ],
    });

    const status = await ca.getStatus({
      port: 3721,
      externalHttpsOrigin: null,
      host: '0.0.0.0',
    });

    const expectedOrder = [
      wifiSecondIp,
      wifiIp,
      corpEthIp,
      '203.0.113.5',
      dockerIp,
      wslIp,
      tailscaleIp,
      clashFakeIp,
      '198.51.100.99',
    ];
    expect(status.lanHttpOrigins).toEqual(
      expectedOrder.map((ip) => `http://${ip}:3721`),
    );
    expect(status.localCaHttpsOrigins).toEqual(
      expectedOrder.map((ip) => `https://${ip}:3721`),
    );
    expect(status.sanIps).toEqual(
      [makeIpv4(127, 0, 0, 1), '0:0:0:0:0:0:0:1', ...expectedOrder].sort(),
    );
  });

  it('serves ranked LAN origins through GET /v1/system/tls-status in exact priority order', async () => {
    const dataDirPath = mkdtempSync(join(tmpdir(), 'qiandu-tls-rank-data-'));
    const webDistDir = mkdtempSync(join(tmpdir(), 'qiandu-tls-rank-web-'));
    tempDirs.push(dataDirPath, webDistDir);

    const wslIp = makeIpv4(172, 22, 80, 1);
    const clashIp = makeIpv4(198, 18, 0, 2);
    const lanIp = makeIpv4(192, 168, 31, 45);
    const ethIp = makeIpv4(10, 10, 0, 7);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'test-owner-password-123',
      externalHttpsUrl: 'https://reader.example.com',
      purgeSweepIntervalMs: 0,
      acpUsageRefreshIntervalMs: 0,
      httpCloseGraceMs: 100,
      localTlsCa: {
        listLanNetworkInterfaces: () => [
          { name: 'vEthernet (WSL)', address: wslIp },
          { name: 'Meta Tunnel', address: clashIp },
          { name: '以太网', address: ethIp },
          { name: 'WLAN', address: lanIp },
        ],
      },
      logger: {
        warn: () => undefined,
        error: () => undefined,
      },
    });

    const address = await server.start();
    try {
      const loginRes = await fetch(`${address.url}${API_ROUTES.authLogin}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-owner-password-123' }),
      });
      expect(loginRes.status).toBe(200);
      const cookieHeader = loginRes.headers.get('set-cookie')!.split(';')[0]!;

      const statusRes = await fetch(
        `${address.url}${SYSTEM_TLS_API_ROUTES.tlsStatus}`,
        { headers: { cookie: cookieHeader } },
      );
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as SystemTlsStatusResponse;
      expect(status.lanHttpOrigins).toEqual([
        `http://${lanIp}:${address.port}`,
        `http://${ethIp}:${address.port}`,
        `http://${wslIp}:${address.port}`,
        `http://${clashIp}:${address.port}`,
      ]);
      expect(status.localCaHttpsOrigins).toEqual([
        `https://${lanIp}:${address.port}`,
        `https://${ethIp}:${address.port}`,
        `https://${wslIp}:${address.port}`,
        `https://${clashIp}:${address.port}`,
      ]);
    } finally {
      await server.stop();
    }
  });
});
