import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ModelUsageLogEntry,
  UsageAnalyticsDimension,
  UsageAnalyticsResponse,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { modelsClient } from '../../lib/models-client.ts';
import { isGenuineNetworkError } from '../../lib/network-error.ts';
import {
  computeQuickDateRange,
  triggerCsvFileDownload,
  type QuickDateRangePreset,
} from './usage-analytics-format.ts';

function formatAnalyticsError(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    return formatApiErrorMessage({
      code: err.code,
      status: err.status,
      rawMessage: err.message,
      fallback,
    }).userMessage;
  }
  if (isGenuineNetworkError(err)) {
    return '网络连接异常，无法连接服务端，请检查网络后重试。';
  }
  return err instanceof Error ? err.message : fallback;
}

export function useUsageAnalytics() {
  const [dimension, setDimension] = useState<UsageAnalyticsDimension>('day');
  const [activePreset, setActivePreset] = useState<QuickDateRangePreset | null>(
    '30d',
  );
  const [range, setRange] = useState(() => computeQuickDateRange('30d'));
  const [analytics, setAnalytics] = useState<UsageAnalyticsResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const guardRef = useRef<{ seq: number; ctrl: AbortController | null }>({
    seq: 0,
    ctrl: null,
  });
  const exportCtrlRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const guard = guardRef.current;
    guard.ctrl?.abort();
    const ctrl = new AbortController();
    guard.ctrl = ctrl;
    guard.seq += 1;
    const seq = guard.seq;
    void modelsClient
      .getUsageAnalytics(
        {
          dimension,
          from: range.from || undefined,
          to: range.to || undefined,
        },
        ctrl.signal,
      )
      .then(
        (res) => {
          if (ctrl.signal.aborted || guard.seq !== seq) return;
          guard.ctrl = null;
          setAnalytics(res);
          setError(null);
          setLoading(false);
        },
        (err: unknown) => {
          if (ctrl.signal.aborted || guard.seq !== seq) return;
          guard.ctrl = null;
          setLoading(false);
          setError(formatAnalyticsError(err, '加载用量统计失败，请稍后重试。'));
        },
      );
    return () => {
      guard.seq += 1;
      ctrl.abort();
      if (guard.ctrl === ctrl) guard.ctrl = null;
    };
  }, [dimension, range.from, range.to, reloadKey]);

  useEffect(() => () => exportCtrlRef.current?.abort(), []);

  const markLoading = () => {
    setLoading(true);
    setError(null);
  };

  const handleExportCsv = useCallback(() => {
    exportCtrlRef.current?.abort();
    const ctrl = new AbortController();
    exportCtrlRef.current = ctrl;
    setExporting(true);
    setExportError(null);
    void modelsClient
      .downloadUsageExportCsv(
        { from: range.from || undefined, to: range.to || undefined },
        ctrl.signal,
      )
      .then(
        ({ filename, bytes }) => {
          if (ctrl.signal.aborted) return;
          triggerCsvFileDownload(filename, bytes);
          setExporting(false);
        },
        (err: unknown) => {
          if (ctrl.signal.aborted) return;
          setExporting(false);
          setExportError(
            formatAnalyticsError(err, '导出 CSV 失败，请稍后重试。'),
          );
        },
      );
  }, [range.from, range.to]);

  return {
    dimension,
    activePreset,
    from: range.from,
    to: range.to,
    analytics,
    loading,
    error,
    exporting,
    exportError,
    reloadKey,
    onSelectDimension: (next: UsageAnalyticsDimension) => {
      markLoading();
      setDimension(next);
    },
    onSelectPreset: (preset: QuickDateRangePreset) => {
      markLoading();
      setActivePreset(preset);
      setRange(computeQuickDateRange(preset));
    },
    onFromChange: (from: string) => {
      markLoading();
      setActivePreset(null);
      setRange((prev) => ({ ...prev, from }));
    },
    onToChange: (to: string) => {
      markLoading();
      setActivePreset(null);
      setRange((prev) => ({ ...prev, to }));
    },
    onRetry: () => {
      markLoading();
      setReloadKey((k) => k + 1);
    },
    onExportCsv: handleExportCsv,
  };
}

export function useRecentUsageFailures(reloadKey = 0) {
  const [logs, setLogs] = useState<readonly ModelUsageLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const guardRef = useRef<{ seq: number; ctrl: AbortController | null }>({
    seq: 0,
    ctrl: null,
  });

  const fetchFailures = useCallback(() => {
    const guard = guardRef.current;
    guard.ctrl?.abort();
    const ctrl = new AbortController();
    guard.ctrl = ctrl;
    guard.seq += 1;
    const seq = guard.seq;
    void modelsClient
      .listUsageLogs({ status: 'failed', limit: 20 }, ctrl.signal)
      .then(
        (res) => {
          if (ctrl.signal.aborted || guard.seq !== seq) return;
          guard.ctrl = null;
          setLogs(res.logs);
          setError(null);
          setLoading(false);
        },
        (err: unknown) => {
          if (ctrl.signal.aborted || guard.seq !== seq) return;
          guard.ctrl = null;
          setLoading(false);
          setError(
            formatAnalyticsError(
              err,
              '无法加载失败调用记录，请检查网络连接后重试。',
            ),
          );
        },
      );
  }, []);

  useEffect(() => {
    fetchFailures();
    const guard = guardRef.current;
    return () => {
      guard.seq += 1;
      guard.ctrl?.abort();
      guard.ctrl = null;
    };
  }, [fetchFailures, reloadKey]);

  const onRefresh = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchFailures();
  }, [fetchFailures]);

  return { logs, loading, error, onRefresh };
}
