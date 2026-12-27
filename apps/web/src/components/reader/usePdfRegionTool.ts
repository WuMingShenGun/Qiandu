import { useState, useEffect, useMemo } from 'react';
import type { RegionAnchor } from '@qiandu/shared';
export interface RegionTool {
  page: number;
  start: (page: number) => void;
  exit: () => void;
  save: (
    anchor: RegionAnchor,
    body: string,
    clientRequestId: string,
  ) => Promise<void>;
}

export function usePdfRegionTool(enabled: boolean, save: RegionTool['save']) {
  const [regionPage, setRegionPage] = useState<number | null>(null);
  if (!enabled && regionPage !== null) setRegionPage(null);
  const selecting = regionPage !== null && enabled;
  useEffect(() => {
    if (!selecting) return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setRegionPage(null);
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [selecting]);
  const regionTool = useMemo(
    () =>
      selecting
        ? {
            page: regionPage,
            start: setRegionPage,
            exit: () => setRegionPage(null),
            save,
          }
        : undefined,
    [save, regionPage, selecting],
  );

  function toggleRegion() {
    window.getSelection()?.removeAllRanges();
    setRegionPage(selecting ? null : 0);
  }
  return { regionTool, toggleRegion: enabled ? toggleRegion : undefined };
}
