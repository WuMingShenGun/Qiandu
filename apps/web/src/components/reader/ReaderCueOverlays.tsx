import { ReaderRebindBanner } from './ReaderStatusViews.tsx';

export function ReaderCueOverlays({
  rebinding,
  onCancelRebind,
}: {
  readonly rebinding: boolean;
  readonly onCancelRebind: () => void;
}) {
  return rebinding ? <ReaderRebindBanner onCancel={onCancelRebind} /> : null;
}
