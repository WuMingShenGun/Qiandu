import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookCropMargins } from '@qiandu/shared';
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
  const requestedRecomputeBookRef = useRef<string | null>(null);

  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setCropEnabled(readBookCropEnabled(bookId));
  }

  useEffect(() => {
    requestedRecomputeBookRef.current = null;
  }, [bookId]);

  const recomputeCrop = useCallback(async () => {
    if (offlineMode) {
      return;
    }
    setCropBusy(true);
    try {
      const res = await libraryClient.recomputeBookCropMargins(bookId);
      patchBookMeta({ cropMargins: res.cropMargins });
    } catch {
      // Keep reading uncropped silently if recompute fails
    } finally {
      setCropBusy(false);
    }
  }, [bookId, offlineMode, patchBookMeta]);

  const toggleCrop = useCallback(() => {
    const next = !cropEnabled;
    writeBookCropEnabled(bookId, next);
    setCropEnabled(next);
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
      try {
        const updated = await libraryClient.updateBookMetadata(bookId, {
          pageOffset: nextOffset,
        });
        patchBookMeta({ pageOffset: updated.pageOffset });
        return true;
      } catch {
        return false;
      }
    },
    [bookId, offlineMode, patchBookMeta],
  );

  return {
    cropEnabled,
    cropBusy,
    toggleCrop,
    savePageOffset,
  };
}
