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

  it('issues idempotent SemaphorePermit handles with touch/lastEventAt tracking and enriched snapshot counters', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });

    const bgPermit = await queue.acquirePermit({
      taskType: 'prep',
      providerId: 'prov-s',
      providerLimit: 3,
    });
    expect(bgPermit.released).toBe(false);
    expect(bgPermit.lastEventAt).toBeNull();
    bgPermit.touch();
    expect(typeof bgPermit.lastEventAt).toBe('number');
    const touchedAt = bgPermit.lastEventAt!;
    expect(touchedAt).toBeGreaterThan(0);

    const fgPermit = await queue.acquirePermit({
      taskType: 'chat',
      providerId: 'prov-s',
      providerLimit: 3,
    });

    expect(queue.getSnapshot()).toEqual({
      activeByTaskType: { prep: 1, chat: 1 },
      activeByProvider: { 'prov-s': 2 },
      backgroundActiveByProvider: { 'prov-s': 1 },
      reservedForegroundByProvider: { 'prov-s': 1 },
      queued: 0,
      queuedForeground: 0,
    });

    bgPermit.release();
    bgPermit.release();
    expect(bgPermit.released).toBe(true);
    expect(queue.getSnapshot().activeByProvider['prov-s']).toBe(1);
    expect(queue.getSnapshot().backgroundActiveByProvider).toEqual({});

    fgPermit.release();
    expect(fgPermit.released).toBe(true);
    expect(queue.getSnapshot().activeByProvider).toEqual({});
    expect(queue.getSnapshot().reservedForegroundByProvider['prov-s']).toBe(1);
  });

  it('reserves 1 foreground slot when providerLimit=3 so background caps at 2 while foreground acquires immediately', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });

    const bg1 = await queue.acquirePermit({
      taskType: 'prep',
      providerId: 'prov-3',
      providerLimit: 3,
    });
    const bg2 = await queue.acquirePermit({
      taskType: 'parse',
      providerId: 'prov-3',
      providerLimit: 3,
    });

    // 3rd background request must queue to preserve the reserved foreground slot.
    let bg3Started = false;
    const bg3Promise = queue
      .acquirePermit({
        taskType: 'research',
        providerId: 'prov-3',
        providerLimit: 3,
      })
      .then((permit) => {
        bg3Started = true;
        return permit;
      });

    expect(queue.getSnapshot().activeByProvider['prov-3']).toBe(2);
    expect(queue.getSnapshot().backgroundActiveByProvider['prov-3']).toBe(2);
    expect(queue.getSnapshot().reservedForegroundByProvider['prov-3']).toBe(1);
    expect(queue.getSnapshot().queued).toBe(1);
    expect(bg3Started).toBe(false);

    // Foreground request acquires the 3rd slot immediately even while bg3 is queued.
    const fg1 = await queue.acquirePermit({
      taskType: 'chat',
      providerId: 'prov-3',
      providerLimit: 3,
    });
    expect(queue.getSnapshot().activeByProvider['prov-3']).toBe(3);
    expect(queue.getSnapshot().queued).toBe(1);
    expect(bg3Started).toBe(false);

    // A 2nd foreground request queues; when bg1 releases, foreground MUST acquire before bg3!
    const order: string[] = [];
    const fg2Promise = queue
      .acquirePermit({
        taskType: 'learn',
        providerId: 'prov-3',
        providerLimit: 3,
      })
      .then((permit) => {
        order.push('fg2');
        return permit;
      });
    const bg3Observed = bg3Promise.then((permit) => {
      order.push('bg3');
      return permit;
    });
    expect(queue.getSnapshot().queuedForeground).toBe(1);

    bg1.release();
    const fg2 = await fg2Promise;
    expect(order).toEqual(['fg2']);
    expect(bg3Started).toBe(false);

    // Even after fg1 releases (active=2: bg2 + fg2), bg3 still waits for the reserved slot.
    fg1.release();
    expect(queue.getSnapshot().activeByProvider['prov-3']).toBe(2);
    expect(bg3Started).toBe(false);

    // Once fg2 releases (active=1: bg2), bg3 can take the 2nd background slot.
    fg2.release();
    const bg3 = await bg3Observed;
    expect(order).toEqual(['fg2', 'bg3']);

    bg2.release();
    bg3.release();
    expect(queue.getSnapshot().activeByProvider).toEqual({});
    expect(queue.getSnapshot().queued).toBe(0);
    expect(queue.getSnapshot().queuedForeground).toBe(0);
  });

  it('reserves 1 foreground slot when providerLimit=2 so one background and one foreground run together while a second background queues', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });

    const bg1 = await queue.acquirePermit({
      taskType: 'prep',
      providerId: 'prov-2',
      providerLimit: 2,
    });
    let bg2Started = false;
    const bg2Promise = queue
      .acquirePermit({
        taskType: 'prep',
        providerId: 'prov-2',
        providerLimit: 2,
      })
      .then((permit) => {
        bg2Started = true;
        return permit;
      });

    expect(queue.getSnapshot().queued).toBe(1);
    expect(queue.getSnapshot().reservedForegroundByProvider['prov-2']).toBe(1);
    expect(bg2Started).toBe(false);

    // Foreground acquires the reserved 2nd slot immediately.
    const fg1 = await queue.acquirePermit({
      taskType: 'chat',
      providerId: 'prov-2',
      providerLimit: 2,
    });
    expect(queue.getSnapshot().activeByProvider['prov-2']).toBe(2);
    expect(queue.getSnapshot().backgroundActiveByProvider['prov-2']).toBe(1);
    expect(bg2Started).toBe(false);

    // If bg1 finishes while fg1 is active, active drops to 1 and the remaining slot stays reserved for foreground.
    bg1.release();
    expect(queue.getSnapshot().activeByProvider['prov-2']).toBe(1);
    expect(queue.getSnapshot().backgroundActiveByProvider).toEqual({});
    expect(bg2Started).toBe(false);

    // When fg1 finishes, active drops to 0 and bg2 finally runs.
    fg1.release();
    const bg2 = await bg2Promise;
    expect(bg2Started).toBe(true);
    bg2.release();
    expect(queue.getSnapshot().activeByProvider).toEqual({});
  });

  it('suspends waitForForegroundDrain while foreground waits, resolves on drain or timeout, and rejects on caller abort', async () => {
    const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });

    // No foreground queued -> resolves immediately.
    await expect(queue.waitForForegroundDrain()).resolves.toBeUndefined();

    const bg = await queue.acquirePermit({
      taskType: 'prep',
      providerId: 'prov-1',
      providerLimit: 1,
    });
    const fgPromise = queue.acquirePermit({
      taskType: 'chat',
      providerId: 'prov-1',
      providerLimit: 1,
    });
    expect(queue.getSnapshot().queuedForeground).toBe(1);

    let drained = false;
    const drainPromise = queue.waitForForegroundDrain().then(() => {
      drained = true;
    });

    const callerCtrl = new AbortController();
    const abortedDrain = queue.waitForForegroundDrain(callerCtrl.signal);
    const timeoutDrain = queue.waitForForegroundDrain(undefined, 25);

    await Promise.resolve();
    expect(drained).toBe(false);

    callerCtrl.abort(new Error('prep canceled'));
    await expect(abortedDrain).rejects.toThrow(/prep canceled/i);

    await expect(timeoutDrain).resolves.toBeUndefined();
    expect(drained).toBe(false);

    // Releasing bg grants the slot to foreground -> queuedForeground drops to 0 -> drain resolves.
    bg.release();
    const fg = await fgPromise;
    await drainPromise;
    expect(drained).toBe(true);
    fg.release();

    // Also resolves if the sole queued foreground waiter aborts while background holds the slot.
    const bg2 = await queue.acquirePermit({
      taskType: 'prep',
      providerId: 'prov-1',
      providerLimit: 1,
    });
    const fgAbortCtrl = new AbortController();
    const fg2 = queue.acquirePermit({
      taskType: 'chat',
      providerId: 'prov-1',
      providerLimit: 1,
      signal: fgAbortCtrl.signal,
    });
    let drainedOnFgAbort = false;
    const drainOnFgAbort = queue.waitForForegroundDrain().then(() => {
      drainedOnFgAbort = true;
    });
    fgAbortCtrl.abort(new Error('fg left'));
    await expect(fg2).rejects.toThrow(/fg left/i);
    await drainOnFgAbort;
    expect(drainedOnFgAbort).toBe(true);
    bg2.release();
  });
});
