import 'reflect-metadata';
import {
  X509Certificate,
  createHash,
  createPrivateKey,
  randomBytes,
  webcrypto,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Server as HttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import * as x509 from '@peculiar/x509';
import type { SystemTlsStatusResponse } from '@qiandu/shared';
import { isLoopbackHost } from '../http/host-safety.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';

type X509Crypto = ReturnType<typeof x509.cryptoProvider.get>;
type X509CreateParams = Parameters<
  typeof x509.X509CertificateGenerator.create
>[0];
type X509SelfSignedParams = Parameters<
  typeof x509.X509CertificateGenerator.createSelfSigned
>[0];
type X509SigningKey = Extract<
  X509CreateParams,
  { signingKey: unknown }
>['signingKey'];

x509.cryptoProvider.set(webcrypto as unknown as X509Crypto);

const TLS_DIR_NAME = 'tls';
const ROOT_CA_CERT_FILE = 'root-ca.pem';
const ROOT_CA_KEY_FILE = 'root-ca.key';
const LEAF_CERT_FILE = 'leaf.pem';
const LEAF_KEY_FILE = 'leaf.key';
const TLS_META_FILE = 'tls-meta.json';

const ROOT_CA_SUBJECT = 'CN=Qiandu Local Root CA, O=Qiandu Self-Hosted';
const LEAF_SUBJECT = 'CN=Qiandu Local Server';

const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const ROOT_CA_VALIDITY_DAYS = 3650;
const LEAF_VALIDITY_DAYS = 365;
const LEAF_RENEW_THRESHOLD_MS = 30 * DAY_MS;

const ECDSA_ALGORITHM: webcrypto.EcKeyGenParams & webcrypto.EcdsaParams = {
  name: 'ECDSA',
  namedCurve: 'P-256',
  hash: 'SHA-256',
};

const SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1';

interface LocalTlsCaState {
  readonly rootCaPem: string;
  readonly rootCaFingerprintSha256: string;
  readonly leafCertPem: string;
  readonly leafKeyPem: string;
  readonly leafNotAfter: string;
  readonly sanIps: readonly string[];
  readonly sanDns: readonly string[];
  readonly resigned: boolean;
}

interface LanNetworkInterface {
  readonly name?: string;
  readonly address: string;
}

export interface LocalTlsCaOptions {
  readonly dataDir: DataDirLayout;
  readonly listLanIpv4Addresses?: () => readonly string[];
  readonly listLanNetworkInterfaces?: () => readonly LanNetworkInterface[];
  readonly listExtraDnsNames?: () => readonly string[];
  readonly now?: () => number;
  readonly onLeafKeyRotated?: (leafKeyPem: string) => void;
}

export interface LocalTlsCa {
  ensureFreshLeafCertificate(): Promise<LocalTlsCaState>;
  getStatus(options: {
    readonly port: number;
    readonly externalHttpsOrigin: string | null;
    readonly host?: string;
  }): Promise<SystemTlsStatusResponse>;
  getRootCaPem(): Promise<string>;
  getMobileconfigXml(): Promise<string>;
  attachHttpsServer(server: HttpsServer): void;
  detachHttpsServer(): void;
}

interface PersistedTlsMeta {
  readonly rootCaFingerprintSha256: string;
  readonly leafNotAfter: string;
  readonly sanIps: readonly string[];
  readonly sanDns: readonly string[];
  readonly updatedAt: string;
}

function arrayBufferToPem(buffer: ArrayBuffer, label: string): string {
  const base64 = Buffer.from(buffer).toString('base64');
  const wrapped = base64.match(/.{1,64}/g)?.join('\n') ?? base64;
  return `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----\n`;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bytes = Buffer.from(body, 'base64');
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}

function generateSerialNumber(): string {
  const bytes = randomBytes(16);
  // Clear MSB so DER INTEGER encoding stays positive without needing a leading 0x00.
  bytes[0] = (bytes[0] ?? 0) & 0x7f;
  if (bytes[0] === 0) {
    bytes[0] = 0x01;
  }
  return bytes.toString('hex');
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(dirPath, 0o700);
  }
}

