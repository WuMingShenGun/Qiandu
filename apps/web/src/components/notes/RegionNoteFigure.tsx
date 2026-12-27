import { useState } from 'react';
import type { NormalizedRegionBox, NoteRecord } from '@qiandu/shared';

export function RegionNoteFigure({
  note,
  onJumpToPage,
}: {
  note: NoteRecord;
  onJumpToPage?: (physicalPage: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const regionBox: NormalizedRegionBox | null = note.regionBox ?? null;
  if (!note.cropImageUrl || !regionBox) return null;
  const page = note.regionBox
    ? note.anchor.kind === 'region'
      ? note.anchor.physicalPage
      : null
    : null;
  return (
    <div className="my-2">
      <button
        type="button"
        className="block overflow-hidden rounded-md border border-[var(--qiandu-border)]"
        aria-label="放大附图"
        onClick={() => setOpen(true)}
      >
        <img
          src={note.cropImageUrl}
          alt="批注附图"
          className="max-h-32 max-w-full object-contain"
        />
      </button>
      {page !== null && onJumpToPage && (
        <button
          type="button"
          className="mt-1 text-xs text-[var(--qiandu-muted)] underline"
          onClick={() => onJumpToPage(page)}
        >
          跳转到 PDF 第 {page} 页
        </button>
      )}
      {open && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-6"
          role="dialog"
          aria-modal="true"
          aria-label="附图预览"
          onClick={() => setOpen(false)}
        >
          <img
            src={note.cropImageUrl}
            alt="批注附图原图"
            className="max-h-full max-w-full rounded bg-white object-contain"
          />
          <button
            type="button"
            className="absolute right-5 top-5 rounded bg-white px-3 py-2 text-black"
            onClick={() => setOpen(false)}
          >
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
