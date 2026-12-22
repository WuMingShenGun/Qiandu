import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReasoningLevel } from '@qiandu/shared';
import {
  parseModelChoice,
  storeModelChoice,
  useModelChoice,
} from './useChapterCheckpoints.ts';

function installSessionStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
  });
  return store;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'sessionStorage');
});

function ChoiceProbe({
  bookId,
  stage,
}: {
  readonly bookId: string;
  readonly stage?: string;
}) {
  const { choice } = useModelChoice(bookId, stage);
  return createElement(
    'output',
    null,
    `${choice.model ?? '-'}|${choice.reasoningLevel ?? '-'}`,
  );
}

describe('session model choice persistence', () => {
  it('restores a reasoning-only override on reload instead of discarding it', () => {
    installSessionStorage({
      'qiandu:post-model:book-1': JSON.stringify({ reasoningLevel: 'high' }),
    });
    expect(
      renderToStaticMarkup(
        createElement(ChoiceProbe, { bookId: 'book-1', stage: 'post' }),
      ),
    ).toBe('<output>-|high</output>');
  });

  it('restores both explicit model and supported reasoning level', () => {
    installSessionStorage({
      'qiandu:checkpoint-model:book-2': JSON.stringify({
        model: 'model-a',
        reasoningLevel: 'max',
      }),
    });
    expect(
      renderToStaticMarkup(createElement(ChoiceProbe, { bookId: 'book-2' })),
    ).toBe('<output>model-a|max</output>');
  });

  it('sanitizes malformed, empty and unsupported stored values', () => {
    installSessionStorage({
      'qiandu:post-model:book-3': JSON.stringify({
        model: '',
        reasoningLevel: 'turbo',
      }),
      'qiandu:post-model:book-4': '{not-json',
    });
    expect(
      renderToStaticMarkup(
        createElement(ChoiceProbe, { bookId: 'book-3', stage: 'post' }),
      ),
    ).toBe('<output>-|-</output>');
    expect(
      renderToStaticMarkup(
        createElement(ChoiceProbe, { bookId: 'book-4', stage: 'post' }),
      ),
    ).toBe('<output>-|-</output>');
    expect(parseModelChoice(null)).toEqual({});
    expect(parseModelChoice({ model: 42, reasoningLevel: 'high' })).toEqual({
      reasoningLevel: 'high',
    });
    expect(
      parseModelChoice({
        model: 'm1',
        reasoningLevel: 'bogus' as ReasoningLevel,
      }),
    ).toEqual({ model: 'm1' });
  });

  it('stores a reasoning-only override with the default model left unset', () => {
    const store = installSessionStorage();
    expect(
      storeModelChoice('qiandu:checkpoint-model:book-5', {
        model: undefined,
        reasoningLevel: 'high',
      }),
    ).toEqual({ reasoningLevel: 'high' });
    expect(store.get('qiandu:checkpoint-model:book-5')).toBe(
      '{"reasoningLevel":"high"}',
    );
    expect(
      storeModelChoice('qiandu:checkpoint-model:book-5', {
        model: 'model-a',
        reasoningLevel: 'bogus' as ReasoningLevel,
      }),
    ).toEqual({ model: 'model-a' });
    expect(store.get('qiandu:checkpoint-model:book-5')).toBe(
      '{"model":"model-a"}',
    );
  });
});
