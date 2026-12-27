import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { useLayoutEffect, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useDialogueDrawer } from './DialogueDrawerProvider.tsx';
import { SharedDialoguePanel } from './SharedDialoguePanel.tsx';

interface Props {
  open: boolean;
  bookId?: string;
  onSaved: (id: string) => void;
  width: number;
  resize: (size: number) => void;
}

export function SharedDialogueDrawer({
  open,
  bookId,
  onSaved,
  width,
  resize,
}: Props) {
  return (
    <DrawerFrame open={open} width={width} resize={resize}>
      <SharedDialoguePanel
        bookId={bookId}
        onSaved={onSaved}
        showFontSizeControls
      />
    </DrawerFrame>
  );
}

function DrawerFrame({
  open,
  width,
  resize,
  children,
}: Pick<Props, 'open' | 'width' | 'resize'> & { children: ReactNode }) {
  const { close } = useDialogueDrawer();
  const { isMobileLayout: narrow } = useResponsiveLayout();
  const clamp = (size: number) =>
    resize(
      Math.max(320, Math.min(640, Math.round(window.innerWidth * 0.55), size)),
    );
  useLayoutEffect(() => {
    const adjust = () => {
      if (!narrow) clamp(width);
    };
    adjust();
    window.addEventListener('resize', adjust);
    return () => window.removeEventListener('resize', adjust);
  });
  return (
    <Dialog.Root
      modal={narrow}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
    >
      <Dialog.Portal>
        {narrow && (
          <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-[59] bg-black/25" />
        )}
        <Dialog.Content
          data-dialogue-drawer="true"
          data-dialogue-host="drawer"
          data-qiandu-font-scope="sidebar"
          aria-describedby={undefined}
          className="qiandu-drawer-right fixed inset-y-0 right-0 z-[60] flex h-dvh flex-col border-l border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl outline-none"
          style={{ width: narrow ? '100vw' : width }}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (document.querySelector('[data-dialogue-surface]'))
              event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.target as HTMLElement).focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <Dialog.Title className="sr-only">AI 对话</Dialog.Title>
          {!narrow && (
            <div
              role="separator"
              tabIndex={0}
              aria-label="调整对话宽度"
              aria-orientation="vertical"
              aria-valuenow={width}
              aria-valuemin={320}
              aria-valuemax={640}
              className="absolute inset-y-0 -left-1 w-2 cursor-col-resize touch-none hover:bg-[var(--qiandu-accent)]/30"
              onPointerDown={(event) =>
                event.currentTarget.setPointerCapture(event.pointerId)
              }
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  clamp(innerWidth - event.clientX);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  event.stopPropagation();
                  clamp(width + (event.key === 'ArrowLeft' ? 20 : -20));
                }
              }}
            />
          )}
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
