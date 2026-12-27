import { useEffect, useLayoutEffect, useState } from 'react';
import { readCompanionFocus } from './reader-sidebar-storage.ts';

interface Startup {
  readonly local: { chapterId: string; updatedAtMs: number } | null;
  readonly serverChapterId: string | null;
  readonly serverUpdatedAt: string | null;
  readonly viewportChapterId: string | null;
  readonly hasUnsentDraft: boolean;
}

function serverTime(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return NaN;
  return Date.parse(value);
}

export function resolveStartupCompanionChapter({
  local,
  serverChapterId,
  serverUpdatedAt,
  viewportChapterId,
  hasUnsentDraft,
}: Startup) {
  if (!local) return serverChapterId ?? viewportChapterId;
  if (
    serverChapterId &&
    serverChapterId !== local.chapterId &&
    !hasUnsentDraft &&
    serverTime(serverUpdatedAt) > local.updatedAtMs
  )
    return serverChapterId;
  return local.chapterId;
}

const debounceMs = 500;
export function resolveCompanionSync(input: {
  viewportChapterId: string | null;
  companionChapterId: string | null;
  locked: boolean;
  requiresAcceptance?: boolean;
  now: number;
  pendingSince: number;
}) {
  if (
    !input.viewportChapterId ||
    input.viewportChapterId === input.companionChapterId
  )
    return 'idle';
  if (!input.companionChapterId) return 'switch';
  if (
    input.locked ||
    input.requiresAcceptance ||
    input.now - input.pendingSince < debounceMs
  )
    return 'pending';
  return 'switch';
}

export function useCompanionViewportSync(
  input: Omit<Startup, 'local'> & {
    readonly bookId: string;
    readonly locked: boolean;
  },
) {
  const { bookId, viewportChapterId, locked, serverUpdatedAt } = input;
  const [local] = useState(() => readCompanionFocus(bookId));
  const [companionChapterId, setChapter] = useState(() =>
    resolveStartupCompanionChapter({ ...input, local }),
  );
  const [seenViewport, setSeenViewport] = useState<string | null>(null);
  const [requiresAcceptance, setRequiresAcceptance] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [started, setStarted] = useState(false);
  const differs =
    viewportChapterId !== null && viewportChapterId !== companionChapterId;

  // Keep the first resolved focus until the reader actually crosses a boundary.
  if (seenViewport !== viewportChapterId) {
    setSeenViewport(viewportChapterId);
    if (viewportChapterId) setStarted(true);
    if (!companionChapterId) setChapter(viewportChapterId);
    setRequiresAcceptance(differs && (locked || !started));
    setDismissed(false);
  } else if (differs && locked && !requiresAcceptance) {
    setRequiresAcceptance(true);
  }
  useEffect(() => {
    if (local && !Number.isFinite(serverTime(serverUpdatedAt))) {
      console.debug('阅读进度时间无效，沿用本地伴读章节');
    }
  }, [local, serverUpdatedAt]);

  const pendingChapterId = differs && !dismissed ? viewportChapterId : null;
  useLayoutEffect(() => {
    if (!pendingChapterId || locked || requiresAcceptance) return;
    const pendingSince = performance.now();
    let timer: number;
    function check() {
      const now = performance.now();
      const action = resolveCompanionSync({
        viewportChapterId,
        companionChapterId,
        locked,
        requiresAcceptance,
        now,
        pendingSince,
      });
      if (action === 'switch') setChapter(viewportChapterId);
      if (action === 'pending')
        timer = window.setTimeout(check, debounceMs - (now - pendingSince));
    }
    timer = window.setTimeout(check, debounceMs);
    return () => window.clearTimeout(timer);
  }, [
    pendingChapterId,
    viewportChapterId,
    companionChapterId,
    locked,
    requiresAcceptance,
  ]);
  return {
    companionChapterId,
    pendingChapterId,
    acceptPending() {
      if (pendingChapterId) setChapter(pendingChapterId);
    },
    dismissPending() {
      setDismissed(true);
    },
  };
}
