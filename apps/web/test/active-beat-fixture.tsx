import { DialogueDrawerProvider } from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import { ZenPdfReaderView } from '../src/components/reader/ZenPdfReaderView.tsx';
import { useResponsiveShell } from '../src/lib/use-responsive-layout.ts';

export function ActiveBeatFixture({ bookId }: { bookId: string }) {
  useResponsiveShell();
  return (
    <DialogueDrawerProvider bookId={bookId} offline={false}>
      <ZenPdfReaderView bookId={bookId} isOffline={false} />
    </DialogueDrawerProvider>
  );
}
