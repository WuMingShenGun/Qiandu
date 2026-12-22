import { expect, it, vi } from 'vitest';
import { blockPaste, isSubmitShortcut, submitOnce } from './AnswerComposer.tsx';

it('accepts Ctrl/Cmd Enter only outside IME composition', () => {
  const event = {
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    isComposing: false,
    keyCode: 13,
  };
  expect(isSubmitShortcut(event, true)).toBe(false);
  expect(isSubmitShortcut({ ...event, isComposing: true }, false)).toBe(false);
  expect(isSubmitShortcut({ ...event, keyCode: 229 }, false)).toBe(false);
  expect(isSubmitShortcut({ ...event, ctrlKey: false }, false)).toBe(false);
  expect(isSubmitShortcut(event, false)).toBe(true);
  expect(
    isSubmitShortcut({ ...event, ctrlKey: false, metaKey: true }, false),
  ).toBe(true);
});
it('locks synchronously across shortcut and button and unlocks after failure', async () => {
  const lock = { current: false };
  const submit = vi.fn(async () => {
    expect(lock.current).toBe(true);
  });
  await Promise.all([submitOnce(lock, submit), submitOnce(lock, submit)]);
  expect(submit).toHaveBeenCalledTimes(1);
  await expect(
    submitOnce(lock, async () => {
      throw new Error('error');
    }),
  ).rejects.toThrow();
  expect(lock.current).toBe(false);
});
it('blocks paste by default and respects the runtime override', () => {
  const event = { preventDefault: vi.fn() };
  expect(blockPaste(event)).toBe(true);
  expect(blockPaste(event, false)).toBe(true);
  expect(blockPaste(event, true)).toBe(false);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
});
