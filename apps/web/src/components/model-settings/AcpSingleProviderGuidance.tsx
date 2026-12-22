interface AcpSingleProviderGuidanceProps {
  readonly providerName?: string;
  readonly onDismiss: () => void;
}

export function AcpSingleProviderGuidance({
  providerName,
  onDismiss,
}: AcpSingleProviderGuidanceProps) {
  return (
    <div
      role="status"
      className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs"
    >
      <p className="font-medium text-[var(--qiandu-ink)]">
        当前已存在 AGY 接入点{providerName ? `「${providerName}」` : ''}
        ，系统仅支持一个逻辑 AGY 接入点。
      </p>
      <p className="text-[11px] leading-relaxed text-[var(--qiandu-muted)]">
        请直接在下方 AGY 卡片的「AGY
        账号池」中添加、登录或切换账号，无需重复创建接入点；重复创建会导致模型目录与用量统计重复。
      </p>
      <button
        type="button"
        onClick={onDismiss}
        className="rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] hover:bg-[var(--qiandu-wash)]"
      >
        知道了
      </button>
    </div>
  );
}
