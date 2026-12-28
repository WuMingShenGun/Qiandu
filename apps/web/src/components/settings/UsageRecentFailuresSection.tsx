import { AlertCircle, ChevronDown, RefreshCw } from 'lucide-react';
import type { ModelUsageLogEntry } from '@qiandu/shared';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { useRecentUsageFailures } from './useUsageAnalytics.ts';
import {
  formatTaskTypeLabel,
  formatUsageTimestamp,
} from './usage-analytics-format.ts';

interface UsageRecentFailuresViewProps {
  readonly logs: readonly ModelUsageLogEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: () => void;
  readonly defaultOpen?: boolean;
}

export function UsageRecentFailuresView({
  logs,
  loading,
  error,
  onRefresh,
  defaultOpen = false,
}: UsageRecentFailuresViewProps) {
  return (
    <details
      open={defaultOpen}
      className="group rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] font-sans text-xs"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 font-medium text-[var(--qiandu-ink)] select-none hover:bg-[var(--qiandu-wash)]">
        <span className="inline-flex items-center gap-2">
          <ChevronDown
            className="h-4 w-4 text-[var(--qiandu-muted)] transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
          <span>最近失败调用</span>
          {logs.length > 0 && (
            <span className="rounded-full bg-[var(--qiandu-danger-bg)] px-2 py-0.5 font-mono text-[11px] text-[var(--qiandu-danger-text)]">
              {logs.length}
            </span>
          )}
        </span>
        <span className="text-[11px] font-normal text-[var(--qiandu-muted)]">
          展开查看脱敏错误详情
        </span>
      </summary>
      <div className="space-y-3 border-t border-[var(--qiandu-border)] p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] text-[var(--qiandu-muted)]">
            展示最近 20 条失败记录，已自动隐藏密钥与敏感凭证。
          </p>
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 text-[11px] text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            刷新
          </button>
        </div>
        {error && (
          <p
            role="alert"
            className="flex items-start gap-1.5 rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-3 py-2 text-[11px] text-[var(--qiandu-danger-text)]"
          >
            <AlertCircle
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{error}</span>
          </p>
        )}
        {loading && logs.length === 0 && !error && (
          <p className="text-[11px] text-[var(--qiandu-muted)]">
            正在加载最近失败调用…
          </p>
        )}
        {!loading && !error && logs.length === 0 && (
          <p className="rounded-lg border border-dashed border-[var(--qiandu-border)] px-3 py-4 text-center text-[11px] text-[var(--qiandu-muted)]">
            近期没有失败的模型调用记录。
          </p>
        )}
        {logs.length > 0 && (
          <ul className="divide-y divide-[var(--qiandu-border)] overflow-hidden rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]">
            {logs.map((log) => {
              const formatted = formatApiErrorMessage({
                code: log.errorCode,
                rawMessage: log.errorDetailRedacted,
                fallback: '调用失败，请稍后重试',
              });
              return (
                <li key={log.id} className="space-y-1.5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-md bg-[var(--qiandu-wash)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--qiandu-ink)]">
                        {formatTaskTypeLabel(log.taskType)}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--qiandu-ink)]">
                        {log.modelId}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--qiandu-muted)]">
                        {log.providerId}
                      </span>
                    </div>
                    <time
                      dateTime={log.createdAt}
                      className="font-mono text-[10px] text-[var(--qiandu-muted)]"
                    >
                      {formatUsageTimestamp(log.createdAt)}
                    </time>
                  </div>
                  <p className="text-[11px] text-[var(--qiandu-danger-text)]">
                    {formatted.userMessage}
                    {log.errorCode ? (
                      <span className="ml-1.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                        ({log.errorCode})
                      </span>
                    ) : null}
                  </p>
                  {log.errorDetailRedacted && (
                    <details className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5">
                      <summary className="cursor-pointer text-[10px] text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]">
                        查看脱敏错误详情
                      </summary>
                      <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[10px] break-all whitespace-pre-wrap text-[var(--qiandu-ink)]">
                        {log.errorDetailRedacted}
                      </pre>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </details>
  );
}

export function UsageRecentFailuresSection({
  reloadKey = 0,
}: {
  readonly reloadKey?: number;
}) {
  const state = useRecentUsageFailures(reloadKey);
  return <UsageRecentFailuresView {...state} />;
}
