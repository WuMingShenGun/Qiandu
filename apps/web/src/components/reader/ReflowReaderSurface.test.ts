import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PageBlocksEntry } from '@qiandu/shared';
import { computeReflowBlockWindow } from './useReflowPageBlocks.ts';
import { ReflowReaderSurface } from './ReflowReaderSurface.tsx';
const malicious = '<img src=x onerror=alert(1)>';
const pieces = [
  {
    physicalPage: 10,
    renderedStart: 0,
    renderedEnd: 4,
    rawStartOffset: 0,
    rawEndOffset: 4,
  },
  {
    physicalPage: 11,
    renderedStart: 4,
    renderedEnd: 4 + malicious.length,
    rawStartOffset: 0,
    rawEndOffset: malicious.length,
  },
];
const sentences = pieces.map((piece) => ({
  ...piece,
  sentenceId: 'sentence-' + piece.physicalPage,
}));
const page: PageBlocksEntry = {
  physicalPage: 10,
  layerType: 'native',
  hasVisualFigures: false,
  hasStitchedNextPrefix: true,
  skippedHeadEndOffset: 0,
  blocks: [
    {
      kind: 'paragraph',
      blockId: 'a',
      text: 'tail' + malicious,
      pieces,
      sentences,
    },
  ],
};
const pages = [
  page,
  {
    ...page,
    physicalPage: 11,
    skippedHeadEndOffset: malicious.length,
    hasStitchedNextPrefix: false,
    blocks: [],
  },
];
it('loads the previous stitched tail and three pages ahead', () => {
  expect(computeReflowBlockWindow(11, 50)).toEqual({
    fromPage: 10,
    toPage: 14,
  });
  expect(computeReflowBlockWindow(1, 2)).toEqual({ fromPage: 1, toPage: 2 });
});
it('places a zero-height page anchor at the exact stitched boundary', () => {
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, { pages }),
  );
  expect(html).toContain('data-page-start="11" data-raw-offset="0"');
  expect(html).toContain(
    'data-sentence-id="sentence-10" data-physical-page="10"',
  );
  expect(html).toContain(
    'data-sentence-id="sentence-11" data-physical-page="11"',
  );
  expect(html.indexOf('tail')).toBeLessThan(
    html.indexOf('data-page-start="11"'),
  );
  expect(html.indexOf('data-page-start="11"')).toBeLessThan(
    html.indexOf('&lt;img'),
  );
});
it('renders untrusted text escaped with React controlled elements', () => {
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, { pages }),
  );
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('dangerouslySetInnerHTML');
});

it('renders EPUB figure images and footnote popover buttons at exact renderedOffset while preserving sentence anchors', () => {
  const text = '正文讨论反馈机制[1]及其稳定性。';
  const epubPages: PageBlocksEntry[] = [
    {
      physicalPage: 1,
      layerType: 'native',
      hasVisualFigures: true,
      hasStitchedNextPrefix: false,
      skippedHeadEndOffset: 0,
      blocks: [
        {
          kind: 'paragraph',
          blockId: 'ep1',
          text,
          pieces: [
            {
              physicalPage: 1,
              renderedStart: 0,
              renderedEnd: text.length,
              rawStartOffset: 0,
              rawEndOffset: text.length,
            },
          ],
          sentences: [
            {
              sentenceId: 'ep1-s0',
              physicalPage: 1,
              renderedStart: 0,
              renderedEnd: text.length,
            },
          ],
          footnoteRefs: [
            {
              logicalKey: 's1#fn1',
              renderedOffset: 8,
              label: '[1]',
            },
          ],
        },
        {
          kind: 'figure',
          blockId: 'ep2',
          assetLogicalKey: 'OEBPS/images/fig.png',
          physicalPage: 1,
          regionBox: null,
          caption: '图 1 反馈回路',
        },
      ],
    },
  ];
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, {
      pages: epubPages,
      fileFormat: 'epub',
      resolveAssetUrl: (key) =>
        key === 'OEBPS/images/fig.png'
          ? '/v1/books/b1/media-assets/a1/file'
          : null,
      resolveFootnoteText: (key) => (key === 's1#fn1' ? '脚注内容' : null),
    }),
  );
  expect(html).toContain('data-sentence-id="ep1-s0"');
  expect(html).toContain('aria-label="脚注 [1]"');
  expect(html).toContain(
    '<img loading="lazy" src="/v1/books/b1/media-assets/a1/file" alt="图 1 反馈回路"/>',
  );
  expect(html).toContain('<figcaption');
  expect(html).not.toContain('dangerouslySetInnerHTML');
});

it('highlights the active TTS sentence span when activeTtsSentenceId is provided', () => {
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, {
      pages,
      activeTtsSentenceId: 'sentence-10',
    }),
  );
  expect(html).toContain('data-sentence-id="sentence-10"');
  expect(html).toContain('data-tts-active="true"');
  expect(html).toContain('bg-[var(--qiandu-accent)]/15');
  expect(html).not.toContain(
    'data-sentence-id="sentence-11" data-physical-page="11" data-rendered-start="4" data-rendered-end="35" data-tts-active="true"',
  );
});
