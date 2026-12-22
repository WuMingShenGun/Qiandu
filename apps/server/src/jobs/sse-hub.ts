import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isTerminalJobStatus,
  type ApiErrorBody,
  type Clock,
  type ParseJobSsePayload,
  type ParseJobSummary,
} from '@qiandu/shared';

export const DEFAULT_MAX_SSE_SUBSCRIBERS_PER_JOB = 64;

interface SseHubOptions {
  readonly clock: Clock;
  readonly redact?: (text: string) => string;
  readonly maxSubscribersPerJob?: number;
}

function safeDestroyResponse(res: ServerResponse): void {
  try {
    if (!res.destroyed) {
      res.destroy();
    }
  } catch {
    // Ignore secondary socket teardown errors.
  }
}

function safeEndResponse(res: ServerResponse): void {
  try {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch {
    safeDestroyResponse(res);
  }
}

export function createSseHub(options: SseHubOptions) {
  const { clock, redact } = options;
  const maxSubscribersPerJob = Math.max(
    1,
    options.maxSubscribersPerJob ?? DEFAULT_MAX_SSE_SUBSCRIBERS_PER_JOB,
  );
  const subscribersByJob = new Map<string, Set<ServerResponse>>();

  function formatFrame(
    eventName: 'snapshot' | 'update',
    job: ParseJobSummary,
  ): string {
    const payload: ParseJobSsePayload = {
      type: eventName,
      job,
      timestamp: clock.toIsoString(),
    };
    const serialized = JSON.stringify(payload);
    const safeData = redact ? redact(serialized) : serialized;
    return `event: ${eventName}\ndata: ${safeData}\n\n`;
  }

  function removeSubscriber(jobId: string, res: ServerResponse): void {
    const set = subscribersByJob.get(jobId);
    if (!set) {
      return;
    }
    set.delete(res);
    if (set.size === 0) {
      subscribersByJob.delete(jobId);
    }
  }

  function pruneDeadSubscribers(
    jobId: string,
  ): Set<ServerResponse> | undefined {
    const set = subscribersByJob.get(jobId);
    if (!set) {
      return undefined;
    }
    for (const candidate of [...set]) {
      if (candidate.writableEnded || candidate.destroyed) {
        set.delete(candidate);
      }
    }
    if (set.size === 0) {
      subscribersByJob.delete(jobId);
      return undefined;
    }
    return set;
  }

  function subscribe(
    jobId: string,
    req: IncomingMessage,
    res: ServerResponse,
    initialSnapshot: ParseJobSummary,
  ): boolean {
    if (res.writableEnded || res.destroyed) {
      return false;
    }

    const terminal = isTerminalJobStatus(initialSnapshot.status);
    if (!terminal) {
      const existing = pruneDeadSubscribers(jobId);
      if (existing && existing.size >= maxSubscribersPerJob) {
        const body: ApiErrorBody = {
          error: {
            code: 'RATE_LIMITED',
            category: 'network',
            message: `Too many active SSE subscribers for job ${jobId} (max ${maxSubscribersPerJob}).`,
            retryable: true,
          },
        };
        const rawBody = JSON.stringify(body);
        const serialized = redact ? redact(rawBody) : rawBody;
        try {
          res.writeHead(429, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(serialized),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          });
          res.end(serialized);
        } catch {
          safeDestroyResponse(res);
        }
        return false;
      }
    }

    try {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      res.flushHeaders?.();

      // Appendix D.2 F5: always deliver an immediate snapshot first before incremental deltas.
      res.write(formatFrame('snapshot', initialSnapshot));
    } catch {
      safeDestroyResponse(res);
      return false;
    }

    if (terminal) {
      safeEndResponse(res);
      return true;
    }

    let set = subscribersByJob.get(jobId);
    if (!set) {
      set = new Set<ServerResponse>();
      subscribersByJob.set(jobId, set);
    }
    set.add(res);

    const cleanup = () => {
      removeSubscriber(jobId, res);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
    return true;
  }

  function publish(job: ParseJobSummary): void {
    const set = subscribersByJob.get(job.id);
    if (!set || set.size === 0) {
      return;
    }

    const frame = formatFrame('update', job);
    const terminal = isTerminalJobStatus(job.status);

    for (const res of [...set]) {
      if (res.writableEnded || res.destroyed) {
        removeSubscriber(job.id, res);
        continue;
      }
      try {
        res.write(frame);
        if (terminal) {
          removeSubscriber(job.id, res);
          safeEndResponse(res);
        }
      } catch {
        // Isolate broken/closed sockets so a dropped tab never fails the parse job
        // or starves other active subscribers.
        removeSubscriber(job.id, res);
        safeDestroyResponse(res);
      }
    }
  }

  function getSubscriberCount(jobId?: string): number {
    if (jobId !== undefined) {
      return pruneDeadSubscribers(jobId)?.size ?? 0;
    }
    let total = 0;
    for (const id of [...subscribersByJob.keys()]) {
      total += pruneDeadSubscribers(id)?.size ?? 0;
    }
    return total;
  }

  function closeAll(): void {
    for (const set of subscribersByJob.values()) {
      for (const res of set) {
        safeEndResponse(res);
      }
    }
    subscribersByJob.clear();
  }

  return {
    subscribe,
    publish,
    getSubscriberCount,
    closeAll,
  };
}

export type SseHub = ReturnType<typeof createSseHub>;
