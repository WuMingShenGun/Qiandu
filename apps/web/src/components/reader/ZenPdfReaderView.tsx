import {
  useInitialProgress,
  type ZenPdfReaderViewProps,
} from './useCognitiveSession.ts';
import { ReaderWorkbench } from './ReaderWorkbench.tsx';
import {
  ReaderErrorFallback,
  ReaderLoadingState,
} from './ReaderStatusViews.tsx';
export type { ZenPdfReaderViewProps } from './useCognitiveSession.ts';
export function ZenPdfReaderView(props: ZenPdfReaderViewProps) {
  const initial = useInitialProgress(props);
  if (initial.failed)
    return (
      <ReaderErrorFallback message="未能读取阅读进度" onRetry={initial.retry} />
    );
  if (!initial.offline && !initial.progress) return <ReaderLoadingState />;
  return (
    <ReaderWorkbench
      key={String(initial.offline)}
      {...props}
      isOffline={initial.offline}
      initial={initial}
    />
  );
}
