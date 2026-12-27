import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostUpdateAction, HostUpdateState } from '@qiandu/shared';
import {
  getHostUpdate,
  postHostUpdateAction,
} from '../../lib/host-update-client.ts';

const ACTIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 10_000;

export function formatUpdatePercent(percent: number | null): string | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  return `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
}

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDownloadingText(state: HostUpdateState): string {
  const version = state.version
    ? `v${state.version.replace(/^v/i, '')}`
    : '新版本';
  const progress =
    formatUpdatePercent(state.percent) ??
    formatUpdateBytes(state.downloadedBytes);
  return `正在下载 ${version} · ${progress}`;
}

export function isSafeReleaseUrl(url: string | null): url is string {
  if (!url) return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function useHostUpdateStatus(isOffline: boolean) {
  const [state, setState] = useState<HostUpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const phaseRef = useRef<HostUpdateState['phase']>('idle');
  const mountedRef = useRef(true);
  const actionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionAbortRef.current?.abort();
      actionAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    phaseRef.current = state?.phase ?? 'idle';
  }, [state]);

  useEffect(() => {
    if (isOffline) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inflight: AbortController | null = null;

    const stopTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      stopTimer();
      if (!active || document.visibilityState !== 'visible') return;
      timer = setTimeout(
        () => void poll(),
        phaseRef.current === 'idle' ? IDLE_POLL_MS : ACTIVE_POLL_MS,
      );
    };
    const poll = async () => {
      if (!active || document.visibilityState !== 'visible') return;
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      try {
        const res = await getHostUpdate(ctrl.signal);
        if (!active || ctrl.signal.aborted) return;
        phaseRef.current = res.state.phase;
        setState(res.state);
      } catch {
        // Ignore transient polling failures so the bookshelf stays uninterrupted.
      } finally {
        if (inflight === ctrl) inflight = null;
        schedule();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void poll();
      } else {
        stopTimer();
        inflight?.abort();
      }
    };

    void poll();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      stopTimer();
      inflight?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isOffline]);

  const sendAction = useCallback((action: HostUpdateAction) => {
    actionAbortRef.current?.abort();
    const ctrl = new AbortController();
    actionAbortRef.current = ctrl;
    setBusy(true);
    void postHostUpdateAction(action, ctrl.signal)
      .then((res) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        if (
          res.accepted &&
          (action === 'dismiss_error' || action === 'cancel')
        ) {
          setState((prev) => (prev ? { ...prev, phase: 'idle' } : prev));
        }
      })
      .catch(async (error) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        console.warn('[desktop-update] action failed:', action, error);
        try {
          const refreshed = await getHostUpdate(ctrl.signal);
          if (!mountedRef.current || ctrl.signal.aborted) return;
          phaseRef.current = refreshed.state.phase;
          setState(refreshed.state);
        } catch {
          // Keep current view if status refresh also fails.
        }
      })
      .finally(() => {
        if (actionAbortRef.current === ctrl) actionAbortRef.current = null;
        if (mountedRef.current && !ctrl.signal.aborted) setBusy(false);
      });
  }, []);

  return { state, busy, sendAction };
}
