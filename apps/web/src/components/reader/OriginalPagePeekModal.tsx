import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import type { PDFDocumentProxy } from './pdfjs-runtime.ts';
export function OriginalPagePeekModal({
  pdfDocument,
  page,
  children,
}: {
  pdfDocument: PDFDocumentProxy;
  page: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false),
    canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let task: { cancel: () => void; promise: Promise<unknown> } | undefined;
    void pdfDocument
      .getPage(page)
      .then((pdfPage) => {
        if (cancelled) return;
        const viewport = pdfPage.getViewport({
          scale: Math.min(1.5, 780 / pdfPage.getViewport({ scale: 1 }).width),
        });
        const element = canvas.current;
        if (!element) return;
        element.width = viewport.width;
        element.height = viewport.height;
        task = pdfPage.render({ canvas: element, viewport });
        return task.promise;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [open, page, pdfDocument]);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>{children}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-4 z-50 m-auto max-h-[92vh] max-w-3xl overflow-auto rounded-2xl bg-[var(--qiandu-surface)] p-4 shadow-2xl"
        >
          <header className="flex items-center justify-between">
            <Dialog.Title className="font-semibold">
              原版 PDF · 第 {page} 页
            </Dialog.Title>
            <Dialog.Close asChild>
              <button aria-label="关闭">关闭</button>
            </Dialog.Close>
          </header>
          <canvas
            ref={canvas}
            className="mx-auto mt-4 max-h-[78vh] max-w-full object-contain"
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
