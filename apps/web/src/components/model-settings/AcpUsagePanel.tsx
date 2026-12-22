import { AlertCircle, Gauge, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AcpAccountSummary,
  AcpAccountUsageSnapshot,
  AcpUsageBucket,
  AcpUsageGroup,
  AcpUsageResponse,
} from '@qiandu/shared';
import { acpClient } from '../../lib/acp-client.ts';

interface AcpUsageSectionProps {
  readonly usage: AcpUsageResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: () => void;
}

interface AcpUsagePanelProps {
  readonly providerId: string;
  readonly reloadToken: number;
  readonly onUsageRefreshed?: (usage: AcpUsageResponse) => void;
}

interface AcpAccountUsageBlockProps {
  readonly providerId: string;
  readonly account: AcpAccountSummary;
  readonly displayName: string;
  readonly onAccountChanged?: () => void;
}

const UNREFRESHED_MESSAGE = '尚未刷新额度，点击「刷新额度」获取最新数据。';

function formatLocalTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  });
}

function bucketLabel(window: AcpUsageBucket['window']): string {
  return window === '5h' ? '5 小时剩余' : '每周剩余';
}

function bucketSortOrder(window: AcpUsageBucket['window']): number {
  return window === '5h' ? 0 : 1;
}

function remainingFillClass(fraction: number): string {
  if (fraction >= 0.5) {
    return 'bg-[var(--qiandu-sage)]';
  }
  if (fraction >= 0.2) {
    return 'bg-[var(--qiandu-warn-text)]';
  }
  return 'bg-[var(--qiandu-danger-text)]';
}

function formatResetTime(bucket: AcpUsageBucket): string {
  if (bucket.resetTime) {
    return `刷新时间：${formatLocalTimestamp(bucket.resetTime)}`;
  }
  if (bucket.remainingFraction >= 1) {
    return '满额';
  }
  return '刷新时间未知';
}

function UsageBucketRow({
  bucket,
  groupName,
}: {
  readonly bucket: AcpUsageBucket;
  readonly groupName: string;
}) {
  const percent = Math.round(bucket.remainingFraction * 100);
  const label = bucketLabel(bucket.window);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-[var(--qiandu-muted)]">{label}</span>
        <span className="font-mono font-medium text-[var(--qiandu-ink)]">
          {percent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${groupName} ${label}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--qiandu-wash)]"
      >
        <div
          className={`h-full rounded-full ${remainingFillClass(
            bucket.remainingFraction,
          )}`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="text-[10px] text-[var(--qiandu-muted)]">
        {formatResetTime(bucket)}
      </p>
      {bucket.description && (
        <p className="text-[10px] text-[var(--qiandu-muted)]">
          {bucket.description}
        </p>
      )}
    </div>
  );
}

function UsageGroupCard({ group }: { readonly group: AcpUsageGroup }) {
  const buckets = [...group.buckets].sort(
    (a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window),
  );
  return (
    <div className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2.5">
      <div className="space-y-0.5">
        <p className="font-medium text-[var(--qiandu-ink)]">{group.name}</p>
        {group.description && (
          <p className="text-[10px] text-[var(--qiandu-muted)]">
            {group.description}
          </p>
        )}
      </div>
      {buckets.map((bucket) => (
        <UsageBucketRow
          key={bucket.window}
          bucket={bucket}
          groupName={group.name}
        />
      ))}
    </div>
  );
}

function AcpUsageGroups({
  groups,
}: {
  readonly groups: readonly AcpUsageGroup[];
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {groups.map((group, index) => (
        <UsageGroupCard key={`${group.name}-${index}`} group={group} />
      ))}
    </div>
  );
}

