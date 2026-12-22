import { useEffect, useState } from 'react';
import type {
  CapabilitiesResponse,
  ReviewQueueSummaryResponse,
} from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { AiUnavailableInlineCard } from './AiUnavailableInlineCard.tsx';
import { ReviewPage } from './ReviewPage.tsx';

export function ReviewRoute({
  isOffline,
  onSummary,
}: {
  isOffline: boolean;
  onSummary: (summary: ReviewQueueSummaryResponse) => void;
}) {
  const [result, setResult] = useState<
    | { status: 'loading' }
    | { status: 'ready'; capabilities: CapabilitiesResponse }
    | { status: 'failed' }
  >({ status: 'loading' });

  useEffect(() => {
    if (isOffline) return;
    const controller = new AbortController();
    void capabilitiesClient
      .get({ signal: controller.signal })
      .then((capabilities) => setResult({ status: 'ready', capabilities }))
      .catch(() => {
        if (!controller.signal.aborted) setResult({ status: 'failed' });
      });
    return () => controller.abort();
  }, [isOffline]);

  if (isOffline)
    return (
      <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
        <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-sm">
          <h1 className="font-serif text-xl font-bold">复习中心</h1>
          <p role="status" className="mt-3 text-[var(--qiandu-muted)]">
            离线时无法加载复习队列，请恢复网络连接后重试。
          </p>
        </section>
      </main>
    );

  if (result.status === 'loading')
    return (
      <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
        <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-sm">
          <h1 className="font-serif text-xl font-bold">复习中心</h1>
          <p role="status" className="mt-3 text-[var(--qiandu-muted)]">
            正在检查复习能力…
          </p>
        </section>
      </main>
    );

  if (result.status === 'failed')
    return (
      <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
        <section className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-sm">
          <h1 className="font-serif text-xl font-bold">复习中心</h1>
          <p role="alert" className="mt-3 text-[var(--qiandu-muted)]">
            无法检查复习能力，请重新连接服务端后重试。
          </p>
        </section>
      </main>
    );

  if (!result.capabilities.features.review.available)
    return (
      <main className="mx-auto w-full max-w-4xl px-4 py-8 sm:px-6">
        <section className="space-y-3 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-sm">
          <h1 className="font-serif text-xl font-bold">复习中心</h1>
          <AiUnavailableInlineCard />
        </section>
      </main>
    );

  return <ReviewPage onSummary={onSummary} isOffline={false} />;
}
