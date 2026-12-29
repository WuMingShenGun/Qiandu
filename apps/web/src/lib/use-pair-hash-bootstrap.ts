import { useEffect, useRef, useState } from 'react';
import { authClient } from './auth-client.ts';
import {
  consumePairHashFromLocation,
  extractPairTokenFromHash,
} from './pair-hash.ts';

export function usePairHashBootstrap(onPaired: () => void): {
  readonly pairNotice: string | null;
  readonly isPairError: boolean;
} {
  const onPairedRef = useRef(onPaired);
  useEffect(() => {
    onPairedRef.current = onPaired;
  }, [onPaired]);

  const [pairingBusy, setPairingBusy] = useState(() =>
    typeof window !== 'undefined'
      ? extractPairTokenFromHash(window.location.hash) !== null
      : false,
  );
  const [pairingError, setPairingError] = useState<string | null>(null);
  const inFlightTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let unmounted = false;

    const tryConsumeCurrentHash = (): void => {
      const token = extractPairTokenFromHash(window.location.hash);
      if (token === null) return;
      if (inFlightTokenRef.current === token) return;

      inFlightTokenRef.current = token;
      setPairingBusy(true);
      setPairingError(null);

      void consumePairHashFromLocation({
        location: window.location,
        history: window.history,
        consumeToken: async (rawToken) => {
          const res = await authClient.consumePairToken({ rawToken });
          return res.authenticated;
        },
      }).then((result) => {
        if (inFlightTokenRef.current === token) {
          inFlightTokenRef.current = null;
        }
        if (unmounted) return;
        setPairingBusy(false);
        if (result.attempted && result.ok) {
          onPairedRef.current();
        } else if (result.attempted && !result.ok) {
          setPairingError(result.error);
        }
      });
    };

    tryConsumeCurrentHash();
    window.addEventListener('hashchange', tryConsumeCurrentHash);

    return () => {
      unmounted = true;
      window.removeEventListener('hashchange', tryConsumeCurrentHash);
    };
  }, []);

  return {
    pairNotice: pairingError ?? (pairingBusy ? '正在核销扫码配对令牌…' : null),
    isPairError: pairingError !== null,
  };
}
