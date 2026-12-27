import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { useSentenceTaps } from './mobile/MobileActionDock.tsx';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { projectReflowMarks } from './reflow-anchors.ts';
import type {
  BookFileFormat,
  PageBlocksEntry,
  PreSplitSentence,
  SemanticBlock,
} from '@qiandu/shared';
import { ReflowBlock, PageStart } from './ReflowBlock.tsx';

type ReflowReaderProps = Parameters<typeof projectReflowMarks>[0] & {
  onSelectNote?: (id: string) => void;
  pages: readonly PageBlocksEntry[];
  fileFormat?: BookFileFormat;
  zoom?: number;
  resolveAssetUrl?: (logicalKey: string) => string | null;
  resolveFootnoteText?: (logicalKey: string) => string | null;
  activeTtsSentenceId?: string | null;
  onSentenceDoubleTap?: (
    block: SemanticBlock,
    sentence: PreSplitSentence,
  ) => void;
};
export function ReflowReaderSurface({
  pages,
  zoom = 1,
  jump,
  notesByPage,
  nativeLayers,
  ocrLayers,
  ...options
}: ReflowReaderProps) {
  const { isMobileLayout, isCoarseTouch } = useResponsiveLayout();
  const { onPointerUp, ...gestures } = useSentenceTaps();
  const touch = isMobileLayout || isCoarseTouch;
  const root = useRef<HTMLElement>(null);
  const marks = useMemo(
    () =>
      projectReflowMarks({ pages, jump, notesByPage, nativeLayers, ocrLayers }),
    [pages, jump, notesByPage, nativeLayers, ocrLayers],
  );
  const applied = useRef<typeof jump>(undefined);
  useLayoutEffect(() => {
    if (!jump || !root.current || applied.current === jump) return;
    const anchor = root.current.querySelector<HTMLElement>(
      '[data-page-start="' + jump.targetPage + '"]',
    );
    const targets = Array.from(
      root.current.querySelectorAll<HTMLElement>('[data-reflow-target]'),
    );
    const target = targets[0] ?? anchor;
    if (!target) return;
    applied.current = jump;
    target.scrollIntoView({ block: 'center' });
    if (!targets.length) {
      const first = root.current.querySelector<HTMLElement>(
        '[data-reflow-piece][data-physical-page="' + jump.targetPage + '"]',
      );
      targets.push(first ?? target);
    }
    for (const el of targets) el.dataset.sourcePulse = 'range';
    const clear = () => {
      for (const el of targets) delete el.dataset.sourcePulse;
    };
    const timer = window.setTimeout(clear, 2500);
    return () => {
      window.clearTimeout(timer);
      clear();
      applied.current = undefined;
    };
  }, [jump, pages]);
  return (
    <article
      {...(touch ? gestures : {})}
      ref={root}
      data-reflow-reader="true"
      className="mx-auto px-6 pt-20 pb-[60vh] font-serif break-words"
      style={{
        fontSize: 'calc(var(--qiandu-reader-font-size, 19px) * ' + zoom + ')',
        lineHeight: 'var(--qiandu-reader-leading, 1.95)',
        maxWidth: 'var(--qiandu-reader-width, 42em)',
      }}
    >
      {pages.map((page) => (
        <section key={page.physicalPage} data-reflow-owner={page.physicalPage}>
          {!page.skippedHeadEndOffset && <PageStart page={page.physicalPage} />}
          {page.blocks.map((block) => (
            <ReflowBlock
              key={block.blockId}
              block={block}
              layer={page.layerType}
              marks={marks.filter(
                (m) =>
                  m.ownerPage === page.physicalPage &&
                  m.blockId === block.blockId,
              )}
              onSentenceUp={touch ? onPointerUp : undefined}
              {...options}
            />
          ))}
        </section>
      ))}
    </article>
  );
}
