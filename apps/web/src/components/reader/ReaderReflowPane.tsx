import { useCallback, useEffect, useMemo, useState } from 'react';
import { libraryClient } from '../../lib/library-client.ts';
import { OriginalPagePeekModal } from './OriginalPagePeekModal.tsx';
import { ReflowReaderSurface } from './ReflowReaderSurface.tsx';
import { TtsControlPill } from './TtsControlPill.tsx';
import {
  resolveOfflineFootnoteText,
  useReflowPageBlocks,
} from './useReflowPageBlocks.ts';
import type { useReaderWorkbenchController } from './useReaderWorkbenchController.ts';
type Props = { controller: ReturnType<typeof useReaderWorkbenchController> };
export function RenderModeToggle({ controller }: Props) {
  const { bookId, reflow, readerDocument, annotations } = controller;
  const [saving, setSaving] = useState(false);
  const label = reflow ? '原版页' : '重排文本';
  async function toggle() {
    setSaving(true);
    try {
      const { preferredRenderMode } = await libraryClient.updateBookMetadata(
        bookId,
        { preferredRenderMode: reflow ? 'canvas' : 'reflow' },
      );
      readerDocument.patchBookMeta({ preferredRenderMode });
    } catch {
      annotations.showToast('未能切换阅读模式，请重试');
    } finally {
      setSaving(false);
    }
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={saving}
      onClick={toggle}
      className="h-8 rounded-lg px-2 text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
    >
      {label}
    </button>
  );
}
export function ReaderReflowPane({ controller }: Props) {
  const {
    bookId,
    offlineMode,
    currentPage,
    totalPages,
    viewport,
    readerDocument,
    zoom,
    annotations,
    bookMeta,
    tts,
  } = controller;
  const { pages, ready, failed, retry, offlineFootnotes } = useReflowPageBlocks(
    bookId,
    currentPage,
    totalPages,
    undefined,
    offlineMode,
  );
  const resolveFootnoteText = useCallback(
    (logicalKey: string) =>
      offlineMode
        ? resolveOfflineFootnoteText(offlineFootnotes, logicalKey)
        : readerDocument.resolveFootnoteText(logicalKey),
    [offlineFootnotes, offlineMode, readerDocument],
  );
  const entry = useMemo(() => ({ targetPage: currentPage }), [currentPage]);
  const sentences = useMemo(
    () =>
      pages.flatMap((page) =>
        page.blocks.flatMap((block) =>
          block.kind === 'list'
            ? block.items.flatMap((item) => item.sentences)
            : 'sentences' in block
              ? block.sentences
              : [],
        ),
      ),
    [pages],
  );
  const texts = useMemo(
    () =>
      new Map(
        pages.flatMap((page) =>
          page.blocks.flatMap((block) => {
            const items = block.kind === 'list' ? block.items : [block];
            return items.flatMap((item) =>
              'sentences' in item
                ? item.sentences.map(
                    (sentence) =>
                      [
                        sentence.sentenceId,
                        item.text.slice(
                          sentence.renderedStart,
                          sentence.renderedEnd,
                        ),
                      ] as const,
                  )
                : [],
            );
          }),
        ),
      ),
    [pages],
  );
  const [ttsState, setTtsState] = useState(tts.state);
  useEffect(() => tts.subscribe(setTtsState), [tts]);
  const activeChapterId = controller.session.chapter?.id ?? null;
  const pageRangeKey =
    pages.length > 0
      ? `${pages[0]!.physicalPage}-${pages[pages.length - 1]!.physicalPage}`
      : 'empty';
  const ttsChapterKey = `${bookId}:${activeChapterId ?? pageRangeKey}`;
  useEffect(() => {
    if (!sentences.length) return;
    tts.setChapter(ttsChapterKey, sentences, texts);
  }, [ttsChapterKey, sentences, texts, tts]);
  return (
    <div data-reflow-pane="true">
      <div className="sticky top-14 z-10 flex justify-center px-4 pt-2 pointer-events-none">
        <div className="pointer-events-auto bg-[var(--qiandu-surface)]/95 rounded-full shadow-sm backdrop-blur">
          <TtsControlPill controller={tts} />
        </div>
      </div>
      {failed ? (
        <button className="mx-auto mt-20 block" onClick={retry}>
          重排加载失败，点击重试
        </button>
      ) : (
        !ready &&
        !pages.length && (
          <p role="status" className="pt-20 text-center">
            正在加载重排文本…
          </p>
        )
      )}
      {bookMeta?.fileFormat === 'pdf' && readerDocument.pdfDocument && (
        <OriginalPagePeekModal
          page={currentPage}
          pdfDocument={readerDocument.pdfDocument}
        >
          <button
            type="button"
            aria-label="查看原版 PDF 页"
            className="fixed right-4 bottom-4 z-10 rounded-xl bg-[var(--qiandu-surface)] px-3 py-2 shadow-lg"
          >
            查看原版 PDF 页
          </button>
        </OriginalPagePeekModal>
      )}
      <ReflowReaderSurface
        pages={pages}
        fileFormat={bookMeta?.fileFormat}
        zoom={zoom / 100}
        jump={ready ? (viewport.reflowJump ?? entry) : undefined}
        notesByPage={annotations.notesByPhysicalPage}
        nativeLayers={readerDocument.nativeLayerByPhysical}
        ocrLayers={readerDocument.ocrLayerByPhysical}
        onSelectNote={annotations.handleSelectNoteFromPage}
        resolveAssetUrl={readerDocument.resolveAssetUrl}
        resolveFootnoteText={resolveFootnoteText}
        activeTtsSentenceId={ttsState.playing ? ttsState.activeId : null}
      />
    </div>
  );
}
