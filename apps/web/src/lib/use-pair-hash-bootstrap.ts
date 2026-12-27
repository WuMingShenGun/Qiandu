import { useEffect, useState } from 'react';
import { authClient } from './auth-client.ts';
import {
  consumePairHashFromLocation,
  extractPairTokenFromHash,
} from './pair-hash.ts';

export function usePairHashBootstrap(onPaired: () => void): {
  readonly pairNotice: string | null;
  readonly isPairError: boolean;
} {
  const [pairingBusy, setPairingBusy] = useState(() =>
    typeof window !== 'undefined'
      ? extractPairTokenFromHash(window.location.hash) !== null
      : false,
  );
  const [pairingError, setPairingError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (extractPairTokenFromHash(window.location.hash) === null) return;

    let cancelled = false;
    void consumePairHashFromLocation({
      location: window.location,
      history: window.history,
      consumeToken: async (rawToken) => {
        const res = await authClient.consumePairToken({ rawToken });
        return res.authenticated;
      },
    }).then((result) => {
      if (cancelled) return;
      setPairingBusy(false);
      if (result.attempted && result.ok) {
        onPaired();
      } else if (result.attempted && !result.ok) {
        setPairingError(result.error);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [onPaired]);

  return {
    pairNotice: pairingError ?? (pairingBusy ? '正在核销扫码配对令牌…' : null),
    isPairError: pairingError !== null,
  };
}
