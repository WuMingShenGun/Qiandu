import { ShieldCheck } from 'lucide-react';
import { useMemo } from 'react';
import {
  SYSTEM_TLS_API_ROUTES,
  type PairingTlsMode,
  type SystemTlsStatusResponse,
} from '@qiandu/shared';
import { buildQrSvgPath } from '../../lib/qr-svg.ts';

export const TRACK_LABELS: Readonly<Record<PairingTlsMode, string>> = {
  external_https: 'Tailscale / 反代 HTTPS',
  local_ca_https: '局域网内置根证书 HTTPS',
  lan_http_online_only: '裸 HTTP 在线快连',
};

export const TRACK_MODES: readonly PairingTlsMode[] = [
  'external_https',
  'local_ca_https',
  'lan_http_online_only',
];

export function resolveDefaultPairingTrack(
  status: SystemTlsStatusResponse,
): PairingTlsMode {
  if (status.externalHttpsOrigin) return 'external_https';
  if (status.localCaHttpsOrigins.length > 0) return 'local_ca_https';
  return 'lan_http_online_only';
}

export function resolveOriginForTrack(
  status: SystemTlsStatusResponse | null,
  track: PairingTlsMode,
  lanIndex = 0,
): string | null {
  if (!status) return null;
  if (track === 'external_https') return status.externalHttpsOrigin;
  const list =
    track === 'local_ca_https'
      ? status.localCaHttpsOrigins
      : status.lanHttpOrigins;
  return list[lanIndex] ?? list[0] ?? null;
}

export function resolveCertBaseForSelection(
  status: SystemTlsStatusResponse | null,
  selectedOrigin: string | null,
  lanIndex: number,
): string {
  if (!status || status.lanHttpOrigins.length === 0) return '';
  if (selectedOrigin) {
    try {
      const targetHost = new URL(selectedOrigin).host;
      const match = status.lanHttpOrigins.find((candidate) => {
        try {
          return new URL(candidate).host === targetHost;
        } catch {
          return false;
        }
      });
      if (match) return match;
    } catch {
      // Fall through to index lookup.
    }
  }
  return status.lanHttpOrigins[lanIndex] ?? status.lanHttpOrigins[0] ?? '';
}

export function formatOriginHostLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function QrSvgBox({
  value,
  label,
  size = 152,
}: {
  readonly value: string;
  readonly label: string;
  readonly size?: number;
}) {
  const qr = useMemo(() => {
    try {
      return buildQrSvgPath(value, 3);
    } catch {
      return null;
    }
  }, [value]);
  if (!qr) {
    return (
      <p className="text-xs text-[var(--qiandu-warn-text)]">
        二维码内容过长，请直接复制链接。
      </p>
    );
  }
  return (
    <svg
      role="img"
      aria-label={label}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
      shapeRendering="crispEdges"
      className="rounded-lg border border-[var(--qiandu-border)] bg-white p-1"
    >
      <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
      <path d={qr.d} fill="#111111" />
    </svg>
  );
}

export function PairingCertCard({ certBase }: { readonly certBase: string }) {
  const mobileconfigHref = `${certBase}${SYSTEM_TLS_API_ROUTES.localCaMobileconfig}`;
  const androidCertHref = `${certBase}${SYSTEM_TLS_API_ROUTES.localCaCrt}`;
  return (
    <section className="mb-4 flex flex-wrap items-center gap-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3.5 text-xs">
      {certBase && (
        <QrSvgBox
          value={mobileconfigHref}
          label="iOS 根证书描述文件二维码"
          size={108}
        />
      )}
      <div className="min-w-0 flex-1 space-y-1 text-[var(--qiandu-muted)]">
        <p className="flex items-center gap-1 font-medium text-[var(--qiandu-ink)]">
          <ShieldCheck className="h-4 w-4 text-[var(--qiandu-accent)]" />
          第一步：首次连接安装根证书
        </p>
        <p>1. 下载描述文件 → 2. 设置中安装 → 3. 证书信任设置开启信任开关</p>
        <div className="flex flex-wrap gap-2 pt-1">
          <a
            href={mobileconfigHref}
            className="rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 font-medium text-[var(--qiandu-accent)]"
          >
            iOS 描述文件
          </a>
          <a
            href={androidCertHref}
            className="rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 font-medium text-[var(--qiandu-accent)]"
          >
            Android 证书 (.crt)
          </a>
        </div>
      </div>
    </section>
  );
}
