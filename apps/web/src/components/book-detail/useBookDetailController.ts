import { useEffect, useRef, useState } from 'react';
import type {
  BookChapterSummary,
  BookImportStatus,
  BookSummary,
  CapabilitiesResponse,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { libraryClient } from '../../lib/library-client.ts';
import { isGenuineNetworkError } from '../../lib/network-error.ts';
import {
  offlineCache,
  type CachedBookMetadata,
} from '../../lib/offline-cache.ts';
import { readingPositionStore } from '../../lib/reading-position.ts';
import { useRedetectChapters } from './RedetectChaptersDialog.tsx';

export const IMPORT_STATUS_LABELS: Readonly<Record<BookImportStatus, string>> =
  {
    uploading: '上传建档中',
    parsing: '后台解析中',
    parse_failed: '解析失败（可断点重试）',
    parse_canceled: '已取消解析（可继续）',
    readable: '已就绪可读',
  };

export type BookDetailState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly book: BookSummary;
      readonly chapters: readonly BookChapterSummary[];
      readonly chapterMaintenance: import('@qiandu/shared').BookDetailResponse['chapterMaintenance'];
      readonly capabilities: CapabilitiesResponse | null;
      readonly offline: false;
    }
  | {
      readonly status: 'offline';
      readonly book: CachedBookMetadata;
      readonly offline: true;
    }
  | { readonly status: 'error'; readonly message: string };

export function resolveBookDetailState(
  state: BookDetailState,
  bookId: string,
): BookDetailState {
  if (
    state.status === 'loading' ||
    (state.status !== 'error' && state.book.id !== bookId)
  ) {
    return { status: 'loading' };
  }
  return state;
}

export function isCurrentChapterRefresh(options: {
  readonly bookId: string;
  readonly activeBookId: string;
  readonly requestSequence: number;
  readonly activeSequence: number;
  readonly signal: AbortSignal;
}): boolean {
  return (
    !options.signal.aborted &&
    options.bookId === options.activeBookId &&
    options.requestSequence === options.activeSequence
  );
}

export function resolveQuietReadingNote(
  aiOff: boolean,
  outboundDisabled: boolean,
): string | null {
  let quietReadingNote: string | null = null;
  if (aiOff && outboundDisabled) {
    quietReadingNote =
      '全局 AI 总开关与本书原文外发授权均已关闭，当前保持安静本地阅读模式，阅读、缩放、目录与离线缓存正常可用。';
  } else if (aiOff) {
    quietReadingNote =
      '全局 AI 总开关已关闭，当前为安静阅读模式，阅读工作台、缩放、目录与本地离线缓存不受影响。';
  } else if (outboundDisabled) {
    quietReadingNote =
      '本书已禁止原文外发，保持纯本地安静阅读，所有阅读工作台与离线只读缓存功能完整可用。';
  }
  return quietReadingNote;
}

