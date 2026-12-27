import { useEffect, useState } from 'react';

export const MOBILE_VIEWPORT_MAX_WIDTH = 768;

export function computeResponsiveFlags({
  viewportWidth,
  coarsePointer,
}: {
  viewportWidth: number;
  coarsePointer: boolean;
}) {
  return {
    isMobileLayout: viewportWidth < MOBILE_VIEWPORT_MAX_WIDTH,
    isCoarseTouch: coarsePointer,
  };
}

const pointerQuery = '(pointer: coarse)';

function readLayout() {
  return computeResponsiveFlags({
    viewportWidth:
      typeof window === 'undefined'
        ? MOBILE_VIEWPORT_MAX_WIDTH
        : window.innerWidth,
    coarsePointer:
      typeof window !== 'undefined' &&
      !!window.matchMedia?.(pointerQuery).matches,
  });
}

export function useResponsiveLayout() {
  const [layout, setLayout] = useState(readLayout);
  useEffect(() => {
    const pointer = window.matchMedia?.(pointerQuery);
    function update() {
      const next = readLayout();
      setLayout((current) =>
        current.isMobileLayout === next.isMobileLayout &&
        current.isCoarseTouch === next.isCoarseTouch
          ? current
          : next,
      );
    }
    update();
    window.addEventListener('resize', update);
    pointer?.addEventListener('change', update);
    return () => {
      window.removeEventListener('resize', update);
      pointer?.removeEventListener('change', update);
    };
  }, []);
  return layout;
}

export function useResponsiveShell() {
  const { isMobileLayout, isCoarseTouch } = useResponsiveLayout();
  useEffect(() => {
    const root = document.documentElement.classList;
    root.toggle('qiandu-mobile', isMobileLayout);
    root.toggle('qiandu-coarse', isCoarseTouch);
    return () => root.remove('qiandu-mobile', 'qiandu-coarse');
  }, [isMobileLayout, isCoarseTouch]);
  return isMobileLayout;
}
