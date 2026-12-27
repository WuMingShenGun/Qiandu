import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookCropMargins } from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';
import { libraryClient } from '../../lib/library-client.ts';
import {
  readBookCropEnabled,
  writeBookCropEnabled,
} from './crop-preference.ts';

interface UseReaderCropAndOffsetOptions {
  readonly bookId: string;
  readonly offlineMode: boolean;
  readonly cropMargins: BookCropMargins | null | undefined;
  readonly patchBookMeta: (patch: {
    readonly pageOffset?: number | null;
    readonly cropMargins?: BookCropMargins | null;
  }) => void;
}

function formatError(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    return formatApiErrorMessage({
      status: err.status,
      code: err.code,
      reason: err.reason,
      rawMessage: err.message,
      fallback,
    }).userMessage;
  }
  return formatApiErrorMessage({
    rawMessage: err instanceof Error ? err.message : null,
    fallback,
  }).userMessage;
}

export function useReaderCropAndOffset({
  bookId,
  offlineMode,
  cropMargins,
  patchBookMeta,
}: UseReaderCropAndOffsetOptions) {
  const [trackedBookId, setTrackedBookId] = useState(bookId);
  const [cropEnabled, setCropEnabled] = useState(() =>
    readBookCropEnabled(bookId),
  );
  const [cropBusy, setCropBusy] = useState(false);
  const [cropError, setCropError] = useState<string | null>(null);
  const [offsetError, setOffsetError] = useState<string | null>(null);
  const requestedRecomputeBookRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const bookIdRef = useRef(bookId);
  const activeAbortRef = useRef<AbortController | null>(null);

  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setCropEnabled(readBookCropEnabled(bookId));
    setCropError(null);
    setOffsetError(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    bookIdRef.current = bookId;
    requestedRecomputeBookRef.current = null;
    return () => {
      mountedRef.current = false;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [bookId]);

  const recomputeCrop = useCallback(async () => {
    if (offlineMode) {
      return;
    }
    const requestedBookId = bookId;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setCropBusy(true);
    setCropError(null);
    try {
      const res = await libraryClient.recomputeBookCropMargins(
        requestedBookId,
        controller.signal,
      );
      if (
        !mountedRef.current ||
        bookIdRef.current !== requestedBookId ||
        controller.signal.aborted
      ) {
        return;
      }
      patchBookMeta({ cropMargins: res.cropMargins });
    } catch (err) {
      if (
        !mountedRef.current ||
        bookIdRef.current !== requestedBookId ||
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      setCropError(formatError(err, '自动裁边分析失败，已保持原页显示。'));
    } finally {
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
      if (mountedRef.current && bookIdRef.current === requestedBookId) {
        setCropBusy(false);
      }
    }
  }, [bookId, offlineMode, patchBookMeta]);

  const toggleCrop = useCallback(() => {
    const next = !cropEnabled;
    writeBookCropEnabled(bookId, next);
    setCropEnabled(next);
    setCropError(null);
    if (next && cropMargins === null && !offlineMode) {
      requestedRecomputeBookRef.current = bookId;
      void recomputeCrop();
    }
  }, [bookId, cropEnabled, cropMargins, offlineMode, recomputeCrop]);

  // Auto-trigger recompute once if user already had auto-crop enabled on a legacy book
  useEffect(() => {
    if (
      cropEnabled &&
      cropMargins === null &&
      !offlineMode &&
      requestedRecomputeBookRef.current !== bookId
    ) {
      requestedRecomputeBookRef.current = bookId;
      void recomputeCrop();
    }
  }, [bookId, cropEnabled, cropMargins, offlineMode, recomputeCrop]);

  const savePageOffset = useCallback(
    async (nextOffset: number | null): Promise<boolean> => {
      if (offlineMode) {
        return false;
      }
      const requestedBookId = bookId;
      setOffsetError(null);
      try {
        const updated = await libraryClient.updateBookMetadata(
          requestedBookId,
          { pageOffset: nextOffset },
        );
        if (!mountedRef.current || bookIdRef.current !== requestedBookId) {
          return false;
        }
        patchBookMeta({ pageOffset: updated.pageOffset });
        return true;
      } catch (err) {
        if (!mountedRef.current || bookIdRef.current !== requestedBookId) {
          return false;
        }
        setOffsetError(formatError(err, '保存页码偏移失败，请稍后重试。'));
        return false;
      }
    },
    [bookId, offlineMode, patchBookMeta],
  );

  return {
    cropEnabled,
    cropBusy,
    cropError,
    offsetError,
    toggleCrop,
    savePageOffset,
  };
}
