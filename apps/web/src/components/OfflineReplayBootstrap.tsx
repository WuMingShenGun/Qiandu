import { useEffect } from 'react';
import { installOfflineReplaySync } from '../lib/offline-replay-sync.ts';

export function OfflineReplayBootstrap() {
  useEffect(() => installOfflineReplaySync(), []);
  return null;
}
