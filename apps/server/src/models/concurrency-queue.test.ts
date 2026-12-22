import { describe, expect, it } from 'vitest';
import { createTwoLevelConcurrencyQueue } from './concurrency-queue.ts';

describe('two-level concurrency queue with foreground preemption', () => {
  it('enforces per-provider limit and lets foreground tasks (chat/learn/review) preempt queued background tasks (prep/parse/research/classify)', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });
    const started: string[] = [];

    // Fill provider-a limit=1 with a running background task.
    const releaseRunning = await queue.acquire({
      taskType: 'prep',
      providerId: 'provider-a',
      providerLimit: 1,
    });
    started.push('prep-running');

    // Queue background tasks first, then foreground tasks.
    const bgParse = queue
      .acquire({
        taskType: 'parse',
        providerId: 'provider-a',
        providerLimit: 1,
      })
      .then((rel) => {
        started.push('parse-bg');
        return rel;
      });

    const bgResearch = queue
      .acquire({
        taskType: 'research',
        providerId: 'provider-a',
        providerLimit: 1,
      })
      .then((rel) => {
        started.push('research-bg');
        return rel;
      });

    const fgChat = queue
      .acquire({
        taskType: 'chat',
        providerId: 'provider-a',
        providerLimit: 1,
      })
      .then((rel) => {
        started.push('chat-fg');
        return rel;
      });

    const fgLearn = queue
      .acquire({
        taskType: 'learn',
        providerId: 'provider-a',
        providerLimit: 1,
      })
      .then((rel) => {
        started.push('learn-fg');
        return rel;
      });

    const fgReview = queue
      .acquire({
        taskType: 'review',
        providerId: 'provider-a',
        providerLimit: 1,
      })
      .then((rel) => {
        started.push('review-fg');
        return rel;
      });

    expect(queue.getSnapshot().queued).toBe(5);

    // Release one by one: all 3 foreground tasks must preempt both background tasks in FIFO order!
    releaseRunning();
    const relChat = await fgChat;
    relChat();
    const relLearn = await fgLearn;
    relLearn();
    const relReview = await fgReview;
    relReview();
    const relParse = await bgParse;
    relParse();
    const relResearch = await bgResearch;
    relResearch();

    expect(started).toEqual([
      'prep-running',
      'chat-fg',
      'learn-fg',
      'review-fg',
      'parse-bg',
      'research-bg',
    ]);
    expect(queue.getSnapshot().queued).toBe(0);
    expect(queue.getSnapshot().activeByProvider['provider-a'] ?? 0).toBe(0);
  });

  it('enforces per-taskType limit across multiple providers and immediately cleans up aborted waiters', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 2 });

    const r1 = await queue.acquire({
      taskType: 'prep',
      providerId: 'prov-1',
      providerLimit: 20,
    });
    const r2 = await queue.acquire({
      taskType: 'prep',
      providerId: 'prov-2',
      providerLimit: 20,
    });

    // Third 'prep' on prov-3 must queue because taskType limit is 2!
    const abortCtrl = new AbortController();
    const abortedWait = queue.acquire({
      taskType: 'prep',
      providerId: 'prov-3',
      providerLimit: 20,
      signal: abortCtrl.signal,
    });

    // Meanwhile a different taskType ('chat') on prov-3 starts immediately!
    const rChat = await queue.acquire({
      taskType: 'chat',
      providerId: 'prov-3',
      providerLimit: 20,
    });

    expect(queue.getSnapshot().queued).toBe(1);

    // Abort the queued 'prep' task -> rejects immediately and queue drops to 0.
    abortCtrl.abort(new Error('user canceled'));
    await expect(abortedWait).rejects.toThrow(/user canceled/i);
    expect(queue.getSnapshot().queued).toBe(0);

    // Double-releasing is idempotent and never creates negative counts.
    r1();
    r1();
    r2();
    rChat();

    expect(queue.getSnapshot().activeByTaskType.prep ?? 0).toBe(0);
    expect(queue.getSnapshot().activeByTaskType.chat ?? 0).toBe(0);
    expect(queue.getSnapshot().activeByProvider['prov-1'] ?? 0).toBe(0);
    expect(queue.getSnapshot().activeByProvider['prov-2'] ?? 0).toBe(0);
    expect(queue.getSnapshot().activeByProvider['prov-3'] ?? 0).toBe(0);
  });

  it('does not head-of-line block a background task of another taskType when a queued foreground task is waiting solely on its own taskType quota', async () => {
    const queue = createTwoLevelConcurrencyQueue({
      defaultTaskTypeLimit: 2,
      taskTypeLimits: { chat: 1, prep: 2 },
    });

    // chat #1 fills the 'chat' taskType limit (1/1) on prov-a (provider limit 3).
    const relChat1 = await queue.acquire({
      taskType: 'chat',
      providerId: 'prov-a',
      providerLimit: 3,
    });

    // chat #2 (foreground) queues SOLELY because 'chat' taskType limit is reached (prov-a still has 2 free slots).
    let chat2Started = false;
    const chat2Promise = queue
      .acquire({
        taskType: 'chat',
        providerId: 'prov-a',
        providerLimit: 3,
      })
      .then((rel) => {
        chat2Started = true;
        return rel;
      });
    expect(queue.getSnapshot().queued).toBe(1);
    expect(chat2Started).toBe(false);

    // prep #1 (background, different taskType) on prov-a MUST acquire immediately (no HOL blocking)!
    const prepResolved = await Promise.race([
      queue
        .acquire({
          taskType: 'prep',
          providerId: 'prov-a',
          providerLimit: 3,
        })
        .then((rel) => ({ acquired: true as const, rel })),
      new Promise<{ acquired: false }>((resolve) =>
        setTimeout(() => resolve({ acquired: false }), 100),
      ),
    ]);

    expect(prepResolved.acquired).toBe(true);
    expect(chat2Started).toBe(false);
    expect(queue.getSnapshot().activeByProvider['prov-a']).toBe(2);
    expect(queue.getSnapshot().activeByTaskType.prep).toBe(1);
    expect(queue.getSnapshot().queued).toBe(1);

    // Clean up and verify chat #2 runs once chat #1 finishes.
    relChat1();
    const relChat2 = await chat2Promise;
    expect(chat2Started).toBe(true);
    relChat2();
    if (prepResolved.acquired) {
      prepResolved.rel();
    }

    expect(queue.getSnapshot().queued).toBe(0);
    expect(queue.getSnapshot().activeByProvider['prov-a'] ?? 0).toBe(0);
  });
});
