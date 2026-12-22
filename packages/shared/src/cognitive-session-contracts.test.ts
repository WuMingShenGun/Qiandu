import { expect, it } from 'vitest';
import { createGenerationGuard } from './cognitive-session-contracts.ts';

it('discards late responses across chapter switches, returns, book switches and unmounts', () => {
  const guard = createGenerationGuard();
  const first = guard.begin('book', 'one');
  const second = guard.begin('book', 'two');
  expect(guard.isCurrent(first)).toBe(false);
  expect(guard.isCurrent(second)).toBe(true);
  const returned = guard.begin('book', 'one');
  expect(guard.isCurrent(first)).toBe(false);
  expect(guard.isCurrent(returned)).toBe(true);
  const another = guard.begin('another', 'one');
  expect(guard.isCurrent(returned)).toBe(false);
  guard.invalidate();
  expect(guard.isCurrent(another)).toBe(false);
});
