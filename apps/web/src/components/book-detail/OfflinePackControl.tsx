import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BookOfflinePackResponse,
  ReviewOfflineSnapshotResponse,
} from '@qiandu/shared';
import { offlineCache } from '../../lib/offline-cache.ts';
import { syncOfflineReplayQueue } from '../../lib/offline-replay-sync.ts';
import { DevicePairingModal } from '../settings/DevicePairingModal.tsx';

export function canPackOfflineBundle(
  isSecureContext: boolean,
  hostname: string,
): { allowed: boolean; reason: string | null } {
  return isSecureContext
    ? { allowed: true, reason: null }
    : {
        allowed: false,
        reason:
          '当前为局域网普通 HTTP 连接（' +
          hostname +
          '），浏览器限制大容量离线存储。开启本地 HTTPS（1 分钟配置）后即可打包随身离线阅读',
      };
}

export function OfflinePackControl({ bookId }: { readonly bookId: string }) {
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  const capability = canPackOfflineBundle(
    secure,
    typeof window === 'undefined' ? '' : window.location.hostname,
  );
  const [meta, setMeta] = useState<{
    packedAt: string;
    approximateBytes: number;
  } | null>(null);
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [message, setMessage] = useState('');
  const mountedRef = useRef(true);
  const packAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      packAbortRef.current?.abort();
    };
  }, []);
  const refresh = useCallback(async () => {
    try {
      const [pages, queue] = await Promise.all([
        offlineCache.getOfflinePackPages(bookId),
        offlineCache.listOfflineActions(),
      ]);
      if (!mountedRef.current) return;
      const firstPage = pages.at(0);
      setMeta(
        firstPage
          ? {
              packedAt: firstPage.packedAt,
              approximateBytes: firstPage.approximateBytes,
            }
          : null,
      );
      setPending(queue.length);
    } catch {
      if (mountedRef.current) setMessage('读取离线缓存状态失败');
    }
  }, [bookId]);
  useEffect(() => {
    let active = true;
    void Promise.all([
      offlineCache.getOfflinePackPages(bookId),
      offlineCache.listOfflineActions(),
    ])
      .then(([pages, queue]) => {
        if (!active || !mountedRef.current) return;
        const firstPage = pages.at(0);
        setMeta(
          firstPage
            ? {
                packedAt: firstPage.packedAt,
                approximateBytes: firstPage.approximateBytes,
              }
            : null,
        );
        setPending(queue.length);
      })
      .catch(() => {
        if (active && mountedRef.current) setMessage('读取离线缓存状态失败');
      });
    return () => {
      active = false;
    };
  }, [bookId]);
  async function pack() {
    if (!capability.allowed || busy) return;
    packAbortRef.current?.abort();
    const controller = new AbortController();
    packAbortRef.current = controller;
    setBusy(true);
    setMessage('正在打包离线内容…');
    try {
      const responses = await Promise.all([
        fetch('/v1/books/' + encodeURIComponent(bookId) + '/offline-pack', {
          signal: controller.signal,
        }),
        fetch('/v1/review/offline-snapshot', { signal: controller.signal }),
      ]);
      if (responses.some((response) => !response.ok))
        throw new Error('离线内容暂时无法打包');
      const [pack, review] = (await Promise.all(
        responses.map((response) => response.json()),
      )) as [BookOfflinePackResponse, ReviewOfflineSnapshotResponse];
      if (controller.signal.aborted || !mountedRef.current) return;
      await Promise.all([
        offlineCache.cacheOfflinePack(pack),
        offlineCache.cacheReviewSnapshot(review),
      ]);
      if (!mountedRef.current || controller.signal.aborted) return;
      setMessage('离线随身包已更新');
      await refresh();
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return;
      setMessage(error instanceof Error ? error.message : '离线打包失败');
    } finally {
      if (packAbortRef.current === controller) packAbortRef.current = null;
      if (mountedRef.current) setBusy(false);
    }
  }
  async function clearPack() {
    try {
      await offlineCache.clearOfflinePack(bookId);
      if (!mountedRef.current) return;
      setMessage('已移除离线缓存');
      await refresh();
    } catch {
      if (mountedRef.current) setMessage('移除离线缓存失败，请重试');
    }
  }
  async function sync() {
    try {
      await syncOfflineReplayQueue((text) => {
        if (mountedRef.current) setMessage(text);
      });
      if (mountedRef.current) await refresh();
    } catch {
      if (mountedRef.current) setMessage('离线记录同步失败，请稍后重试');
    }
  }
  const packedTime = meta
    ? new Intl.DateTimeFormat('zh-CN', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(meta.packedAt))
    : '';
  return (
    <section
      className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4"
      aria-label="离线随身包"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-medium">离线随身包</h2>
          {meta && (
            <p className="mt-1 text-xs">
              ✓ 已备好离线随身包（打包于 {packedTime} · 约{' '}
              {(meta.approximateBytes / 1000000).toFixed(1)} MB）
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={!capability.allowed || busy}
            onClick={() => void pack()}
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-xs text-white disabled:opacity-50"
          >
            {busy ? '正在打包…' : meta ? '更新离线包' : '打包离线随身读'}
          </button>
          {meta && (
            <button
              type="button"
              onClick={() => void clearPack()}
              className="rounded-lg border px-3 py-2 text-xs"
            >
              移除离线缓存
            </button>
          )}
          {pending > 0 && (
            <button
              type="button"
              onClick={() => void sync()}
              className="rounded-lg border px-3 py-2 text-xs"
            >
              立即同步 {pending} 条离线记录
            </button>
          )}
        </div>
      </div>
      {!capability.allowed && (
        <div className="text-xs">
          <p>{capability.reason}</p>
          <button
            type="button"
            className="mt-2 underline"
            onClick={() => setGuideOpen(true)}
          >
            查看开启 HTTPS 指南
          </button>
        </div>
      )}
      {message && (
        <p role="status" className="text-xs">
          {message}
        </p>
      )}
      <DevicePairingModal
        open={guideOpen}
        initialTrack="local_ca_https"
        onClose={() => setGuideOpen(false)}
      />
    </section>
  );
}
