import { useCallback, useEffect, useRef, useState } from 'react';
import { createLatestServiceRequest } from '../../lib/service-request.ts';

export function useServiceRequest() {
  const [requests] = useState(createLatestServiceRequest);
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const activeWrite = useRef(false);
  const mounted = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const cancel = useCallback(() => {
    requests.cancel();
    setBusy(false);
    setMessage('');
    setError('');
  }, [requests]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requests.cancel();
    };
  }, [requests]);
  const run = useCallback(
    async <Result>(
      action: (signal: AbortSignal) => Promise<Result>,
      success: (result: Result) => void,
      refresh = false,
    ) => {
      const request = requests.start();
      setBusy(true);
      setError('');
      if (!refresh) setMessage('');
      try {
        const result = await action(request.signal);
        if (request.isCurrent()) success(result);
      } catch (error) {
        if (request.isCurrent())
          setError(
            refresh
              ? '列表刷新失败，已保留提交结果。'
              : error instanceof Error
                ? error.message
                : '服务请求失败。',
          );
      } finally {
        if (request.isCurrent()) setBusy(false);
      }
    },
    [requests],
  );
  const write = useCallback(
    async <Result>(
      action: () => Promise<Result>,
      success: (result: Result) => void,
    ) => {
      if (activeWrite.current || !mounted.current) return;
      activeWrite.current = true;
      cancel();
      setWriting(true);
      try {
        const result = await action();
        if (mounted.current) success(result);
      } catch (error) {
        if (mounted.current)
          setError(error instanceof Error ? error.message : '服务请求失败。');
      } finally {
        activeWrite.current = false;
        if (mounted.current) setWriting(false);
      }
    },
    [cancel],
  );
  return {
    run,
    write,
    cancel,
    busy: busy || writing,
    writing,
    message,
    error,
    setMessage,
  };
}
