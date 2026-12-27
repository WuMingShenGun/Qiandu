import { useEffect, useRef, useState } from 'react';
import {
  isTerminalJobStatus,
  type BookPrepResponse,
  type ParseJobSummary,
} from '@qiandu/shared';
import { prepClient } from '../../lib/prep-client.ts';

export function usePreparation(bookId: string) {
  const [trackedBookId, setTrackedBookId] = useState(bookId);
  const [prep, setPrep] = useState<BookPrepResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const previousJob = useRef<ParseJobSummary | null | undefined>(undefined);
  const mutation = useRef<AbortController | null>(null);
  const refresh = () => setRevision((previous) => previous + 1);
  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setPrep(null);
    setError(null);
    setPending(false);
  }
  useEffect(
    () => () => {
      mutation.current?.abort();
      mutation.current = null;
      previousJob.current = undefined;
    },
    [bookId],
  );
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    function observeJob(job: ParseJobSummary | null) {
      const previous = previousJob.current;
      previousJob.current = job;
      if (
        previous !== undefined &&
        job &&
        isTerminalJobStatus(job.status) &&
        (previous?.id !== job.id ||
          previous.attempt !== job.attempt ||
          !isTerminalJobStatus(previous.status))
      )
        setRefreshToken((token) => token + 1);
    }
    async function load(chaptersOnly = false) {
      const current = ++sequence;
      const snapshot = await prepClient.getBookPrep(bookId, signal);
      if (signal.aborted || current !== sequence || mutation.current) return;
      if (!chaptersOnly) observeJob(snapshot.latestPrepJob);
      setPrep((previous) =>
        chaptersOnly && previous
          ? { ...snapshot, latestPrepJob: previous.latestPrepJob }
          : snapshot,
      );
      return snapshot.latestPrepJob;
    }
    async function follow() {
      const active = await load();
      if (!active || isTerminalJobStatus(active.status)) return;
      let completed = active.processedPages;
      const last = await prepClient.streamJobEvents(active.id, {
        signal,
        onEvent: ({ job }) => {
          if (signal.aborted || mutation.current) return;
          observeJob(job);
          setPrep(
            (previous) => previous && { ...previous, latestPrepJob: job },
          );
          if (
            job.processedPages !== completed &&
            !isTerminalJobStatus(job.status)
          ) {
            completed = job.processedPages;
            void load(true).catch(() => undefined);
          }
        },
      });
      if (signal.aborted || mutation.current) return;
      await load();
      if (!last || !isTerminalJobStatus(last.status))
        throw new Error('进度连接已断开。');
    }
    void follow().catch((error) => {
      if (!signal.aborted && !mutation.current)
        setError(
          error instanceof Error ? error.message : '无法获取最新备课进度。',
        );
    });
    return () => controller.abort();
  }, [bookId, revision, pending]);

  async function submit(action: (signal: AbortSignal) => Promise<unknown>) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPending(true);
    setError(null);
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setPending(false);
        refresh();
      }
    }
  }
  return {
    prep,
    refreshToken,
    pending,
    error,
    submit,
    refresh: () => {
      setError(null);
      refresh();
    },
  };
}
