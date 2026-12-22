import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import type { ReflectiveEntryCardRecord, ReadingMode } from '@qiandu/shared';
import { reflectiveClient } from '../../lib/reflective-client.ts';

export function EntryCardContent({
  card,
  onDismiss,
  sectionRef,
}: {
  card: ReflectiveEntryCardRecord;
  onDismiss: () => void;
  sectionRef?: Ref<HTMLElement>;
}) {
  const restricted =
    card.subGenre === 'literature' || card.subGenre === 'undecided';
  const document = card.documentFacts;
  const facts = restricted
    ? document &&
      Number.isSafeInteger(document.physicalPages) &&
      Number.isSafeInteger(document.textLayerPages) &&
      document.textLayerPages > 0 &&
      document.textLayerPages <= document.physicalPages
      ? [
          `这份 PDF 共 ${document.physicalPages} 页。`,
          `其中 ${document.textLayerPages} 页有可读取的文字层。`,
        ]
      : []
    : card.facts;
  if (card.dismissed || !facts.length) return null;
  return (
    <section
      ref={sectionRef}
      aria-label="阅读进入卡"
      className="mx-auto mt-16 w-[min(90vw,42rem)] space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-sm text-[var(--qiandu-ink)]"
    >
      <h2 className="font-serif font-bold">开始阅读之前</h2>
      {facts.map((fact, index) => (
        <p className="leading-relaxed" key={index}>
          {fact}
        </p>
      ))}
      <button
        className="text-xs text-[var(--qiandu-muted)] underline"
        onClick={onDismiss}
      >
        跳过，直接阅读
      </button>
    </section>
  );
}

export function ReflectiveEntryCard({
  bookId,
  readingMode,
  offline,
  navigationRevision,
  atFirstPage,
  authorized,
}: {
  bookId: string;
  readingMode: ReadingMode;
  offline: boolean;
  navigationRevision: number;
  atFirstPage: boolean;
  authorized: boolean;
}) {
  const [card, setCard] = useState<ReflectiveEntryCardRecord | null>(null);
  const section = useRef<HTMLElement>(null);
  const presentedAt = useRef<number | null>(null);
  const closed = useRef(false);
  const dismiss = useCallback(() => {
    if (!card || closed.current) return;
    closed.current = true;
    setCard(null);
    void reflectiveClient
      .dismissEntryCard(bookId, card.subGenre)
      .catch(() => undefined);
  }, [bookId, card]);
  const enabled = !offline && readingMode === 'reflective' && authorized;
  useEffect(() => {
    if (!section.current || !enabled || !card) return;
    if (presentedAt.current !== null) {
      if (presentedAt.current !== navigationRevision) dismiss();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (
        entries.some(
          (entry) => entry.isIntersecting && entry.intersectionRect.height > 0,
        )
      ) {
        presentedAt.current = navigationRevision;
        observer.disconnect();
      }
    });
    observer.observe(section.current);
    return () => observer.disconnect();
  }, [card, enabled, dismiss, navigationRevision]);
  useEffect(() => {
    if (!enabled || !atFirstPage || closed.current || card) return;
    const controller = new AbortController();
    void reflectiveClient
      .getEntryCard(bookId, controller.signal)
      .then(({ entryCard }) => {
        if (controller.signal.aborted || !entryCard || entryCard.dismissed)
          return;
        setCard(entryCard);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [bookId, enabled, atFirstPage, card]);
  if (!card || !enabled) return null;
  return (
    <EntryCardContent card={card} sectionRef={section} onDismiss={dismiss} />
  );
}
