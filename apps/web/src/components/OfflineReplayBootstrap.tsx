import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { installOfflineReplaySync } from '../lib/offline-replay-sync.ts';

export function OfflineReplayBootstrap() {
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const dispose = installOfflineReplaySync((message) => {
      if (active) setNotice(message);
    });
    return () => {
      active = false;
      dispose();
    };
  }, []);

  if (!notice) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-offline-sync-toast="true"
      className="fixed right-4 bottom-4 z-50 flex max-w-md items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-warn-text)] shadow-lg"
    >
      <p className="leading-relaxed">{notice}</p>
      <button
        type="button"
        aria-label="关闭同步提示"
        onClick={() => setNotice(null)}
        className="shrink-0 rounded p-0.5 hover:bg-black/5"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
