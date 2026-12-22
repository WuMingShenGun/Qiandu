import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  genreSuggestionReducer,
  initialGenreSuggestion,
  type GenreSuggestionState,
} from './useSubGenreSuggestion.ts';
import { ImportMetadataSteps } from './ImportMetadataSteps.tsx';

function render(state: GenreSuggestionState) {
  return renderToStaticMarkup(
    createElement(ImportMetadataSteps, {
      step: 'sub_genre',
      readingMode: 'reflective',
      completed: false,
      book: null,
      chapters: [],
      inferredSubGenre: state.inferred,
      subGenre: state.selected,
      inferenceStatus: state.status,
      explicitGenre: state.explicit,
      readingGoal: '',
      busy: false,
      onSubGenreChange: () => undefined,
      onConfirmSubGenre: () => undefined,
      onSkipSubGenre: () => undefined,
      onReadingGoalChange: () => undefined,
      onChapterSectionKindChange: () => undefined,
      onFinishImport: () => undefined,
      onReset: () => undefined,
    }),
  );
}

it('keeps a delayed suggestion separate from the placeholder and defaults to a resolved suggestion', () => {
  const pending = render(initialGenreSuggestion);
  expect(pending).toContain('正在推断');
  expect(pending).not.toContain('系统初步推断');
  expect(pending).not.toContain('aria-pressed="true"');
  expect(pending).toMatch(/disabled=""[^>]*>下一步/);
  expect(pending).toMatch(/<button type="button">跳过子体裁/);
  const resolved = genreSuggestionReducer(initialGenreSuggestion, {
    type: 'resolved',
    genre: 'memoir',
  });
  expect(resolved.selected).toBe('memoir');
  expect(render(resolved)).toContain('系统初步推断为「回忆录」');
  expect(render(resolved)).not.toMatch(/disabled=""[^>]*>下一步/);
});

it.each(['literature', 'undecided'] as const)(
  'preserves an explicit %s choice when delayed inference completes',
  (genre) => {
    const manual = genreSuggestionReducer(initialGenreSuggestion, {
      type: 'select',
      genre,
    });
    expect(render(manual)).not.toMatch(/disabled=""[^>]*>下一步/);
    const delayed = genreSuggestionReducer(manual, {
      type: 'resolved',
      genre: 'memoir',
    });
    expect(delayed).toMatchObject({
      selected: genre,
      inferred: 'memoir',
      explicit: true,
    });
  },
);

it('distinguishes unavailable inference and preserves a previously confirmed choice', () => {
  const failed = genreSuggestionReducer(initialGenreSuggestion, {
    type: 'unavailable',
  });
  expect(render(failed)).toContain('推断暂不可用');
  expect(render(failed)).not.toContain('系统初步推断');
  expect(render(failed)).toMatch(/disabled=""[^>]*>下一步/);
  const persisted = genreSuggestionReducer(initialGenreSuggestion, {
    type: 'pending',
    initial: 'philosophy',
  });
  expect(
    genreSuggestionReducer(persisted, { type: 'resolved', genre: 'memoir' })
      .selected,
  ).toBe('philosophy');
});