function writeSecretFileAtomic(
  dataDir: DataDirLayout,
  fileName: string,
  content: string,
): void {
  const target = dataDir.resolveRelative('secrets', TLS_DIR_NAME, fileName);
  const tempName = `.${fileName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const temp = dataDir.resolveRelative('secrets', TLS_DIR_NAME, tempName);

  writeFileSync(temp.absolutePath, content, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  try {
    if (process.platform !== 'win32') {
      chmodSync(temp.absolutePath, 0o600);
    }
    renameSync(temp.absolutePath, target.absolutePath);
    if (process.platform !== 'win32') {
      chmodSync(target.absolutePath, 0o600);
    }
  } catch (error) {
    try {
      unlinkSync(temp.absolutePath);
    } catch {
      // Ignore cleanup failure after unsuccessful rename.
    }
    throw error;
  }
}

const VIRTUAL_INTERFACE_NAME_PATTERN =
  /vethernet|wsl|hyper-?v|docker|^br-|veth|virbr|vmnet|vbox|virtualbox|tailscale|wireguard|^wg\d*$|^u?(?:tun|tap)\d*$|tunnel|clash|mihomo|sing-box|zerotier|^zt|hamachi|npcap|loopback|^ppp\d*$|flannel|cni|kube|podman|teredo|isatap/i;

function isVirtualInterfaceName(name: string | undefined): boolean {
  if (!name) return false;
  return VIRTUAL_INTERFACE_NAME_PATTERN.test(name.trim());
}

function classifyLanIpv4Rank(entry: LanNetworkInterface): number {
  const parts = entry.address.split('.').map((part) => Number.parseInt(part, 10));
  const o0 = parts[0] ?? -1;
  const o1 = parts[1] ?? -1;
  const isHomeLan = o0 === 192 && o1 === 168;
  const isPrivateLan = o0 === 10 || (o0 === 172 && o1 >= 16 && o1 <= 31);
  const isCgnat = o0 === 100 && o1 >= 64 && o1 <= 127;
  const isBenchmark = o0 === 198 && (o1 === 18 || o1 === 19);
  const isVirtual =
    isVirtualInterfaceName(entry.name) || isCgnat || isBenchmark;

  if (!isVirtual) {
    if (isHomeLan) return 0;
    if (isPrivateLan) return 1;
    return 2;
  }
  if (isHomeLan) return 10;
  if (isPrivateLan) return 11;
  if (isCgnat) return 12;
  if (isBenchmark) return 13;
  return 14;
}

function rankLanIpv4Interfaces(
  raw: readonly LanNetworkInterface[],
): string[] {
  const bestRankByIp = new Map<string, number>();
  for (const entry of raw) {
    const trimmed = entry.address.trim();
    if (isIP(trimmed) !== 4) {
      continue;
    }
    if (trimmed.startsWith('127.') || trimmed.startsWith('169.254.')) {
      continue;
    }
    const rank = classifyLanIpv4Rank({ name: entry.name, address: trimmed });
    const prev = bestRankByIp.get(trimmed);
    if (prev === undefined || rank < prev) {
      bestRankByIp.set(trimmed, rank);
    }
  }
  return [...bestRankByIp.entries()]
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([ip]) => ip);
}

function normalizeDnsList(raw: readonly string[]): string[] {
  const seen = new Set<string>(['localhost']);
  for (const entry of raw) {
    const trimmed = entry.trim().toLowerCase();
    if (trimmed.length > 0 && !trimmed.includes(' ') && isIP(trimmed) === 0) {
      seen.add(trimmed);
    }
  }
  return [...seen].sort();
}

function defaultListLanNetworkInterfaces(): LanNetworkInterface[] {
  const interfaces = networkInterfaces();
  const candidates: LanNetworkInterface[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) {
      continue;
    }
    for (const { internal, family, address } of entries) {
      if (internal || family !== 'IPv4') {
        continue;
      }
      candidates.push({ name, address });
    }
  }
  return candidates;
}

function parseCertificateSans(cert: X509Certificate): {
  readonly ips: readonly string[];
  readonly dns: readonly string[];
} {
  const san = cert.subjectAltName;
  if (!san) {
    return { ips: [], dns: [] };
  }
  const ips = new Set<string>();
  const dns = new Set<string>();
  for (const part of san.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('IP Address:')) {
      const ip = trimmed.slice('IP Address:'.length).trim();
      if (ip.length > 0) {
        ips.add(ip);
      }
    } else if (trimmed.startsWith('DNS:')) {
      const host = trimmed.slice('DNS:'.length).trim().toLowerCase();
      if (host.length > 0) {
        dns.add(host);
      }
    }
  }
  return {
    ips: [...ips].sort(),
    dns: [...dns].sort(),
  };
}

function hasSameCanonicalIpv6(existing: ReadonlySet<string>, ip: string) {
  if (existing.has(ip)) {
    return true;
  }
  if (ip === '::1') {
    return existing.has('0:0:0:0:0:0:0:1');
  }
  return false;
}

function formatDeterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ]
    .join('-')
    .toUpperCase();
}

function buildMobileconfigPlist(rootCaPem: string): string {
  const cert = new X509Certificate(rootCaPem);
  const base64Der = cert.raw.toString('base64');
  const wrappedDer = base64Der.match(/.{1,64}/g)?.join('\n') ?? base64Der;
  const certUuid = formatDeterministicUuid(
    `qiandu-root-ca-cert:${cert.fingerprint256}`,
  );
  const profileUuid = formatDeterministicUuid(
    `qiandu-root-ca-profile:${cert.fingerprint256}`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>PayloadContent</key>',
    '  <array>',
    '    <dict>',
    '      <key>PayloadCertificateFileName</key>',
    '      <string>qiandu-local-ca.crt</string>',
    '      <key>PayloadContent</key>',
    '      <data>',
    wrappedDer,
    '      </data>',
    '      <key>PayloadDescription</key>',
    '      <string>Installs the Qiandu Local Root CA for trusted LAN HTTPS access.</string>',
    '      <key>PayloadDisplayName</key>',
    '      <string>Qiandu Local Root CA</string>',
    '      <key>PayloadIdentifier</key>',
    '      <string>app.qiandu.tls-root-ca.cert</string>',
    '      <key>PayloadType</key>',
    '      <string>com.apple.security.root</string>',
    '      <key>PayloadUUID</key>',
    `      <string>${certUuid}</string>`,
    '      <key>PayloadVersion</key>',
    '      <integer>1</integer>',
    '    </dict>',
    '  </array>',
    '  <key>PayloadDescription</key>',
    '  <string>Trust your self-hosted Qiandu server over HTTPS on your local network.</string>',
    '  <key>PayloadDisplayName</key>',
    '  <string>Qiandu Local Root CA</string>',
    '  <key>PayloadIdentifier</key>',
    '  <string>app.qiandu.tls-root-ca</string>',
    '  <key>PayloadOrganization</key>',
    '  <string>Qiandu Self-Hosted</string>',
    '  <key>PayloadRemovalDisallowed</key>',
    '  <false/>',
    '  <key>PayloadType</key>',
    '  <string>Configuration</string>',
    '  <key>PayloadUUID</key>',
    `  <string>${profileUuid}</string>`,
    '  <key>PayloadVersion</key>',
    '  <integer>1</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function writeTlsMeta(
  dataDir: DataDirLayout,
  meta: PersistedTlsMeta,
): void {
  writeSecretFileAtomic(
    dataDir,
    TLS_META_FILE,
    `${JSON.stringify(meta, null, 2)}\n`,
  );
}

function isFileReadable(filePath: string): boolean {
  return existsSync(filePath);
}

export function createLocalTlsCa(options: LocalTlsCaOptions): LocalTlsCa {
  const { dataDir } = options;
  const listLanInterfaces =
    options.listLanNetworkInterfaces ??
    (options.listLanIpv4Addresses
      ? () =>
          options.listLanIpv4Addresses!().map((address) => ({ address }))
      : defaultListLanNetworkInterfaces);
  const listExtraDns = options.listExtraDnsNames ?? (() => []);
  const now = options.now ?? (() => Date.now());
  const onLeafKeyRotated = options.onLeafKeyRotated;

  const tlsDir = dataDir.resolveRelative('secrets', TLS_DIR_NAME).absolutePath;
  const rootCertPath = dataDir.resolveRelative(
    'secrets',
    TLS_DIR_NAME,
    ROOT_CA_CERT_FILE,
  ).absolutePath;
  const rootKeyPath = dataDir.resolveRelative(
    'secrets',
    TLS_DIR_NAME,
    ROOT_CA_KEY_FILE,
  ).absolutePath;
  const leafCertPath = dataDir.resolveRelative(
    'secrets',
    TLS_DIR_NAME,
    LEAF_CERT_FILE,
  ).absolutePath;
  const leafKeyPath = dataDir.resolveRelative(
    'secrets',
    TLS_DIR_NAME,
    LEAF_KEY_FILE,
  ).absolutePath;

  let attachedHttpsServer: HttpsServer | null = null;
  let inFlightEnsure: Promise<LocalTlsCaState> | null = null;

  async function loadOrCreateRootCa(): Promise<{
    readonly rootCaPem: string;
    readonly rootCaKey: webcrypto.CryptoKey;
    readonly rootCaCert: X509Certificate;
  }> {
    ensurePrivateDir(tlsDir);

    const certExists = isFileReadable(rootCertPath);
    const keyExists = isFileReadable(rootKeyPath);
    if (certExists || keyExists) {
      let rootCaPem: string;
      let rootCaKeyPem: string;
      try {
        rootCaPem = readFileSync(rootCertPath, 'utf8');
        rootCaKeyPem = readFileSync(rootKeyPath, 'utf8');
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (code !== 'ENOENT') {
          throw err;
        }
        // Only regenerate when one of the files is missing (ENOENT).
        rootCaPem = '';
        rootCaKeyPem = '';
      }
      if (rootCaPem.length > 0 && rootCaKeyPem.length > 0) {
        const rootCaCert = new X509Certificate(rootCaPem);
        if (!rootCaCert.ca) {
          throw new Error('Existing root-ca.pem is not a CA certificate.');
        }
        const rootCaKey = await webcrypto.subtle.importKey(
          'pkcs8',
          pemToArrayBuffer(rootCaKeyPem),
          ECDSA_ALGORITHM,
          false,
          ['sign'],
        );
        return { rootCaPem, rootCaKey, rootCaCert };
      }
    }

    const keys = await webcrypto.subtle.generateKey(ECDSA_ALGORITHM, true, [
      'sign',
      'verify',
    ]);
    const nowMs = now();
    const notBefore = new Date(nowMs - CLOCK_SKEW_MS);
    const notAfter = new Date(
      notBefore.getTime() + ROOT_CA_VALIDITY_DAYS * DAY_MS,
    );

    const ski = await x509.SubjectKeyIdentifierExtension.create(
      keys.publicKey as unknown as Parameters<
        typeof x509.SubjectKeyIdentifierExtension.create
      >[0],
    );
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: generateSerialNumber(),
      name: ROOT_CA_SUBJECT,
      notBefore,
      notAfter,
      signingAlgorithm: ECDSA_ALGORITHM,
      keys: keys as unknown as X509SelfSignedParams['keys'],
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
          true,
        ),
        ski,
      ],
    });

    const rootCaPem = `${cert.toString('pem')}\n`;
    const rootCaKeyPkcs8 = await webcrypto.subtle.exportKey(
      'pkcs8',
      keys.privateKey,
    );
    const rootCaKeyPem = arrayBufferToPem(rootCaKeyPkcs8, 'PRIVATE KEY');

    writeSecretFileAtomic(dataDir, ROOT_CA_KEY_FILE, rootCaKeyPem);
    writeSecretFileAtomic(dataDir, ROOT_CA_CERT_FILE, rootCaPem);

    const rootCaCert = new X509Certificate(rootCaPem);
    return {
      rootCaPem,
      rootCaKey: keys.privateKey,
      rootCaCert,
    };
  }

  async function issueLeafCertificate(params: {
    readonly rootCaPem: string;
    readonly rootCaKey: webcrypto.CryptoKey;
    readonly rootCaCert: X509Certificate;
    readonly lanIps: readonly string[];
    readonly dnsNames: readonly string[];
    readonly nowMs: number;
  }): Promise<LocalTlsCaState> {
    const leafKeys = await webcrypto.subtle.generateKey(ECDSA_ALGORITHM, true, [
      'sign',
      'verify',
    ]);
    const notBefore = new Date(params.nowMs - CLOCK_SKEW_MS);
    const notAfter = new Date(
      notBefore.getTime() + LEAF_VALIDITY_DAYS * DAY_MS,
    );

    const sanIps = [...new Set(['127.0.0.1', '::1', ...params.lanIps])].sort();
    const sanDns = [...params.dnsNames];
    const sanEntries: x509.JsonGeneralName[] = [
      ...sanDns.map((value) => ({ type: 'dns' as const, value })),
      ...sanIps.map((value) => ({ type: 'ip' as const, value })),
    ];

    const rootCertX509 = new x509.X509Certificate(params.rootCaPem);
    const leafCert = await x509.X509CertificateGenerator.create({
      serialNumber: generateSerialNumber(),
      subject: LEAF_SUBJECT,
      issuer: rootCertX509.subject,
      notBefore,
      notAfter,
      signingAlgorithm: ECDSA_ALGORITHM,
      publicKey: leafKeys.publicKey as unknown as X509CreateParams['publicKey'],
      signingKey: params.rootCaKey as unknown as X509SigningKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.digitalSignature |
            x509.KeyUsageFlags.keyEncipherment,
          true,
        ),
        new x509.ExtendedKeyUsageExtension([SERVER_AUTH_OID], false),
        new x509.SubjectAlternativeNameExtension(sanEntries),
      ],
    });

    const leafCertPem = `${leafCert.toString('pem')}\n`;
    const leafKeyPkcs8 = await webcrypto.subtle.exportKey(
      'pkcs8',
      leafKeys.privateKey,
    );
    const leafKeyPem = arrayBufferToPem(leafKeyPkcs8, 'PRIVATE KEY');

    writeSecretFileAtomic(dataDir, LEAF_KEY_FILE, leafKeyPem);
    writeSecretFileAtomic(dataDir, LEAF_CERT_FILE, leafCertPem);

    const parsedLeaf = new X509Certificate(leafCertPem);
    const parsedSans = parseCertificateSans(parsedLeaf);
    const leafNotAfter = new Date(Date.parse(parsedLeaf.validTo)).toISOString();
    const rootCaFingerprintSha256 = params.rootCaCert.fingerprint256;

    writeTlsMeta(dataDir, {
      rootCaFingerprintSha256,
      leafNotAfter,
      sanIps: parsedSans.ips,
      sanDns: parsedSans.dns,
      updatedAt: new Date(params.nowMs).toISOString(),
    });

    attachedHttpsServer?.setSecureContext({
      key: leafKeyPem,
      cert: `${leafCertPem}\n${params.rootCaPem}`,
    });
    onLeafKeyRotated?.(leafKeyPem);

    return {
      rootCaPem: params.rootCaPem,
      rootCaFingerprintSha256,
      leafCertPem,
      leafKeyPem,
      leafNotAfter,
      sanIps: parsedSans.ips,
      sanDns: parsedSans.dns,
      resigned: true,
    };
  }

  async function ensureFreshLeafCertificateUnlocked(): Promise<LocalTlsCaState> {
    const nowMs = now();
    const lanIps = rankLanIpv4Interfaces(listLanInterfaces());
    const dnsNames = normalizeDnsList(listExtraDns());
    const { rootCaPem, rootCaKey, rootCaCert } = await loadOrCreateRootCa();

    if (isFileReadable(leafCertPath) && isFileReadable(leafKeyPath)) {
      try {
        const leafCertPem = readFileSync(leafCertPath, 'utf8');
        const leafKeyPem = readFileSync(leafKeyPath, 'utf8');
        const leafCert = new X509Certificate(leafCertPem);
        const leafPrivateKey = createPrivateKey(leafKeyPem);
        const keyMatchesCert = leafCert.checkPrivateKey(leafPrivateKey);
        const issuedByRoot =
          !leafCert.ca &&
          keyMatchesCert &&
          leafCert.checkIssued(rootCaCert) &&
          leafCert.verify(rootCaCert.publicKey);
        const validFromMs = Date.parse(leafCert.validFrom);
        const validToMs = Date.parse(leafCert.validTo);
        const isNotYetValid = !Number.isFinite(validFromMs) || validFromMs > nowMs;
        const hasEnoughLife =
          !isNotYetValid &&
          Number.isFinite(validToMs) &&
          validToMs - nowMs >= LEAF_RENEW_THRESHOLD_MS;
        const parsedSans = parseCertificateSans(leafCert);
        const existingIps = new Set(parsedSans.ips);
        const existingDns = new Set(parsedSans.dns);

        const requiredIps = ['127.0.0.1', '::1', ...lanIps];
        const coversAllIps = requiredIps.every((ip) =>
          hasSameCanonicalIpv6(existingIps, ip),
        );
        const coversAllDns = dnsNames.every((host) => existingDns.has(host));

        if (issuedByRoot && hasEnoughLife && coversAllIps && coversAllDns) {
          return {
            rootCaPem,
            rootCaFingerprintSha256: rootCaCert.fingerprint256,
            leafCertPem,
            leafKeyPem,
            leafNotAfter: new Date(validToMs).toISOString(),
            sanIps: parsedSans.ips,
            sanDns: parsedSans.dns,
            resigned: false,
          };
        }
      } catch {
        // Fall through to re-issue leaf certificate.
      }
    }

    return issueLeafCertificate({
      rootCaPem,
      rootCaKey,
      rootCaCert,
      lanIps,
      dnsNames,
      nowMs,
    });
  }

  function ensureFreshLeafCertificate(): Promise<LocalTlsCaState> {
    if (inFlightEnsure !== null) {
      return inFlightEnsure;
    }
    inFlightEnsure = ensureFreshLeafCertificateUnlocked().finally(() => {
      inFlightEnsure = null;
    });
    return inFlightEnsure;
  }

  return {
    ensureFreshLeafCertificate,
    async getStatus({ port, externalHttpsOrigin, host }) {
      const state = await ensureFreshLeafCertificate();
      const loopbackOnly =
        host !== undefined &&
        isLoopbackHost(host) &&
        externalHttpsOrigin === null;
      const lanIps = loopbackOnly
        ? []
        : rankLanIpv4Interfaces(listLanInterfaces());
      return {
        externalHttpsOrigin,
        localCaHttpsOrigins: lanIps.map((ip) => `https://${ip}:${port}`),
        lanHttpOrigins: lanIps.map((ip) => `http://${ip}:${port}`),
        rootCaFingerprintSha256: state.rootCaFingerprintSha256,
        leafNotAfter: state.leafNotAfter,
        sanIps: state.sanIps,
        sanDns: state.sanDns,
      };
    },
    async getRootCaPem() {
      const state = await ensureFreshLeafCertificate();
      return state.rootCaPem;
    },
    async getMobileconfigXml() {
      const state = await ensureFreshLeafCertificate();
      return buildMobileconfigPlist(state.rootCaPem);
    },
    attachHttpsServer(server: HttpsServer) {
      attachedHttpsServer = server;
    },
    detachHttpsServer() {
      attachedHttpsServer = null;
    },
  };
}
