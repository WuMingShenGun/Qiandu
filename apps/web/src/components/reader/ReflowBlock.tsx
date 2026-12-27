import { Fragment, type PointerEvent, type ReactNode } from 'react';
import type {
  SemanticBlock,
  SpanPiece,
  PreSplitSentence,
  TextLayerType,
} from '@qiandu/shared';

export function PageStart({ page }: { page: number }) {
  return (
    <span
      data-page-start={page}
      data-raw-offset="0"
      className="inline-block h-0 w-0 overflow-hidden"
    />
  );
}
import { FootnotePreviewPopover } from './FootnotePreviewPopover.tsx';
import type { ReflowMark } from './reflow-anchors.ts';
interface BlockProps {
  resolveFootnoteText?: (key: string) => string | null;
  marks?: readonly ReflowMark[];
  onSelectNote?: (id: string) => void;
  block: SemanticBlock;
  layer: TextLayerType;
  resolveAssetUrl?: (key: string) => string | null;
  onSentenceUp?: (event: PointerEvent<HTMLSpanElement>) => boolean;
  onSentenceDoubleTap?: (
    block: SemanticBlock,
    sentence: PreSplitSentence,
  ) => void;
}
interface TextRun {
  text: string;
  pieces: readonly SpanPiece[];
  sentences?: readonly PreSplitSentence[];
}

function renderRun(
  {
    block,
    layer,
    onSentenceUp,
    onSentenceDoubleTap,
    resolveFootnoteText,
    marks = [],
    onSelectNote,
  }: BlockProps,
  { text, pieces, sentences = [] }: TextRun,
  itemIndex?: number,
) {
  const ranges = marks.filter((m) => m.itemIndex === itemIndex);
  const cuts = new Set([0, text.length]);
  for (const range of [...pieces, ...sentences, ...ranges]) {
    cuts.add(range.renderedStart);
    cuts.add(range.renderedEnd);
  }
  const offsets = [...cuts].sort((a, b) => a - b);
  const content: ReactNode[] = [];
  let sentenceIndex = 0,
    pieceIndex = 0;
  let children: ReactNode[] = [];
  for (const [i, start] of offsets.entries()) {
    const end = offsets[i + 1];
    if (end === undefined) break;
    while (pieces[pieceIndex] && pieces[pieceIndex]!.renderedEnd <= start)
      pieceIndex++;
    const piece = pieces[pieceIndex];
    const sentence = sentences[sentenceIndex];
    const inSentence = sentence && start >= sentence.renderedStart;
    const run = inSentence ? children : content;
    if (
      piece?.renderedStart === start &&
      pieceIndex > 0 &&
      pieces[pieceIndex - 1]!.physicalPage !== piece.physicalPage
    ) {
      run.push(
        <PageStart
          key={'page' + piece.physicalPage}
          page={piece.physicalPage}
        />,
      );
    }
    const value = text.slice(start, end);
    const active = ranges.filter(
      (m) => m.renderedStart <= start && start < m.renderedEnd,
    );
    const noteId = active.find((m) => m.noteId)?.noteId;
    const pulse = active.some((m) => !m.noteId);
    run.push(
      !piece || piece.renderedStart > start ? (
        value
      ) : (
        <span
          key={start}
          data-reflow-piece={start}
          data-physical-page={piece.physicalPage}
          data-raw-offset={piece.rawStartOffset + start - piece.renderedStart}
          data-layer-type={layer}
          data-highlight-note-id={noteId}
          data-reflow-target={pulse || undefined}
          className={
            noteId
              ? 'cursor-pointer bg-[var(--qiandu-tint)] underline decoration-[var(--qiandu-accent)] underline-offset-4'
              : undefined
          }
          onClick={
            noteId
              ? () => {
                  if (window.getSelection()?.isCollapsed)
                    onSelectNote?.(noteId);
                }
              : undefined
          }
        >
          {value}
        </span>
      ),
    );
    if (inSentence && end === sentence.renderedEnd) {
      const footnotes =
        block.kind === 'paragraph' || block.kind === 'blockquote'
          ? (block.footnoteRefs ?? [])
          : [];
      let sentenceContent: ReactNode = children;
      const refs = footnotes.filter(
        (ref) =>
          ref.renderedOffset >= sentence.renderedStart &&
          ref.renderedOffset < sentence.renderedEnd,
      );
      if (refs.length)
        sentenceContent = (
          <>
            {children.map((child, index) => {
              const offset = sentence.renderedStart + index;
              const ref = footnotes.find(
                (item) => item.renderedOffset === offset,
              );
              return (
                <Fragment key={index}>
                  {child}
                  {ref && (
                    <FootnotePreviewPopover
                      logicalKey={ref.logicalKey}
                      label={ref.label}
                      text={resolveFootnoteText?.(ref.logicalKey) ?? null}
                    />
                  )}
                </Fragment>
              );
            })}
          </>
        );
      content.push(
        <span
          key={sentence.sentenceId}
          data-sentence-id={sentence.sentenceId}
          data-physical-page={sentence.physicalPage}
          data-rendered-start={sentence.renderedStart}
          data-rendered-end={sentence.renderedEnd}
          style={{ touchAction: 'manipulation' }}
          onPointerUp={
            onSentenceUp
              ? (event) => {
                  if (onSentenceUp(event))
                    onSentenceDoubleTap?.(block, sentence);
                }
              : undefined
          }
          onDoubleClick={
            onSentenceUp
              ? undefined
              : () => onSentenceDoubleTap?.(block, sentence)
          }
        >
          {sentenceContent}
        </span>,
      );

      children = [];
      sentenceIndex++;
    }
  }
  return (
    <span data-reflow-block={block.blockId} data-item-index={itemIndex}>
      {content}
    </span>
  );
}

export function ReflowBlock(props: BlockProps) {
  const { block, resolveAssetUrl } = props;
  switch (block.kind) {
    case 'heading': {
      const Tag = (['h1', 'h2', 'h3', 'h4'] as const)[block.level - 1]!;
      return (
        <Tag className="mt-8 mb-4 text-[1.3em] font-semibold">
          {renderRun(props, block)}
        </Tag>
      );
    }
    case 'paragraph':
      return <p className="mb-4">{renderRun(props, block)}</p>;
    case 'blockquote':
      return (
        <blockquote className="my-5 border-l-2 border-[var(--qiandu-accent)] pl-5">
          {renderRun(props, block)}
        </blockquote>
      );
    case 'code':
      return (
        <pre className="my-4 overflow-auto rounded-lg bg-[var(--qiandu-surface)] p-4 text-[.9em]">
          <code>{renderRun(props, block)}</code>
        </pre>
      );
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return (
        <Tag className="my-4 pl-6 list-[revert]">
          {block.items.map((item, i) => (
            <li key={i}>{renderRun(props, item, i)}</li>
          ))}
        </Tag>
      );
    }
    case 'figure': {
      const src =
        block.assetLogicalKey && resolveAssetUrl?.(block.assetLogicalKey);
      return (
        <figure className="my-5">
          {src && <img loading="lazy" src={src} alt={block.caption ?? ''} />}
          {block.caption && (
            <figcaption className="text-center text-sm">
              {block.caption}
            </figcaption>
          )}
        </figure>
      );
    }
    case 'table':
      return (
        <div className="my-5 overflow-auto">
          <table>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td
                      key={j}
                      className="border border-[var(--qiandu-border)] px-3 py-1"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'divider':
      return <hr className="my-8 border-[var(--qiandu-border)]" />;
  }
}
