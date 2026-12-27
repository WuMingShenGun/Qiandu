import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BookChapterSummary, NoteRecord } from '@qiandu/shared';
import {
  ChapterQuestionsCallout,
  buildChapterQuestionsDraft,
  selectChapterQuestionNotes,
  truncateNoteSummary,
  triggerChapterQuestionsPrefill,
} from './ChapterQuestionsCallout.tsx';
import { mergePrefillDraft } from '../dialogue/useDialogue.ts';

const timestamp = '2026-12-27T08:00:00.000Z';
const chapter: BookChapterSummary = {
  id: 'ch-1',
  bookId: 'book-1',
  chapterIndex: 0,
  title: '主动提取与记忆曲线',
  level: 1,
  startPhysicalPage: 3,
  endPhysicalPage: 8,
  startPrintedPage: '1',
  endPrintedPage: '6',
  source: 'outline',
  confidence: 1,
  createdAt: timestamp,
  sectionKind: 'content',
  kindSource: 'rule',
  kindConfidence: 1,
  kindDisagreement: false,
  prepEnabled: true,
  prepStartPhysicalPage: null,
  prepEndPhysicalPage: null,
};

function makeQuoteNote(
  id: string,
  physicalPage: number,
  category: NoteRecord['category'],
  quote: string,
  body: string,
  startOffset = 0,
): NoteRecord {
  return {
    id,
    bookId: 'book-1',
    type: 'margin',
    body,
    category,
    anchor: {
      kind: 'quote',
      physicalPage,
      printedPage: String(physicalPage),
      layerType: 'native',
      startOffset,
      endOffset: startOffset + quote.length,
      quote,
      contextBefore: '',
      contextAfter: '',
    },
    regionBox: null,
    cropImageUrl: null,
    anchorStatus: 'anchored',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function makeChapterNote(
  id: string,
  chapterId: string,
  category: NoteRecord['category'],
  body: string,
): NoteRecord {
  return {
    id,
    bookId: 'book-1',
    type: 'margin',
    body,
    category,
    anchor: { kind: 'chapter', chapterId },
    regionBox: null,
    cropImageUrl: null,
    anchorStatus: 'anchored',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const sampleNotes: readonly NoteRecord[] = [
  makeQuoteNote(
    'q-later',
    6,
    'disagree',
    '复习总能提升理解',
    '这个论断忽略了理解前提。',
    10,
  ),
  makeQuoteNote(
    'q-first',
    4,
    'question',
    '提取难度越大效果越好',
    '难度上限在哪里？',
    2,
  ),
  makeQuoteNote('thought-1', 5, 'thought', '一段引文', '普通想法不应被纳入。'),
  makeQuoteNote('conn-1', 5, 'connection', '另一段引文', '联想不应被纳入。'),
  makeQuoteNote('null-1', 5, null, '无分类', '不应被纳入。'),
  makeQuoteNote('other-ch', 10, 'question', '下章引文', '不属于本章。'),
  makeChapterNote(
    'ch-q',
    'ch-1',
    'question',
    '本章整体框架与上一章有什么联系？',
  ),
  makeChapterNote('other-ch-q', 'ch-2', 'disagree', '其他章的反对批注。'),
  {
    id: 'book-q',
    bookId: 'book-1',
    type: 'margin',
    body: '全书范围疑问',
    category: 'question',
    anchor: { kind: 'book' },
    regionBox: null,
    cropImageUrl: null,
    anchorStatus: 'anchored',
    createdAt: timestamp,
    updatedAt: timestamp,
  },
];

describe('ChapterQuestionsCallout helpers', () => {
  it('selects only question and disagree notes belonging to the current chapter, ordered by page then chapter notes', () => {
    const selected = selectChapterQuestionNotes(sampleNotes, chapter);
    expect(selected.map((note) => note.id)).toEqual([
      'q-first',
      'q-later',
      'ch-q',
    ]);
  });

  it('builds a markdown draft with page numbers, quotes, and full annotation bodies without truncation', () => {
    const selected = selectChapterQuestionNotes(sampleNotes, chapter);
    const draft = buildChapterQuestionsDraft(chapter.title, selected);
    expect(draft).toContain(
      '我在阅读本章（《主动提取与记忆曲线》）时记下了以下疑问与不同看法，想结合原文一起探讨：',
    );
    expect(draft).toContain(
      '1. [疑问 · PDF 第 4 页] 「提取难度越大效果越好」—— 我的批注：难度上限在哪里？',
    );
    expect(draft).toContain(
      '2. [反对 · PDF 第 6 页] 「复习总能提升理解」—— 我的批注：这个论断忽略了理解前提。',
    );
    expect(draft).toContain(
      '3. [疑问] 我的批注：本章整体框架与上一章有什么联系？',
    );
    expect(draft).not.toContain('普通想法不应被纳入');
    expect(draft).not.toContain('联想不应被纳入');
  });

  it('truncates card summary text to 60 characters with ellipsis when longer', () => {
    const short = '简短批注';
    expect(truncateNoteSummary(short)).toBe(short);
    const long = '一'.repeat(70);
    const summary = truncateNoteSummary(long);
    expect(summary).toHaveLength(61);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('merges prefill draft by appending on a new line when existing draft is non-empty and different', () => {
    expect(mergePrefillDraft('', '新草稿')).toBe('新草稿');
    expect(mergePrefillDraft('已有手写内容', '新草稿')).toBe(
      '已有手写内容\n\n新草稿',
    );
    expect(mergePrefillDraft('相同内容', '相同内容')).toBe('相同内容');
    expect(mergePrefillDraft('已有内容', '   ')).toBe('已有内容');
  });
});

describe('ChapterQuestionsCallout rendering', () => {
  it('renders only in cognitive mode when matching notes exist', () => {
    const cognitiveHtml = renderToStaticMarkup(
      createElement(ChapterQuestionsCallout, {
        endingChapter: chapter,
        readingMode: 'cognitive',
        notes: sampleNotes,
        isOffline: false,
      }),
    );
    expect(cognitiveHtml).toContain('本章留有 3 条疑问 / 存疑批注');
    expect(cognitiveHtml).toContain('疑问');
    expect(cognitiveHtml).toContain('反对');
    expect(cognitiveHtml).toContain('PDF 第 4 页');
    expect(cognitiveHtml).toContain('一键带入对话探讨');
    expect(cognitiveHtml).not.toContain('离线模式下暂不可开启对话');

    const reflectiveHtml = renderToStaticMarkup(
      createElement(ChapterQuestionsCallout, {
        endingChapter: chapter,
        readingMode: 'reflective',
        notes: sampleNotes,
        isOffline: false,
      }),
    );
    expect(reflectiveHtml).toBe('');

    const emptyHtml = renderToStaticMarkup(
      createElement(ChapterQuestionsCallout, {
        endingChapter: chapter,
        readingMode: 'cognitive',
        notes: sampleNotes.filter((n) => n.category === 'thought'),
        isOffline: false,
      }),
    );
    expect(emptyHtml).toBe('');
  });

  it('disables the button and explains offline mode when offline', () => {
    const html = renderToStaticMarkup(
      createElement(ChapterQuestionsCallout, {
        endingChapter: chapter,
        readingMode: 'cognitive',
        notes: sampleNotes,
        isOffline: true,
      }),
    );
    expect(html).toContain('disabled=""');
    expect(html).toContain('离线模式下暂不可开启对话');
  });

  it('dispatches only prefillDraft with zero fetch calls and no-ops when offline', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const show = vi.fn();
    try {
      const selected = selectChapterQuestionNotes(sampleNotes, chapter);
      const expectedDraft = buildChapterQuestionsDraft(chapter.title, selected);
      expect(
        triggerChapterQuestionsPrefill(chapter, selected, true, show),
      ).toBe(false);
      expect(show).not.toHaveBeenCalled();

      expect(
        triggerChapterQuestionsPrefill(chapter, selected, false, show),
      ).toBe(true);
      expect(show).toHaveBeenCalledTimes(1);
      expect(show).toHaveBeenCalledWith({
        kind: 'free_chat',
        prefillDraft: expectedDraft,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
