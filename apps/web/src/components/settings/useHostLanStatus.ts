import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostLanState } from '@qiandu/shared';
import { getHostLan, postHostLanAction } from '../../lib/host-lan-client.ts';

const RESTART_POLL_MS = 800;

export interface UseHostLanStatusResult {
  readonly state: HostLanState | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly enable: (password?: string) => Promise<boolean>;
  readonly disable: () => Promise<boolean>;
  readonly dismissError: () => Promise<void>;
  readonly refresh: () => Promise<void>;
}

export function useHostLanStatus(options?: {
  readonly enabled?: boolean;
  readonly onStateSettled?: (state: HostLanState) => void;
}): UseHostLanStatusResult {
  const activeFlag = options?.enabled ?? true;
  const onStateSettledRef = useRef(options?.onStateSettled);
  useEffect(() => {
    onStateSettledRef.current = options?.onStateSettled;
  }, [options?.onStateSettled]);

  const [state, setState] = useState<HostLanState | null>(null);
  const [busy, setBusy] = useState(false);
  const [awaitingRestart, setAwaitingRestart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const prevRestartingRef = useRef(false);
  const sawActualRestartingRef = useRef(false);
  const targetEnabledRef = useRef<boolean | null>(null);
  const refreshSeqRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAbortRef.current?.abort();
    };
  }, []);

  const applyState = useCallback((next: HostLanState) => {
    const wasRestarting = prevRestartingRef.current;
    if (next.restarting) {
      sawActualRestartingRef.current = true;
    }
    prevRestartingRef.current = next.restarting;
    setState(next);

    const targetEnabled = targetEnabledRef.current;
    const settledTarget =
      targetEnabled !== null && next.enabled === targetEnabled;
    const settledObservedRestart =
      sawActualRestartingRef.current && next.supported;
    const settledError = next.lastError !== null;

    if (
      !next.restarting &&
      (settledError || settledTarget || settledObservedRestart)
    ) {
      targetEnabledRef.current = null;
      sawActualRestartingRef.current = false;
      setAwaitingRestart(false);
      setBusy(false);
      if (wasRestarting || targetEnabled !== null || settledObservedRestart) {
        onStateSettledRef.current?.(next);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    const seq = ++refreshSeqRef.current;
    try {
      const res = await getHostLan(ctrl.signal);
      if (ctrl.signal.aborted || !mountedRef.current) return;
      if (seq !== refreshSeqRef.current) return;
      setError(null);
      applyState(res.state);
    } catch {
      // Keep polling quietly during hot restart transitions.
    }
  }, [applyState]);

  useEffect(() => {
    if (!activeFlag || typeof window === 'undefined') return;
    const ctrl = new AbortController();
    const seq = ++refreshSeqRef.current;
    void getHostLan(ctrl.signal)
      .then((res) => {
        if (
          !ctrl.signal.aborted &&
          mountedRef.current &&
          seq === refreshSeqRef.current
        ) {
          applyState(res.state);
        }
      })
      .catch(() => {
        // Standalone deployments or unauthenticated states degrade cleanly.
      });
    return () => ctrl.abort();
  }, [activeFlag, applyState]);

  useEffect(() => {
    if (!activeFlag || typeof window === 'undefined') return;
    if (!awaitingRestart && !state?.restarting) return;

    const timer = window.setInterval(() => {
      void refresh();
    }, RESTART_POLL_MS);
    return () => window.clearInterval(timer);
  }, [activeFlag, awaitingRestart, state?.restarting, refresh]);

  const sendAction = useCallback(
    async (
      action: 'enable' | 'disable' | 'dismiss_error',
      password?: string,
    ): Promise<boolean> => {
      setError(null);
      if (action === 'dismiss_error') {
        try {
          await postHostLanAction({ action });
          if (mountedRef.current) {
            setState((prev) => (prev ? { ...prev, lastError: null } : prev));
          }
          return true;
        } catch (err) {
          if (mountedRef.current) {
            setError(err instanceof Error ? err.message : '清除错误提示失败。');
          }
          return false;
        }
      }

      setBusy(true);
      const nextEnabled = action === 'enable';
      try {
        const res = await postHostLanAction({
          action,
          ...(password !== undefined ? { password } : {}),
        });
        if (!mountedRef.current) return res.accepted;
        if (!res.accepted) {
          setBusy(false);
          setError('当前运行环境不支持桌面端原位切换局域网监听。');
          return false;
        }
        targetEnabledRef.current = nextEnabled;
        sawActualRestartingRef.current = false;
        prevRestartingRef.current = true;
        refreshSeqRef.current += 1;
        refreshAbortRef.current?.abort();
        setAwaitingRestart(true);
        setState((prev) =>
          prev ? { ...prev, restarting: true, lastError: null } : prev,
        );
        return true;
      } catch (err) {
        if (mountedRef.current) {
          setBusy(false);
          setAwaitingRestart(false);
          targetEnabledRef.current = null;
          setError(err instanceof Error ? err.message : '切换局域网访问失败。');
        }
        return false;
      }
    },
    [],
  );

  const effectiveState =
    state && awaitingRestart && !state.restarting
      ? { ...state, restarting: true }
      : state;

  return {
    state: effectiveState,
    busy: busy || awaitingRestart || state?.restarting === true,
    error,
    enable: (password?: string) => sendAction('enable', password),
    disable: () => sendAction('disable'),
    dismissError: async () => {
      await sendAction('dismiss_error');
    },
    refresh,
  };
}
