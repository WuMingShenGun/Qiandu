import { useCallback, useEffect, useRef, useState } from 'react';
import { parseBookReadPage } from '../../lib/hash-route.ts';

interface Origin {
  readonly physicalPage: number;
  readonly scrollRatio: number;
  readonly chapterId: string | null;
  readonly atMs: number;
}
const lifetime = 30 * 60 * 1000;

export function useBackJumpOrigin(bookId: string, totalPages: number) {
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [hidden, setHidden] = useState(false);
  const lastPosition = useRef<Omit<Origin, 'atMs'> | null>(null);
  const remember = useCallback(
    (physicalPage: number, scrollRatio: number, chapterId: string | null) => {
      lastPosition.current = { physicalPage, scrollRatio, chapterId };
    },
    [],
  );
  const begin = useCallback(() => {
    if (!lastPosition.current) return;
    const point = { ...lastPosition.current, atMs: Date.now() };
    setOrigin((previous) => previous ?? point);
  }, []);
  const end = useCallback(() => setOrigin(null), []);
  useEffect(() => {
    const follow = () => {
      const page = parseBookReadPage(location.hash, bookId);
      if (page && page <= totalPages) begin();
    };
    window.addEventListener('hashchange', follow);
    window.addEventListener('qiandu:repeat-source-jump', follow);
    return () => {
      window.removeEventListener('hashchange', follow);
      window.removeEventListener('qiandu:repeat-source-jump', follow);
    };
  }, [begin, bookId, totalPages]);
  useEffect(() => {
    if (!origin) return;
    const timer = window.setTimeout(
      end,
      Math.max(0, origin.atMs + lifetime - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [origin, end]);
  useEffect(() => {
    const hide = () => {
      setHidden(true);
      end();
    };
    const show = () => setHidden(false);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
    };
  }, [end]);
  return { origin, inspecting: origin !== null, hidden, begin, end, remember };
}
