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
  activeTtsSentenceId?: string | null;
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
    activeTtsSentenceId,
  }: BlockProps,
  { text, pieces, sentences = [] }: TextRun,
  itemIndex?: number,
) {
  const footnotes =
    itemIndex === undefined &&
    (block.kind === 'paragraph' || block.kind === 'blockquote')
      ? (block.footnoteRefs ?? [])
      : [];
  const ranges = marks.filter((m) => m.itemIndex === itemIndex);
  const cuts = new Set([0, text.length]);
  for (const range of [...pieces, ...sentences, ...ranges]) {
    cuts.add(range.renderedStart);
    cuts.add(range.renderedEnd);
  }
  for (const ref of footnotes) {
    if (ref.renderedOffset >= 0 && ref.renderedOffset <= text.length) {
      cuts.add(ref.renderedOffset);
    }
  }
  const offsets = [...cuts].sort((a, b) => a - b);
  const content: ReactNode[] = [];
  let sentenceIndex = 0,
    pieceIndex = 0;
  let children: ReactNode[] = [];
  const renderedFootnoteKeys = new Set<string>();
  const pushFootnotesAt = (target: ReactNode[], pos: number) => {
    for (const ref of footnotes) {
      const uniqueKey = `${ref.logicalKey}@${ref.renderedOffset}`;
      if (ref.renderedOffset === pos && !renderedFootnoteKeys.has(uniqueKey)) {
        renderedFootnoteKeys.add(uniqueKey);
        target.push(
          <FootnotePreviewPopover
            key={`fn-${uniqueKey}`}
            logicalKey={ref.logicalKey}
            label={ref.label}
            text={resolveFootnoteText?.(ref.logicalKey) ?? null}
          />,
        );
      }
    }
  };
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
    pushFootnotesAt(run, start);
    const value = text.slice(start, end);
    const active = ranges.filter(
      (m) => m.renderedStart <= start && start < m.renderedEnd,
    );
    const noteId = active.find((m) => m.noteId)?.noteId;
    const pulse = active.some((m) => !m.noteId && !m.beat);
    const beat = active.find((m) => m.beat);
    run.push(
      !piece || piece.renderedStart > start ? (
        <Fragment key={`txt-${start}`}>{value}</Fragment>
      ) : (
        <span
          key={`piece-${start}`}
          data-reflow-piece={start}
          data-physical-page={piece.physicalPage}
          data-raw-offset={piece.rawStartOffset + start - piece.renderedStart}
          data-layer-type={layer}
          data-highlight-note-id={noteId}
          data-reflow-target={pulse || undefined}
          data-active-beat-reflow={beat ? 'true' : undefined}
          data-beat-start={
            (beat?.beat?.start && start === beat.renderedStart) || undefined
          }
          data-beat-end={
            (beat?.beat?.end && end === beat.renderedEnd) || undefined
          }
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
      const isTtsActive =
        activeTtsSentenceId !== undefined &&
        activeTtsSentenceId !== null &&
        sentence.sentenceId === activeTtsSentenceId;
      content.push(
        <span
          key={sentence.sentenceId}
          data-sentence-id={sentence.sentenceId}
          data-physical-page={sentence.physicalPage}
          data-rendered-start={sentence.renderedStart}
          data-rendered-end={sentence.renderedEnd}
          data-tts-active={isTtsActive ? 'true' : undefined}
          className={
            isTtsActive
              ? 'rounded-sm bg-[var(--qiandu-accent)]/15 ring-1 ring-[var(--qiandu-accent)]/40'
              : undefined
          }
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
          {children}
        </span>,
      );
      children = [];
      sentenceIndex++;
    }
  }
  pushFootnotesAt(content, text.length);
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
