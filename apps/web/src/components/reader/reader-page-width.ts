import { MOBILE_VIEWPORT_MAX_WIDTH } from '../../lib/use-responsive-layout.ts';

const MIN_AUTO_BASE_PAGE_WIDTH = 280;
const MAX_AUTO_BASE_PAGE_WIDTH = 760;

// The right-margin tracks and canvas padding are rendered by viewport media
// queries (`sm:`/`md:`), so the reserve must follow the viewport width rather
// than the remaining container width: a docked desktop sidebar can shrink the
// container below 768px while the full desktop chrome is still visible.
// - desktop (viewport >= 768px): px-6 (48) + ml-2 (8) + inner track (24)
//   + gap (8) + outer track (56) = 144px, plus scrollbar/rounding slack
// - sm (640px <= viewport < 768px): px-6 (48) + ml-2 (8) + inner track (24)
//   = 80px, plus slack
// - mobile (viewport < 640px): px-3 (24px), plus slack
const SMALL_VIEWPORT_MIN = 640;
const DESKTOP_MARGIN_RESERVE = 160;
const SMALL_MARGIN_RESERVE = 108;
const MOBILE_MARGIN_RESERVE = 36;

/**
 * Responsive base page width at 100% zoom. The reserve keeps room for the
 * margin tracks and canvas padding that the current viewport breakpoint
 * actually renders, so page + tracks + padding fit inside the remaining
 * container without horizontal overflow until the 280px page floor is reached.
 */
export function computeAutoBasePageWidth(
  containerWidth: number,
  viewportWidth: number,
): number {
  const width = Number.isNaN(containerWidth) ? 0 : containerWidth;
  const viewport = Number.isNaN(viewportWidth) ? width : viewportWidth;
  const marginReserve =
    viewport >= MOBILE_VIEWPORT_MAX_WIDTH
      ? DESKTOP_MARGIN_RESERVE
      : viewport >= SMALL_VIEWPORT_MIN
        ? SMALL_MARGIN_RESERVE
        : MOBILE_MARGIN_RESERVE;
  return Math.min(
    MAX_AUTO_BASE_PAGE_WIDTH,
    Math.max(MIN_AUTO_BASE_PAGE_WIDTH, width - marginReserve),
  );
}
