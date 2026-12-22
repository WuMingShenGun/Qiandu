import { expect, it } from 'vitest';
import { createLatestServiceRequest } from './service-request.ts';

it('rejects old configuration responses after selection changes, new requests and unmount cancellation', async () => {
  const requests = createLatestServiceRequest();
  let release: (value: string) => void = () => undefined;
  const old = requests.start();
  const response = new Promise<string>((resolve) => {
    release = resolve;
  });
  let displayed = 'current edit';
  const pending = response.then((value) => {
    if (old.isCurrent()) displayed = value;
  });
  requests.cancel();
  release('old provider');
  await pending;
  expect(displayed).toBe('current edit');
  expect(old.signal.aborted).toBe(true);
  const second = requests.start();
  const third = requests.start();
  expect(second.isCurrent()).toBe(false);
  expect(third.isCurrent()).toBe(true);
  requests.cancel();
  expect(third.isCurrent()).toBe(false);
});
