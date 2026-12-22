import type { BookChapterSummary, SectionKind } from '@qiandu/shared';
import type { Dispatch, SetStateAction } from 'react';
import { prepClient } from '../../lib/prep-client.ts';

export async function updateWizardChapterSectionKind(options: {
  readonly bookId: string | null;
  readonly chapterId: string;
  readonly sectionKind: SectionKind;
  readonly beginMutation: () => AbortSignal;
  readonly setChapters: Dispatch<SetStateAction<readonly BookChapterSummary[]>>;
  readonly setBusy: (busy: boolean) => void;
  readonly setErrorMessage: (message: string | null) => void;
}) {
  const {
    bookId,
    chapterId,
    sectionKind,
    beginMutation,
    setChapters,
    setBusy,
    setErrorMessage,
  } = options;
  if (!bookId) return;
  setBusy(true);
  setErrorMessage(null);
  const signal = beginMutation();
  try {
    const response = await prepClient.updateChapterSectionKind(
      bookId,
      chapterId,
      sectionKind,
      signal,
    );
    if (signal.aborted) return;
    setChapters((current) =>
      current.map((chapter) =>
        chapter.id === chapterId ? response.chapter : chapter,
      ),
    );
  } catch (error) {
    if (!signal.aborted)
      setErrorMessage(
        error instanceof Error ? error.message : '保存章节归类失败。',
      );
  } finally {
    if (!signal.aborted) setBusy(false);
  }
}
