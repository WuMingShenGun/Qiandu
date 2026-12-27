import { useEffect, useState } from 'react';
import {
  buildBookReadHashUrl,
  type BookTakeawaysResponse,
  type TakeawayKind,
  type TakeawayPayload,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { cognitiveSessionClient } from '../../lib/cognitive-session-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { isGenuineNetworkError } from '../../lib/network-error.ts';

export type TakeawayLoadStatus = 'loading' | 'ready' | 'offline' | 'error';

type FetchState = {
  readonly bookId: string;
  readonly status: Exclude<TakeawayLoadStatus, 'loading'>;
  readonly data: BookTakeawaysResponse | null;
  readonly error: string | null;
};

export const TAKEAWAY_KIND_LABELS: Readonly<Record<TakeawayKind, string>> = {
  if_then: '行动意图（if-then）',
  belief_reversal: '认知反转',
  synthesis: '收官统合',
  insight: '体悟卡片',
};

export const TAKEAWAY_BADGE_CLASSES: Readonly<Record<TakeawayKind, string>> = {
  if_then: 'bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]',
  belief_reversal: 'bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]',
  synthesis: 'bg-[var(--qiandu-tint)] text-[var(--qiandu-ink)]',
  insight:
    'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-sage)]',
};

export function formatTakeawayDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function resolveTakeawayJumpUrl(
  bookId: string,
  source: TakeawayPayload['source'],
  chapterStartPageById: ReadonlyMap<string, number>,
): string | null {
  if (source.anchorPage !== null && source.anchorPage > 0) {
    return buildBookReadHashUrl(
      bookId,
      source.anchorPage,
      source.noteId ?? undefined,
    );
  }
  const page = source.chapterId
    ? chapterStartPageById.get(source.chapterId)
    : undefined;
  return page !== undefined && page > 0
    ? buildBookReadHashUrl(bookId, page)
    : null;
}

export function useBookTakeaways(bookId: string, isOffline: boolean) {
  const [fetched, setFetched] = useState<FetchState | null>(null);
  const offlineNow =
    isOffline || (typeof navigator !== 'undefined' && !navigator.onLine);

  useEffect(() => {
    if (offlineNow) return;
    const controller = new AbortController();
    void cognitiveSessionClient
      .getBookTakeaways(bookId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setFetched({ bookId, status: 'ready', data, error: null });
        }
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (isGenuineNetworkError(failure)) {
          setFetched({ bookId, status: 'offline', data: null, error: null });
          return;
        }
        const { userMessage } = formatApiErrorMessage(
          failure instanceof ApiClientError
            ? {
                code: failure.code,
                reason: failure.reason,
                status: failure.status,
                rawMessage: failure.message,
              }
            : {
                rawMessage: failure instanceof Error ? failure.message : null,
                fallback: '无法加载收获清单，请稍后重试。',
              },
        );
        setFetched({ bookId, status: 'error', data: null, error: userMessage });
      });
    return () => controller.abort();
  }, [bookId, offlineNow]);

  const current = fetched?.bookId === bookId ? fetched : null;
  const status: TakeawayLoadStatus = offlineNow
    ? 'offline'
    : (current?.status ?? 'loading');
  return {
    offlineNow,
    status,
    data: current?.data ?? null,
    error: current?.error ?? null,
  };
}
