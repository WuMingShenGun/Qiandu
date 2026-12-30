import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { useSentenceTaps } from './mobile/MobileActionDock.tsx';
import {
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  ClusterTrackContext,
  type ClusterTracks,
} from './OuterClusterTrack.tsx';
import { ActiveBeatTrack } from './companion/ActiveBeatTrack.tsx';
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
  activeBeatSpan: suppliedBeat,
  notesByPage,
  nativeLayers,
  ocrLayers,
  ...options
}: ReflowReaderProps) {
  const { isMobileLayout, isCoarseTouch } = useResponsiveLayout();
  const { onPointerUp, ...gestures } = useSentenceTaps();
  const touch = isMobileLayout || isCoarseTouch;
  const root = useRef<HTMLElement>(null);
  const tracks = useContext(ClusterTrackContext);
  const activeBeatSpan = suppliedBeat ?? tracks?.beat;
  const marks = useMemo(
    () =>
      projectReflowMarks({
        pages,
        jump,
        notesByPage,
        nativeLayers,
        ocrLayers,
        activeBeatSpan,
      }),
    [pages, jump, notesByPage, nativeLayers, ocrLayers, activeBeatSpan],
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
    const firstLine = jump.anchor && target.hasAttribute('data-beat-start');
    target.scrollIntoView({ block: firstLine ? 'start' : 'center' });
    if (firstLine) targets.splice(1);
    if (!targets.length) {
      const first = root.current.querySelector<HTMLElement>(
        '[data-reflow-piece][data-physical-page="' + jump.targetPage + '"]',
      );
      targets.push(first ?? target);
    }
    for (const el of targets)
      el.dataset.sourcePulse = firstLine ? 'first-line' : 'range';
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
      {tracks?.beat && !isMobileLayout && (
        <ReflowBeatTrack root={root} tracks={tracks} marks={marks} />
      )}
    </article>
  );
}

function ReflowBeatTrack({
  root,
  tracks,
  marks,
}: {
  root: RefObject<HTMLElement | null>;
  tracks: ClusterTracks;
  marks: ReturnType<typeof projectReflowMarks>;
}) {
  const origin = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<{
    top: number;
    height: number;
    starts: boolean;
    ends: boolean;
  }>();
  useLayoutEffect(() => {
    const article = root.current;
    const track = origin.current;
    if (!article || !track) return;
    const measure = () => {
      const pieces = article.querySelectorAll('[data-active-beat-reflow]');
      const first = pieces[0];
      const last = pieces[pieces.length - 1];
      if (!first || !last) return setBounds(undefined);
      const top = first.getBoundingClientRect().top;
      setBounds({
        top: top - track.getBoundingClientRect().top,
        height: last.getBoundingClientRect().bottom - top,
        starts: first.hasAttribute('data-beat-start'),
        ends: last.hasAttribute('data-beat-end'),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(article);
    return () => observer.disconnect();
  }, [root, marks]);
  const range = tracks.ranges[0];
  return (
    <div ref={origin} className="relative -mr-16 h-0">
      {bounds && tracks.beat && range && (
        <ActiveBeatTrack
          span={tracks.beat}
          starts={bounds.starts}
          ends={bounds.ends}
          disabled={tracks.fading}
          onJump={() => tracks.select(range)}
          style={{ top: bounds.top, height: bounds.height }}
        />
      )}
    </div>
  );
}