function UsageNotice({
  tone,
  message,
}: {
  readonly tone: 'warn' | 'danger';
  readonly message: string;
}) {
  const className =
    tone === 'danger'
      ? 'border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]'
      : 'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]';
  return (
    <p
      role="alert"
      className={`flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] ${className}`}
    >
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

function degradedTone(status: AcpUsageResponse['status']): 'warn' | 'danger' {
  return status === 'not_logged_in' || status === 'timeout' ? 'warn' : 'danger';
}

export function AcpUsageSection({
  usage,
  loading,
  error,
  onRefresh,
}: AcpUsageSectionProps) {
  const okUsage = usage?.status === 'ok' ? usage : null;
  const unrefreshedUsage = usage?.status === 'not_fetched' ? usage : null;
  const degradedUsage =
    usage && usage.status !== 'ok' && usage.status !== 'not_fetched'
      ? usage
      : null;
  return (
    <section
      aria-label="账号额度"
      className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Gauge
            className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h4 className="text-[11px] font-medium text-[var(--qiandu-ink)]">
            账号额度
          </h4>
          {usage?.fetchedAt && (
            <span className="font-mono text-[10px] text-[var(--qiandu-muted)]">
              上次刷新：
              <time dateTime={usage.fetchedAt}>
                {formatLocalTimestamp(usage.fetchedAt)}
              </time>
              {usage.cached ? '（缓存）' : ''}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={onRefresh}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          刷新额度
        </button>
      </div>
      {okUsage && <AcpUsageGroups groups={okUsage.groups} />}
      {unrefreshedUsage && (
        <p className="text-[11px] text-[var(--qiandu-muted)]">
          {unrefreshedUsage.message || UNREFRESHED_MESSAGE}
        </p>
      )}
      {degradedUsage && (
        <UsageNotice
          tone={degradedTone(degradedUsage.status)}
          message={degradedUsage.message}
        />
      )}
      {error && <UsageNotice tone="danger" message={error} />}
      {loading && !usage && !error && (
        <p className="text-[11px] text-[var(--qiandu-muted)]">
          正在加载账号额度…
        </p>
      )}
    </section>
  );
}

export function AcpAccountUsageBlock({
  providerId,
  account,
  displayName,
  onAccountChanged,
}: AcpAccountUsageBlockProps) {
  const [snapshot, setSnapshot] = useState<AcpAccountUsageSnapshot | null>(
    account.usageSnapshot,
  );
  const [updatedAt, setUpdatedAt] = useState<string | null>(
    account.usageUpdatedAt ?? account.usageSnapshot?.fetchedAt ?? null,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guardRef = useRef<{
    sequence: number;
    controller: AbortController | null;
  }>({ sequence: 0, controller: null });

  useEffect(() => {
    const guard = guardRef.current;
    return () => {
      guard.sequence += 1;
      guard.controller?.abort();
      guard.controller = null;
    };
  }, []);

  const canRefresh =
    account.authStatus === 'logged_in' ||
    (account.isActive && account.authStatus === 'expired');

  const handleRefresh = () => {
    if (refreshing) {
      return;
    }
    const guard = guardRef.current;
    guard.controller?.abort();
    const controller = new AbortController();
    guard.controller = controller;
    guard.sequence += 1;
    const sequence = guard.sequence;
    setRefreshing(true);
    setError(null);
    void acpClient
      .getAccountUsage(providerId, account.id, {
        refresh: true,
        signal: controller.signal,
      })
      .then(
        (usage) => {
          if (controller.signal.aborted || guard.sequence !== sequence) {
            return;
          }
          guard.controller = null;
          const fetchedAt = usage.fetchedAt ?? new Date().toISOString();
          setSnapshot({
            status: usage.status,
            message: usage.message,
            groups: usage.groups,
            fetchedAt,
          });
          setUpdatedAt(fetchedAt);
          setRefreshing(false);
          onAccountChanged?.();
        },
        (err: unknown) => {
          if (controller.signal.aborted || guard.sequence !== sequence) {
            return;
          }
          guard.controller = null;
          setRefreshing(false);
          setError(
            err instanceof Error ? err.message : '刷新额度失败，请稍后重试。',
          );
        },
      );
  };

  const okSnapshot = snapshot?.status === 'ok' ? snapshot : null;
  const degradedSnapshot =
    snapshot && snapshot.status !== 'ok' && snapshot.status !== 'not_fetched'
      ? snapshot
      : null;
  const placeholder = !snapshot || snapshot.status === 'not_fetched';

  return (
    <section
      aria-label={`账号额度 ${displayName}`}
      data-account-usage={account.id}
      className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Gauge
            className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h5 className="text-[11px] font-medium text-[var(--qiandu-ink)]">
            账号额度
          </h5>
          <span className="font-mono text-[10px] text-[var(--qiandu-muted)]">
            {updatedAt ? (
              <>
                上次刷新时间：
                <time dateTime={updatedAt}>
                  {formatLocalTimestamp(updatedAt)}
                </time>
              </>
            ) : (
              '尚未刷新'
            )}
          </span>
        </div>
        {canRefresh && (
          <button
            type="button"
            disabled={refreshing}
            aria-label={`刷新额度 ${displayName}`}
            aria-busy={refreshing}
            onClick={handleRefresh}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            刷新额度
          </button>
        )}
      </div>
      {okSnapshot && <AcpUsageGroups groups={okSnapshot.groups} />}
      {placeholder && (
        <p className="text-[11px] text-[var(--qiandu-muted)]">
          {UNREFRESHED_MESSAGE}
        </p>
      )}
      {degradedSnapshot && (
        <UsageNotice
          tone={degradedTone(degradedSnapshot.status)}
          message={degradedSnapshot.message}
        />
      )}
      {error && <UsageNotice tone="danger" message={error} />}
      {refreshing && !snapshot && !error && (
        <p className="text-[11px] text-[var(--qiandu-muted)]">正在刷新额度…</p>
      )}
    </section>
  );
}

interface UsageLoadState {
  readonly usage: AcpUsageResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export function AcpUsagePanel({
  providerId,
  reloadToken,
  onUsageRefreshed,
}: AcpUsagePanelProps) {
  const [state, setState] = useState<UsageLoadState>({
    usage: null,
    loading: true,
    error: null,
  });
  const guardRef = useRef<{
    sequence: number;
    controller: AbortController | null;
  }>({ sequence: 0, controller: null });
  const onUsageRefreshedRef = useRef(onUsageRefreshed);
  useEffect(() => {
    onUsageRefreshedRef.current = onUsageRefreshed;
  }, [onUsageRefreshed]);

  const beginRequest = useCallback(
    (refresh: boolean) => {
      const guard = guardRef.current;
      guard.controller?.abort();
      const controller = new AbortController();
      guard.controller = controller;
      guard.sequence += 1;
      const sequence = guard.sequence;
      void acpClient
        .getUsage(providerId, { refresh, signal: controller.signal })
        .then(
          (usage) => {
            if (controller.signal.aborted || guard.sequence !== sequence) {
              return;
            }
            setState({ usage, loading: false, error: null });
            if (refresh) {
              onUsageRefreshedRef.current?.(usage);
            }
          },
          (err: unknown) => {
            if (controller.signal.aborted || guard.sequence !== sequence) {
              return;
            }
            const message =
              err instanceof Error ? err.message : '账号额度加载失败。';
            setState((previous) => ({
              ...previous,
              loading: false,
              error: message,
            }));
          },
        );
    },
    [providerId],
  );

  useEffect(() => {
    beginRequest(false);
    const guard = guardRef.current;
    return () => {
      guard.sequence += 1;
      guard.controller?.abort();
    };
  }, [beginRequest, reloadToken]);

  const handleRefresh = () => {
    setState((previous) => ({ ...previous, loading: true, error: null }));
    beginRequest(true);
  };

  return (
    <AcpUsageSection
      usage={state.usage}
      loading={state.loading}
      error={state.error}
      onRefresh={handleRefresh}
    />
  );
}
