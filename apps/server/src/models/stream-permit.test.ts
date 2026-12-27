import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { SemaphorePermit } from './concurrency-queue.ts';
import {
  releasePermitOnResponseClose,
  wrapStreamWithPermit,
} from './stream-permit.ts';

function createTestPermit(): SemaphorePermit & {
  releaseCount: number;
  touchCount: number;
} {
  let released = false;
  let releaseCount = 0;
  let touchCount = 0;
  let lastEventAt: number | null = null;
  return {
    get released() {
      return released;
    },
    get lastEventAt() {
      return lastEventAt;
    },
    get releaseCount() {
      return releaseCount;
    },
    get touchCount() {
      return touchCount;
    },
    touch() {
      touchCount += 1;
      lastEventAt = Date.now();
    },
    release() {
      if (released) return;
      released = true;
      releaseCount += 1;
    },
  };
}

describe('stream permit wrappers (R3-1 guard)', () => {
  it('holds the permit until the async iterable completes and releases exactly once', async () => {
    const permit = createTestPermit();
    const states: boolean[] = [];

    const stream = wrapStreamWithPermit(async () => {
      return (async function* () {
        yield 'chunk-1';
        yield 'chunk-2';
        yield 'chunk-3';
      })();
    }, permit);

    const chunks: string[] = [];
    for await (const chunk of stream) {
      states.push(permit.released);
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3']);
    expect(states).toEqual([false, false, false]);
    expect(permit.touchCount).toBe(3);
    expect(permit.released).toBe(true);
    expect(permit.releaseCount).toBe(1);
  });

  it('releases the permit once on early break, openStream error, or mid-stream error', async () => {
    // Early break
    const pBreak = createTestPermit();
    for await (const chunk of wrapStreamWithPermit(async () => {
      return (async function* () {
        yield 'a';
        yield 'b';
      })();
    }, pBreak)) {
      expect(chunk).toBe('a');
      expect(pBreak.released).toBe(false);
      break;
    }
    expect(pBreak.releaseCount).toBe(1);

    // openStream throws
    const pOpenErr = createTestPermit();
    await expect(
      (async () => {
        for await (const item of wrapStreamWithPermit(async () => {
          throw new Error('open failed');
        }, pOpenErr)) {
          void item;
        }
      })(),
    ).rejects.toThrow('open failed');
    expect(pOpenErr.releaseCount).toBe(1);

    // Mid-stream throw
    const pIterErr = createTestPermit();
    await expect(
      (async () => {
        for await (const item of wrapStreamWithPermit(async () => {
          return (async function* () {
            yield 'first';
            throw new Error('stream boom');
          })();
        }, pIterErr)) {
          expect(item).toBe('first');
          expect(pIterErr.released).toBe(false);
        }
      })(),
    ).rejects.toThrow('stream boom');
    expect(pIterErr.releaseCount).toBe(1);
  });

  it('releases the permit immediately when AbortSignal fires before or during streaming', async () => {
    // Pre-aborted signal
    const preCtrl = new AbortController();
    preCtrl.abort(new Error('already aborted'));
    const pPre = createTestPermit();
    let opened = false;
    await expect(
      (async () => {
        for await (const item of wrapStreamWithPermit(
          async () => {
            opened = true;
            return (async function* () {
              yield 'never';
            })();
          },
          pPre,
          preCtrl.signal,
        )) {
          void item;
        }
      })(),
    ).rejects.toThrow('already aborted');
    expect(opened).toBe(false);
    expect(pPre.releaseCount).toBe(1);

    // Mid-stream abort
    const midCtrl = new AbortController();
    const pMid = createTestPermit();
    let releaseWait!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });

    const iter = wrapStreamWithPermit(
      async () => {
        return (async function* () {
          yield 'chunk-1';
          await gate;
          yield 'chunk-2';
        })();
      },
      pMid,
      midCtrl.signal,
    );

    const first = await iter.next();
    expect(first).toEqual({ value: 'chunk-1', done: false });
    expect(pMid.released).toBe(false);

    midCtrl.abort(new Error('client gone'));
    expect(pMid.released).toBe(true);
    expect(pMid.releaseCount).toBe(1);

    releaseWait();
    await iter.return();
    expect(pMid.releaseCount).toBe(1);
  });

  it('binds response close event to release permit once and supports unsubscribing', () => {
    const emitter = new EventEmitter();
    const permit = createTestPermit();
    const detach = releasePermitOnResponseClose(emitter, permit);

    emitter.emit('close');
    emitter.emit('close');
    expect(permit.releaseCount).toBe(1);
    detach();

    const emitter2 = new EventEmitter();
    const permit2 = createTestPermit();
    const detach2 = releasePermitOnResponseClose(emitter2, permit2);
    detach2();
    emitter2.emit('close');
    expect(permit2.releaseCount).toBe(0);
  });
});
