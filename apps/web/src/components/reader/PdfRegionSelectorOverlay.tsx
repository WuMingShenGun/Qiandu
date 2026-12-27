import { useState, useRef, type PointerEvent } from 'react';
import {
  croppedViewportPointToOriginalNormalized,
  originalNormalizedRectToCroppedStagePx,
  type NormalizedRegionBox,
} from '@qiandu/shared';
import { RegionActions } from './RegionActions.tsx';
import type { PdfPageCanvasProps } from './PdfPageCanvas.tsx';
import type { usePdfPageCanvasController } from './usePdfPageCanvasController.ts';

type View = Pick<
  ReturnType<typeof usePdfPageCanvasController>,
  | 'stageWidth'
  | 'stageHeight'
  | 'cropOffsetLeft'
  | 'cropOffsetTop'
  | 'clipWidth'
  | 'clipHeight'
>;
type Page = Pick<
  PdfPageCanvasProps,
  | 'notes'
  | 'regionTool'
  | 'bookId'
  | 'physicalPage'
  | 'onSelectNote'
  | 'activeNoteId'
>;

export function PdfRegionSelectorOverlay({
  page,
  view,
}: {
  page: Page;
  view: View;
}) {
  const {
    clipWidth: width,
    clipHeight: height,
    cropOffsetLeft: left,
    cropOffsetTop: top,
    stageWidth,
    stageHeight,
  } = view;
  // Match the actual rounded clip edges at each zoom level.
  const margins = {
    left: left / stageWidth,
    top: top / stageHeight,
    right: (stageWidth - left - width) / stageWidth,
    bottom: (stageHeight - top - height) / stageHeight,
  };
  const rect = (box: NormalizedRegionBox) =>
    originalNormalizedRectToCroppedStagePx(box, { width, height }, margins);
  const { regionTool: tool, physicalPage } = page;
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [box, setBox] = useState<NormalizedRegionBox | null>(null);
  const [done, setDone] = useState(false);
  const [small, setSmall] = useState(false);
  const active = tool?.page === physicalPage;
  function point(e: PointerEvent<HTMLDivElement>) {
    const bounds = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(bounds.width, e.clientX - bounds.left));
    const y = Math.max(0, Math.min(bounds.height, e.clientY - bounds.top));
    return croppedViewportPointToOriginalNormalized({ x, y }, bounds, margins);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || start.id !== e.pointerId) return;
    const { x, y } = point(e);
    const next = {
      x: Math.min(x, start.x),
      y: Math.min(y, start.y),
      w: Math.abs(x - start.x),
      h: Math.abs(y - start.y),
    };
    setBox(next);
    return next;
  }
  if (!tool && !page.notes?.some((note) => note.anchor.kind === 'region'))
    return null;
  return (
    <div
      style={{ width, height, left, top }}
      className="pointer-events-none absolute z-[5]"
    >
      {page.notes?.map((note) => {
        if (
          note.anchor.kind !== 'region' ||
          note.anchor.physicalPage !== physicalPage
        )
          return null;
        return (
          <div
            key={note.id}
            data-region-note={note.id}
            style={rect(note.anchor.regionBox)}
            className="absolute border-2 border-dashed border-[var(--qiandu-accent)] aria-current:bg-[var(--qiandu-tint)]/40"
            aria-current={note.id === page.activeNoteId}
          >
            {!tool && (
              <button
                type="button"
                aria-label="打开附图批注"
                className="pointer-events-auto absolute -top-1 -left-1 size-3 rounded-full bg-[var(--qiandu-accent)]"
                onClick={(e) => {
                  e.stopPropagation();
                  page.onSelectNote?.(note.id);
                }}
              />
            )}
          </div>
        );
      })}
      {tool && (
        <div
          aria-label="框选读图"
          className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none select-none"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, ...point(e) };
            setDone(false);
            setBox(null);
            setSmall(false);
            tool.start(physicalPage);
          }}
          onPointerMove={move}
          onPointerCancel={() => {
            drag.current = null;
            setBox(null);
          }}
          onPointerUp={(e) => {
            const next = move(e);
            if (!next) return;
            drag.current = null;
            if (next.w < 0.01 || next.h < 0.01) {
              setSmall(true);
              setBox(null);
              return;
            }
            setDone(true);
          }}
        >
          {active && small && (
            <span
              role="status"
              className="absolute top-3 left-3 rounded bg-[var(--qiandu-paper)] p-2 text-sm"
            >
              选区太小，请重新框选
            </span>
          )}
          {active && box && (
            <div
              className="absolute border-2 border-[var(--qiandu-accent)] bg-[var(--qiandu-accent)]/20"
              style={rect(box)}
            />
          )}
        </div>
      )}
      {active && box && done && (
        <RegionActions
          tool={tool}
          bookId={page.bookId}
          anchor={{ kind: 'region', physicalPage, regionBox: box }}
        />
      )}
    </div>
  );
}
