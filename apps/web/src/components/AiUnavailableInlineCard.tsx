import type { CapabilityReasonCode } from '@qiandu/shared';

export function needsModelSetup(
  reason: CapabilityReasonCode | null | undefined,
) {
  return (
    reason === 'provider_not_configured' ||
    reason === 'acp_auth_required' ||
    reason === 'model_unavailable'
  );
}

const reasonLabels: Partial<Record<CapabilityReasonCode, string>> = {
  acp_auth_required: 'ACP 接入点尚未登录或验证',
  provider_not_configured: '尚未配置模型接入点',
  model_unavailable: '暂无已启用的可用模型',
};

export function AiUnavailableInlineCard({
  reason,
}: {
  readonly reason?: CapabilityReasonCode | null;
} = {}) {
  const message = (reason && reasonLabels[reason]) || '连接 AI 后可用';
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg bg-[var(--qiandu-wash)] px-3 py-2 text-xs text-[var(--qiandu-muted)]">
      {message}
      <a
        href="#/settings/models"
        className="text-[var(--qiandu-accent)] underline"
      >
        去设置
      </a>
    </span>
  );
}
