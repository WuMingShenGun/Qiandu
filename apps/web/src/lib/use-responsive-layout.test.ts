import { expect, it } from 'vitest';
import { computeResponsiveFlags } from './use-responsive-layout.ts';

it.each([
  [1440, true, false],
  [390, true, true],
  [767, false, true],
  [768, false, false],
] as const)(
  'selects layout by width %i with coarse=%s',
  (viewportWidth, coarsePointer, isMobileLayout) => {
    expect(computeResponsiveFlags({ viewportWidth, coarsePointer })).toEqual({
      isMobileLayout,
      isCoarseTouch: coarsePointer,
    });
  },
);
