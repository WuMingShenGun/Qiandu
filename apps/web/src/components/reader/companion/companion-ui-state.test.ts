import { describe, expect, it } from 'vitest';
import type { CompanionMessageRecord, JumpCard } from '@qiandu/shared';
import {
  hintBarVisible,
  jumpCardAnchor,
  lastMainlineAssistantId,
} from './companion-ui-state.ts';

function message(
  id: string,
  role: 'user' | 'assistant',
  kind: CompanionMessageRecord['kind'],
  payload: CompanionMessageRecord['structuredPayload'] = null,
): CompanionMessageRecord {
  return {
    id,
    threadId: 'thread',
    seq: 1,
    role,
    kind,
    content: id,
    thought: null,
    structuredPayload: payload,
    cursorSnapshot: null,
    learningEventId: null,
    requestId: null,
    modelMeta: null,
    createdAt: '2026-12-29T00:00:00.000Z',
  };
}

describe('companion mainline liveness helper', () => {
  it('skips stateless interjections, hints and coach-turn notices', () => {
    const messages = [
      message('reading', 'assistant', 'reading_task'),
      message('q', 'user', 'interjection_q'),
      message('a', 'assistant', 'interjection_a'),
      message('hint', 'assistant', 'hint'),
      message('notice', 'assistant', 'coach_turn'),
    ];
    expect(lastMainlineAssistantId(messages)).toBe('reading');
    expect(lastMainlineAssistantId([])).toBeNull();
  });

  it('keeps the rescue hint bar visible after an interjection', () => {
    const rescue = message('rescue', 'assistant', 'challenge', {
      challenge: {
        kind: 'rescue',
        clusterId: null,
        objectId: null,
        label: '补救',
      },
      closingStage: 'rescue',
    });
    expect(
      hintBarVisible('chapter_closing', [
        rescue,
        message('q', 'user', 'interjection_q'),
        message('a', 'assistant', 'interjection_a'),
      ]),
    ).toBe(true);
    expect(hintBarVisible('chapter_closing', [rescue])).toBe(true);
  });

  it('keeps the rescue hint bar visible across coach-turn notices and user messages', () => {
    const rescue = message('rescue', 'assistant', 'challenge', {
      challenge: {
        kind: 'rescue',
        clusterId: null,
        objectId: null,
        label: '补救',
      },
      closingStage: 'rescue',
    });
    expect(
      hintBarVisible('chapter_closing', [
        rescue,
        message('notice', 'assistant', 'coach_turn'),
        message('q', 'user', 'interjection_q'),
      ]),
    ).toBe(true);
    expect(
      hintBarVisible('chapter_closing', [
        rescue,
        message('notice', 'assistant', 'coach_turn'),
        message('later', 'assistant', 'closing', {
          closingStage: 'if_then',
        }),
      ]),
    ).toBe(false);
  });
});

describe('jumpCardAnchor', () => {
  const baseCard: JumpCard = {
    id: 'card',
    marker: '↗',
    kind: 'book_chunk',
    bookId: 'book',
    bookTitle: '书',
    chapterId: 'ch1',
    chapterTitle: '第一章',
    physicalPage: 4,
    printedPage: '4',
    noteId: null,
    excerpt: '原文摘录',
    targetHashUrl:
      '#/books/book/read?page=4&startOffset=2&endOffset=6&layerType=native',
  };

  it('rebuilds a verified quote-range anchor when deep-link offsets exist', () => {
    expect(jumpCardAnchor(baseCard)).toEqual({
      kind: 'quote',
      physicalPage: 4,
      printedPage: '4',
      layerType: 'native',
      startOffset: 2,
      endOffset: 6,
      quote: '原文摘录',
      contextBefore: '',
      contextAfter: '',
    });
  });

  it('returns null when the card has no valid range or page', () => {
    expect(
      jumpCardAnchor({
        ...baseCard,
        targetHashUrl: '#/books/book/read?page=4',
      }),
    ).toBeNull();
    expect(
      jumpCardAnchor({
        ...baseCard,
        targetHashUrl:
          '#/books/book/read?page=4&startOffset=6&endOffset=2&layerType=native',
      }),
    ).toBeNull();
    expect(jumpCardAnchor({ ...baseCard, physicalPage: null })).toBeNull();
  });
});
