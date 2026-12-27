import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  CreatePairTokenResponse,
  SystemTlsStatusResponse,
} from '@qiandu/shared';
import {
  DevicePairingModal,
  resolveDefaultPairingTrack,
} from './DevicePairingModal.tsx';

const FULL_TLS_STATUS: SystemTlsStatusResponse = {
  externalHttpsOrigin: 'https://reader.example.invalid:3721',
  localCaHttpsOrigins: ['https://203.0.113.20:3721'],
  lanHttpOrigins: ['http://203.0.113.20:3721'],
  rootCaFingerprintSha256: 'AA:BB:CC:DD',
  leafNotAfter: '2027-12-27T00:00:00.000Z',
  sanIps: ['127.0.0.1', '203.0.113.20'],
  sanDns: ['localhost'],
};

const LOOPBACK_ONLY_STATUS: SystemTlsStatusResponse = {
  externalHttpsOrigin: null,
  localCaHttpsOrigins: [],
  lanHttpOrigins: [],
  rootCaFingerprintSha256: 'AA:BB:CC:DD',
  leafNotAfter: '2027-12-27T00:00:00.000Z',
  sanIps: ['127.0.0.1'],
  sanDns: ['localhost'],
};

const SAMPLE_TOKEN: CreatePairTokenResponse = {
  pairingId: 'pair-1',
  rawToken: 'raw-token-0123456789abcdef0123456789abcdef',
  pairingUrl:
    'https://203.0.113.20:3721/#pair=raw-token-0123456789abcdef0123456789abcdef',
  tlsMode: 'local_ca_https',
  expiresAtMs: Date.now() + 60_000,
};

describe('DevicePairingModal', () => {
  it('picks Track A when external HTTPS is available, otherwise Track B or Track C', () => {
    expect(resolveDefaultPairingTrack(FULL_TLS_STATUS)).toBe('external_https');
    expect(
      resolveDefaultPairingTrack({
        ...FULL_TLS_STATUS,
        externalHttpsOrigin: null,
      }),
    ).toBe('local_ca_https');
    expect(resolveDefaultPairingTrack(LOOPBACK_ONLY_STATUS)).toBe(
      'lan_http_online_only',
    );
  });

  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      createElement(DevicePairingModal, {
        open: false,
        onClose: () => undefined,
      }),
    );
    expect(html).toBe('');
  });

  it('renders all 3 tracks and Track B cert QR + 3-line iOS trust guide when initialTrack is local_ca_https', () => {
    const html = renderToStaticMarkup(
      createElement(DevicePairingModal, {
        open: true,
        onClose: () => undefined,
        initialTrack: 'local_ca_https',
        initialStatus: FULL_TLS_STATUS,
        initialPairToken: SAMPLE_TOKEN,
      }),
    );

    expect(html).toContain('Tailscale / 反代 HTTPS');
    expect(html).toContain('局域网内置根证书 HTTPS');
    expect(html).toContain('裸 HTTP 在线快连');

    expect(html).toContain('/v1/system/local-ca.mobileconfig');
    expect(html).toContain('/v1/system/local-ca.crt');
    expect(html).toContain('下载描述文件');
    expect(html).toContain('设置中安装');
    expect(html).toContain('证书信任设置');
    expect(html).toContain('<svg');
    expect(html).toContain('<path');
    expect(html).not.toContain('NaN');
  });

  it('warns clearly on Track C (bare HTTP) that offline packs are unavailable and guides loopback-only hosts', () => {
    const httpHtml = renderToStaticMarkup(
      createElement(DevicePairingModal, {
        open: true,
        onClose: () => undefined,
        initialTrack: 'lan_http_online_only',
        initialStatus: LOOPBACK_ONLY_STATUS,
      }),
    );

    expect(httpHtml).toContain('不支持离线随身包');
    expect(httpHtml).toContain('QIANDU_HOST=0.0.0.0');
    expect(httpHtml).toContain('QIANDU_AUTH_MODE=password');
  });
});