export function useBookDetailController(bookId: string, isOffline: boolean) {
  const [loadedState, setState] = useState<BookDetailState>({
    status: 'loading',
  });
  const [revision, setRevision] = useState(0);
  const chapterRefreshController = useRef<AbortController | null>(null);
  const chapterRefreshSequence = useRef(0);
  useEffect(
    () => () => {
      chapterRefreshSequence.current += 1;
      chapterRefreshController.current?.abort();
      chapterRefreshController.current = null;
    },
    [bookId],
  );
  const redetect = useRedetectChapters(
    bookId,
    (result) => {
      setState((previous) =>
        previous.status === 'ready' && previous.book.id === bookId
          ? { ...previous, chapters: result.chapters }
          : previous,
      );
      setRevision((previous) => previous + 1);
    },
    () => setRevision((previous) => previous + 1),
  );

  useEffect(() => {
    chapterRefreshController.current?.abort();
    chapterRefreshController.current = null;
    chapterRefreshSequence.current += 1;
    const controller = new AbortController();

    async function loadOffline() {
      const cached = await offlineCache.getBook(bookId);
      if (controller.signal.aborted) return;
      if (cached) setState({ status: 'offline', book: cached, offline: true });
      else
        setState({
          status: 'error',
          message: '离线状态下未找到本书缓存，请恢复联网后查看详情。',
        });
    }

    async function load() {
      if (
        isOffline ||
        (typeof navigator !== 'undefined' && !navigator.onLine)
      ) {
        await loadOffline();
        return;
      }
      try {
        const [detail, caps] = await Promise.all([
          libraryClient.getBookDetail(bookId, controller.signal),
          capabilitiesClient
            .getCapabilities({ bookId, signal: controller.signal })
            .catch(() => null),
        ]);
        if (controller.signal.aborted) return;
        setState({
          status: 'ready',
          book: detail.book,
          chapters: detail.chapters,
          chapterMaintenance: detail.chapterMaintenance,
          capabilities: caps,
          offline: false,
        });
        void cacheBook(detail.book).catch(() => undefined);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isGenuineNetworkError(error)) return void loadOffline();
        setState({
          status: 'error',
          message:
            error instanceof Error ? error.message : '无法加载书籍详情。',
        });
      }
    }

    void load();
    return () => controller.abort();
  }, [bookId, isOffline, revision]);

  const state = resolveBookDetailState(loadedState, bookId);
  if (state.status === 'loading' || state.status === 'error') {
    return state;
  }

  const book = state.book;
  const handlePrepareChapter = (physicalPage: number) => {
    const existing = readingPositionStore.get(book.id);
    readingPositionStore.save(book.id, {
      physicalPage,
      scrollRatio: 0,
      zoom: existing?.zoom,
    });
  };

  const onReadingSettingsChanged = (updated: BookSummary) => {
    if (state.status !== 'ready') return;
    setState((prev) =>
      prev.status === 'ready' && prev.book.id === bookId
        ? { ...prev, book: updated, capabilities: null }
        : prev,
    );
    setRevision((previous) => previous + 1);
    void cacheBook(updated).catch(() => undefined);
  };

  const onChaptersUpdated = (
    chapters: readonly BookChapterSummary[],
    refresh = true,
  ) => {
    chapterRefreshController.current?.abort();
    chapterRefreshController.current = null;
    const sequence = ++chapterRefreshSequence.current;
    setState((previous) =>
      previous.status === 'ready' && previous.book.id === bookId
        ? { ...previous, chapters }
        : previous,
    );
    if (refresh) {
      setRevision((previous) => previous + 1);
      return;
    }
    const controller = new AbortController();
    chapterRefreshController.current = controller;
    void libraryClient
      .getBookDetail(bookId, controller.signal)
      .then((detail) => {
        setState((previous) =>
          previous.status === 'ready' &&
          isCurrentChapterRefresh({
            bookId,
            activeBookId: previous.book.id,
            requestSequence: sequence,
            activeSequence: chapterRefreshSequence.current,
            signal: controller.signal,
          })
            ? {
                ...previous,
                book: detail.book,
                chapters: detail.chapters,
                chapterMaintenance: detail.chapterMaintenance,
              }
            : previous,
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (chapterRefreshController.current === controller) {
          chapterRefreshController.current = null;
        }
      });
  };

  return {
    status: 'loaded',
    state,
    revision,
    redetect,
    handlePrepareChapter,
    onReadingSettingsChanged,
    onChaptersUpdated,
  } as const;
}

function cacheBook(book: BookSummary) {
  return offlineCache.cacheBook({
    id: book.id,
    title: book.title,
    readingMode: book.readingMode,
    cognitiveArchetype: book.cognitiveArchetype,
    archetypeConfirmed: book.archetypeConfirmed,
    readingGoal: book.readingGoal,
    pageCount: book.pageCount,
    allowOutboundContent: book.allowOutboundContent,
    updatedAt: book.updatedAt,
  });
}
