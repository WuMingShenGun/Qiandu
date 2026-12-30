import { useEffect, useRef, useState } from 'react';
import type { CompanionThreadDetail } from '@qiandu/shared';
import { capabilitiesClient } from '../../../lib/capabilities-client.ts';
import { prepClient } from '../../../lib/prep-client.ts';
import { describeError } from './useCompanionThread.ts';

export function useCompanionLessonUpgrade({
  bookId,
  chapterId,
  needsLessonUpgrade,
  refreshThreadDetail,
}: {
  readonly bookId: string;
  readonly chapterId: string | null | undefined;
  readonly needsLessonUpgrade: boolean;
  readonly refreshThreadDetail: () => Promise<CompanionThreadDetail | null>;
}) {
  const [prepAvailable, setPrepAvailable] = useState(false);
  const [lessonUpgrading, setLessonUpgrading] = useState(false);
  const [lessonUpgradeErrorState, setLessonUpgradeErrorState] = useState<{
    readonly key: string;
    readonly message: string;
  }>({ key: '', message: '' });
  const [dismissedLessonKey, setDismissedLessonKey] = useState<string | null>(
    null,
  );
  const upgradeInFlightRef = useRef(false);
  const upgradeAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const lessonKey = `${bookId}:${chapterId ?? ''}`;
  const lessonUpgradeError =
    lessonUpgradeErrorState.key === lessonKey
      ? lessonUpgradeErrorState.message
      : '';
  const setLessonUpgradeError = (message: string) =>
    setLessonUpgradeErrorState({ key: lessonKey, message });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      upgradeAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void capabilitiesClient
      .getCapabilities({ bookId, signal: controller.signal })
      .then((capabilities) => {
        if (active) setPrepAvailable(capabilities.features.prep.available);
      })
      .catch(() => {
        if (active) setPrepAvailable(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId]);

  async function refreshLessonTruth(): Promise<CompanionThreadDetail | null> {
    try {
      return await refreshThreadDetail();
    } catch {
      return null;
    }
  }

  async function reconcileUpgradeFailure(
    fallbackMessage: string,
    controller: AbortController,
  ) {
    const refreshed = await refreshLessonTruth();
    if (!mountedRef.current || controller.signal.aborted) return;
    if (refreshed && !refreshed.needsLessonUpgrade) {
      setLessonUpgradeError('');
      return;
    }
    setLessonUpgradeError(fallbackMessage);
  }

  async function upgradeLesson() {
    if (!chapterId || upgradeInFlightRef.current) return;
    upgradeInFlightRef.current = true;
    const controller = new AbortController();
    upgradeAbortRef.current = controller;
    setLessonUpgrading(true);
    setLessonUpgradeError('');
    let rerunTriggered = false;
    try {
      const triggered = await prepClient.rerunChapterPrep(
        bookId,
        chapterId,
        'questions_only',
        controller.signal,
      );
      rerunTriggered = true;
      const finished = await prepClient.streamJobEvents(triggered.job.id, {
        onEvent: () => undefined,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!finished || finished.status !== 'succeeded') {
        await reconcileUpgradeFailure(
          finished?.status === 'canceled'
            ? '升级已取消，请重试。'
            : '升级备课未能完成，请重试。',
          controller,
        );
        return;
      }
      const refreshed = await refreshLessonTruth();
      if (!mountedRef.current || controller.signal.aborted) return;
      if (refreshed && !refreshed.needsLessonUpgrade) {
        setLessonUpgradeError('');
        return;
      }
      setLessonUpgradeError('升级备课未能生成可用的伴读教案，请重试。');
    } catch (failure) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!rerunTriggered) {
        setLessonUpgradeError(describeError(failure));
        return;
      }
      await reconcileUpgradeFailure(describeError(failure), controller);
    } finally {
      if (upgradeAbortRef.current === controller)
        upgradeAbortRef.current = null;
      upgradeInFlightRef.current = false;
      if (mountedRef.current) setLessonUpgrading(false);
    }
  }

  return {
    needsLessonUpgrade: needsLessonUpgrade && dismissedLessonKey !== lessonKey,
    prepAvailable,
    lessonUpgrading,
    lessonUpgradeError,
    onUpgradeLesson: () => void upgradeLesson(),
    onDismissLessonUpgrade: () => setDismissedLessonKey(lessonKey),
  };
}
