import { AlertTriangle } from 'lucide-react';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { BookPageLayer } from '@qiandu/shared';
import {
  computeNoteHighlightRects,
  type StageHighlightRect,
} from './reader-highlight-rects.ts';
import type { RelocatedNote } from './reader-note-relocation.ts';

export interface MeasuredNoteHighlight {
  readonly noteId: string;
  readonly rects: readonly StageHighlightRect[];
  readonly verticalFraction: number;
}

interface PdfPageNoteOverlayProps {
  readonly relocatedNotes: readonly RelocatedNote[];
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly textLayerRef: RefObject<HTMLDivElement | null>;
  readonly nativeLayer?: BookPageLayer;
  readonly ocrLayer?: BookPageLayer;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly renderRevision: string;
  readonly activeNoteId?: string | null;
  readonly onSelectNote?: (noteId: string) => void;
  readonly onMeasuredHighlights?: (
    measured: readonly MeasuredNoteHighlight[],
  ) => void;
}

function computeReanchorTopPercent(
  relocated: RelocatedNote,
  nativeLayer?: BookPageLayer,
  ocrLayer?: BookPageLayer,
): number {
  if (relocated.note.anchor.kind !== 'quote') {
    return 10;
  }
  const layerLen =
    relocated.canonicalText.length ||
    (relocated.note.anchor.layerType === 'native'
      ? nativeLayer?.canonicalText.length
      : ocrLayer?.canonicalText.length) ||
    100;
  const ratio = relocated.note.anchor.startOffset / Math.max(1, layerLen);
  return Math.min(88, Math.max(6, Math.round(ratio * 1000) / 10));
}

/**
 * Renders:
 * 1. Monochrome single-opacity highlight layer for all anchored notes
 *    (overlapping highlights share one opacity container so they NEVER darken).
 * 2. Dashed placeholder markers for needs_reanchor notes (NEVER solid highlight at stale offsets).
 */
export function PdfPageNoteOverlay({
  relocatedNotes,
  stageRef,
  textLayerRef,
  nativeLayer,
  ocrLayer,
  stageWidth,
  stageHeight,
  renderRevision,
  activeNoteId,
  onSelectNote,
  onMeasuredHighlights,
}: PdfPageNoteOverlayProps) {
  const [measured, setMeasured] = useState<readonly MeasuredNoteHighlight[]>(
    [],
  );

  const anchoredNotes = useMemo(
    () =>
      relocatedNotes.filter((item) => item.relocation.status === 'anchored'),
    [relocatedNotes],
  );

  useEffect(() => {
    if (anchoredNotes.length === 0 || stageWidth <= 0 || stageHeight <= 0) {
      onMeasuredHighlights?.([]);
      return;
    }

    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const stageEl = stageRef.current;
      const textLayerEl = textLayerRef.current;
      const next: MeasuredNoteHighlight[] = anchoredNotes.map((relocated) => {
        const rects = computeNoteHighlightRects({
          relocated,
          stageEl,
          textLayerEl,
          nativeLayer,
          ocrLayer,
          stageWidth,
          stageHeight,
        });
        const firstTop = rects[0]?.top;
        const verticalFraction =
          firstTop !== undefined
            ? Math.min(
                0.98,
                Math.max(0.02, firstTop / Math.max(1, stageHeight)),
              )
            : Math.min(
                0.98,
                Math.max(
                  0.02,
                  relocated.relocation.startOffset /
                    Math.max(1, relocated.canonicalText.length),
                ),
              );
        return {
          noteId: relocated.note.id,
          rects,
          verticalFraction,
        };
      });
      setMeasured(next);
      onMeasuredHighlights?.(next);
    };

    const rafId = window.requestAnimationFrame(measure);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [
    anchoredNotes,
    nativeLayer,
    ocrLayer,
    onMeasuredHighlights,
    renderRevision,
    stageHeight,
    stageRef,
    stageWidth,
    textLayerRef,
  ]);

  const anchoredIds = useMemo(
    () => new Set(anchoredNotes.map((item) => item.note.id)),
    [anchoredNotes],
  );
  const displayedMeasured = useMemo(
    () =>
      anchoredNotes.length === 0
        ? []
        : measured.filter((entry) => anchoredIds.has(entry.noteId)),
    [anchoredIds, anchoredNotes.length, measured],
  );

  const needsReanchor = relocatedNotes.filter(
    (item) => item.relocation.status === 'needs_reanchor',
  );
  const activeMeasured = activeNoteId
    ? displayedMeasured.find((item) => item.noteId === activeNoteId)
    : undefined;

  return (
    <>
      {/* Single unified opacity container: opaque child rects NEVER stack/darken on overlap */}
      <div
        data-highlight-layer="true"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-[1] isolate opacity-[0.38]"
      >
        {displayedMeasured.map((entry) =>
          entry.rects.map((rect, idx) => (
            <div
              key={`${entry.noteId}:${idx}`}
              data-highlight-note-id={entry.noteId}
              style={{
                left: `${rect.left}px`,
                top: `${rect.top}px`,
                width: `${rect.width}px`,
                height: `${rect.height}px`,
                backgroundColor: 'var(--qiandu-highlight-solid)',
              }}
              className="absolute rounded-[2px]"
            />
          )),
        )}
      </div>

      {/* Subtle focus underline for the active highlight without altering highlight opacity */}
      {activeMeasured && activeMeasured.rects.length > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[1]"
        >
          {activeMeasured.rects.map((rect, idx) => (
            <div
              key={`active:${activeMeasured.noteId}:${idx}`}
              style={{
                left: `${rect.left}px`,
                top: `${rect.top + rect.height - 2}px`,
                width: `${rect.width}px`,
                height: '2px',
                backgroundColor: 'var(--qiandu-accent)',
              }}
              className="absolute rounded-full opacity-80"
            />
          ))}
        </div>
      )}

      {/* Dashed placeholders for needs_reanchor notes (NEVER draw solid highlight at stale offsets) */}
      {needsReanchor.length > 0 && (
        <div className="pointer-events-none absolute inset-0 z-[3]">
          {needsReanchor.map((item) => {
            const topPct = computeReanchorTopPercent(
              item,
              nativeLayer,
              ocrLayer,
            );
            const quotePreview =
              item.note.anchor.kind === 'quote'
                ? item.note.anchor.quote.slice(0, 26)
                : '';
            return (
              <button
                key={item.note.id}
                type="button"
                data-reanchor-placeholder={item.note.id}
                title="原文可能已变化，点击查看"
                aria-label={`原文可能已变化，点击查看：${quotePreview}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectNote?.(item.note.id);
                }}
                style={{ top: `${topPct}%` }}
                className="group pointer-events-auto absolute inset-x-4 flex items-center justify-between gap-2 rounded-md border border-dashed border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)]/85 px-2.5 py-1 text-left font-sans text-[11px] text-[var(--qiandu-warn-text)] shadow-sm transition hover:bg-[var(--qiandu-warn-bg)]"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <AlertTriangle
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    原文可能已变化，点击查看
                    {quotePreview ? `（“${quotePreview}…”）` : ''}
                  </span>
                </span>
                <span className="shrink-0 font-medium text-[var(--qiandu-accent)] group-hover:underline">
                  查看 / 重绑
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
