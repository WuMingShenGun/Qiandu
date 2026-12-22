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

export function AiUnavailableInlineCard() {
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg bg-[var(--qiandu-wash)] px-3 py-2 text-xs text-[var(--qiandu-muted)]">
      连接 AI 后可用
      <a
        href="#/settings/models"
        className="text-[var(--qiandu-accent)] underline"
      >
        去设置
      </a>
    </span>
  );
}
