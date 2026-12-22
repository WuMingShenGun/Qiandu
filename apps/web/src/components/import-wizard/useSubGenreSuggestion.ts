import { useEffect, useReducer } from 'react';
import type { BookSummary, ReflectiveSubGenre } from '@qiandu/shared';
import { reflectiveClient } from '../../lib/reflective-client.ts';

export interface GenreSuggestionState {
  status: 'pending' | 'resolved' | 'unavailable';
  inferred: ReflectiveSubGenre | null;
  selected: ReflectiveSubGenre;
  explicit: boolean;
}

export const initialGenreSuggestion: GenreSuggestionState = {
  status: 'pending',
  inferred: null,
  selected: 'undecided',
  explicit: false,
};

type Action =
  | { type: 'pending'; initial: ReflectiveSubGenre }
  | { type: 'resolved'; genre: ReflectiveSubGenre }
  | { type: 'unavailable' }
  | { type: 'select'; genre: ReflectiveSubGenre }
  | { type: 'reset' };

export function genreSuggestionReducer(
  state: GenreSuggestionState,
  action: Action,
): GenreSuggestionState {
  switch (action.type) {
    case 'pending':
      return {
        ...state,
        status: 'pending',
        inferred: null,
        selected: state.explicit ? state.selected : action.initial,
        explicit: state.explicit || action.initial !== 'undecided',
      };
    case 'resolved':
      return {
        ...state,
        status: 'resolved',
        inferred: action.genre,
        selected: state.explicit ? state.selected : action.genre,
      };
    case 'unavailable':
      return { ...state, status: 'unavailable', inferred: null };
    case 'select':
      return { ...state, selected: action.genre, explicit: true };
    case 'reset':
      return initialGenreSuggestion;
  }
}

export function useSubGenreSuggestion(
  book: BookSummary | null,
  active: boolean,
) {
  const [state, dispatch] = useReducer(
    genreSuggestionReducer,
    initialGenreSuggestion,
  );
  useEffect(() => {
    if (!active || !book || book.readingMode !== 'reflective') return;
    const controller = new AbortController();
    dispatch({ type: 'pending', initial: book.subGenre });
    void reflectiveClient
      .inferSubGenre(book.id, controller.signal)
      .then((suggestion) => {
        if (!controller.signal.aborted && suggestion.bookId === book.id)
          dispatch({ type: 'resolved', genre: suggestion.subGenre });
      })
      .catch(() => {
        if (!controller.signal.aborted) dispatch({ type: 'unavailable' });
      });
    return () => controller.abort();
  }, [book, active]);
  return {
    ...state,
    select: (genre: ReflectiveSubGenre) => dispatch({ type: 'select', genre }),
    reset: () => dispatch({ type: 'reset' }),
  };
}
