import { AlertTriangle, Link2, Trash2 } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
} from 'react';
import type { AnchorStatus, NoteCategory, NoteRecord } from '@qiandu/shared';
import { RegionNoteFigure } from '../notes/RegionNoteFigure.tsx';

const CATEGORY_OPTIONS: readonly {
  readonly value: NoteCategory;
  readonly label: string;
}[] = [
  { value: 'thought', label: '想法' },
  { value: 'question', label: '疑问' },
  { value: 'disagree', label: '反对' },
  { value: 'connection', label: '联想' },
];

interface ReaderNoteCardProps {
  readonly note: NoteRecord;
  readonly effectiveAnchorStatus?: AnchorStatus;
  readonly chapterTitle?: string | null;
  readonly isActive: boolean;
  readonly shouldFocusEditor: boolean;
  readonly isRebindingThis: boolean;
  readonly isOffline: boolean;
  readonly onEditorFocused: () => void;
  readonly onSavePatch: (
    noteId: string,
    patch: { readonly body?: string; readonly category?: NoteCategory | null },
  ) => void;
  readonly onJumpToPage: (physicalPage: number) => void;
  readonly onJumpToSource?: () => void;
  readonly onStartRebind: (noteId: string) => void;
  readonly onRequestDelete: (note: NoteRecord) => void;
}

const AUTOSAVE_DEBOUNCE_MS = 300;

export function ReaderNoteCard({
  note,
  effectiveAnchorStatus,
  chapterTitle,
  isActive,
  shouldFocusEditor,
  isRebindingThis,
  isOffline,
  onEditorFocused,
  onSavePatch,
  onJumpToPage,
  onJumpToSource,
  onStartRebind,
  onRequestDelete,
}: ReaderNoteCardProps) {
  const [trackedNoteId, setTrackedNoteId] = useState(note.id);
  const [draftBody, setDraftBody] = useState(note.body);
  const [lastSyncedBody, setLastSyncedBody] = useState(note.body);
  const cardRef = useRef<HTMLLIElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rebindButtonRef = useRef<HTMLButtonElement | null>(null);
  const selectedCategoryRef = useRef<HTMLButtonElement | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const suppressFlushRef = useRef(false);
  const latestDraftRef = useRef(note.body);
  const latestSavedRef = useRef(note.body);
  const onSavePatchRef = useRef(onSavePatch);
  const isOfflineRef = useRef(isOffline);

  useEffect(() => {
    onSavePatchRef.current = onSavePatch;
    isOfflineRef.current = isOffline;
  }, [isOffline, onSavePatch]);

  // Reset draft when switching to a different note; when the same note receives a server update,
  // only sync draftBody if the local draft is clean (never clobber active/dirty user edits).
  if (note.id !== trackedNoteId) {
    setTrackedNoteId(note.id);
    setLastSyncedBody(note.body);
    setDraftBody(note.body);
  } else if (note.body !== lastSyncedBody) {
    const isClean = draftBody.trim() === lastSyncedBody.trim();
    setLastSyncedBody(note.body);
    if (isClean) {
      setDraftBody(note.body);
    }
  }

  useEffect(() => {
    latestSavedRef.current = note.body;
  }, [note.body]);

  useEffect(() => {
    latestDraftRef.current = draftBody;
  }, [draftBody]);

  // Flush any pending debounced edit ONLY on true unmount or note.id change (never on re-render).
  useEffect(() => {
    const noteId = note.id;
    suppressFlushRef.current = false;
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
        if (
          !suppressFlushRef.current &&
          !isOfflineRef.current &&
          !isComposingRef.current &&
          latestDraftRef.current.trim() !== latestSavedRef.current.trim()
        ) {
          onSavePatchRef.current(noteId, { body: latestDraftRef.current });
        }
      }
    };
  }, [note.id]);

  useEffect(() => {
    if (isActive && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isActive]);

  const anchorStatus = effectiveAnchorStatus ?? note.anchorStatus;
  const needsReanchor = anchorStatus === 'needs_reanchor';

  useEffect(() => {
    if (!shouldFocusEditor) {
      return;
    }
    if (needsReanchor && rebindButtonRef.current) {
      rebindButtonRef.current.focus();
    } else if (textareaRef.current) {
      textareaRef.current.focus();
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
    onEditorFocused();
  }, [needsReanchor, onEditorFocused, shouldFocusEditor]);

  const flushSave = (valueToSave: string) => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (
      suppressFlushRef.current ||
      isOfflineRef.current ||
      isComposingRef.current
    ) {
      return;
    }
    if (valueToSave.trim() === latestSavedRef.current.trim()) {
      return;
    }
    latestSavedRef.current = valueToSave.trim();
    onSavePatchRef.current(note.id, { body: valueToSave });
  };

  const scheduleSave = (nextValue: string) => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      flushSave(nextValue);
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    suppressFlushRef.current = false;
    const nextValue = event.target.value;
    setDraftBody(nextValue);
    latestDraftRef.current = nextValue;
    if (!isComposingRef.current) {
      scheduleSave(nextValue);
    }
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const handleCompositionEnd = (
    event: CompositionEvent<HTMLTextAreaElement>,
  ) => {
    isComposingRef.current = false;
    suppressFlushRef.current = false;
    const finalValue = event.currentTarget.value;
    setDraftBody(finalValue);
    latestDraftRef.current = finalValue;
    scheduleSave(finalValue);
  };

  const handleToggleCategory = (cat: NoteCategory) => {
    if (isOffline) return;
    const nextCategory =
      note.category === cat && note.categorySource !== 'ai' ? null : cat;
    onSavePatchRef.current(note.id, { category: nextCategory });
  };

  const handleDeleteClick = () => {
    // Cancel pending auto-save and suppress blur/unmount flush so Delete never races with PATCH.
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    suppressFlushRef.current = true;
    onRequestDelete({ ...note, body: latestDraftRef.current });
  };

  const quoteAnchor = note.anchor.kind === 'quote' ? note.anchor : null;
  const isChapter = note.anchor.kind === 'chapter';
  const isInsight = note.type === 'insight';
  const isAnnotation = draftBody.trim().length > 0;
  const deleteLabel = isInsight
    ? '删除体悟卡'
    : isAnnotation
      ? '删除批注'
      : isChapter
        ? '删除本章想法'
        : '删除划线';

  return (
    <li
      ref={cardRef}
      data-note-card={note.id}
      data-note-kind={
        isInsight
          ? 'insight'
          : isChapter
            ? 'chapter'
            : isAnnotation
              ? 'annotation'
              : 'highlight'
      }
      data-anchor-status={anchorStatus}
      className={`rounded-xl border bg-[var(--qiandu-paper)] p-3 transition ${
        isActive || isRebindingThis
          ? 'border-[var(--qiandu-accent)] ring-1 ring-[var(--qiandu-accent)]/30'
          : 'border-[var(--qiandu-border)]'
      }`}
    >
      <RegionNoteFigure note={note} onJumpToPage={onJumpToPage} />
      {/* Top metadata row */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-2xs text-[var(--qiandu-muted)]">
        <div className="flex flex-wrap items-center gap-1.5">
          {quoteAnchor ? (
            <button
              type="button"
              onClick={
                onJumpToSource ?? (() => onJumpToPage(quoteAnchor.physicalPage))
              }
              className="rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-mono text-2xs font-medium text-[var(--qiandu-ink)] transition hover:text-[var(--qiandu-accent)]"
            >
              p.{quoteAnchor.printedPage}
            </button>
          ) : (
            <span className="rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-medium text-[var(--qiandu-ink)]">
              {note.anchor.kind === 'region'
                ? '附图批注'
                : isInsight
                  ? (chapterTitle ?? '全书体悟')
                  : chapterTitle
                    ? `本章想法 · ${chapterTitle}`
                    : '本章想法'}
            </span>
          )}

          <span
            data-note-type-badge={note.id}
            className={`rounded px-1.5 py-0.5 text-2xs font-medium ${
              isAnnotation
                ? 'bg-[var(--qiandu-tint)] text-[var(--qiandu-accent)]'
                : 'bg-[var(--qiandu-wash)] text-[var(--qiandu-muted)]'
            }`}
          >
            {isInsight
              ? '体悟卡'
              : isChapter
                ? '章级'
                : isAnnotation
                  ? '批注'
                  : '划线'}
          </span>

          {needsReanchor && (
            <span
              data-needs-reanchor-badge={note.id}
              className="inline-flex items-center gap-1 rounded border border-dashed border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-1.5 py-0.5 text-2xs font-medium text-[var(--qiandu-warn-text)]"
            >
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              待重新定位
            </span>
          )}
        </div>

        {!isOffline && (
          <button
            type="button"
            data-delete-note={note.id}
            aria-label={deleteLabel}
            title={deleteLabel}
            onMouseDown={() => {
              // Suppress textarea onBlur save before Trash click fires.
              suppressFlushRef.current = true;
            }}
            onClick={handleDeleteClick}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-danger-bg)] hover:text-[var(--qiandu-danger-text)]"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Quote preview (clickable to jump to page) */}
      {quoteAnchor && quoteAnchor.quote && (
        <button
          type="button"
          onClick={
            onJumpToSource ?? (() => onJumpToPage(quoteAnchor.physicalPage))
          }
          className="mt-2 block w-full text-left"
        >
          <blockquote className="border-l-2 border-[var(--qiandu-accent)]/75 pl-2.5 font-serif text-sm leading-relaxed text-[var(--qiandu-muted)] transition hover:text-[var(--qiandu-ink)]">
            {quoteAnchor.quote}
          </blockquote>
        </button>
      )}

      {/* Needs reanchor action */}
      {needsReanchor && quoteAnchor && !isOffline && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)]/70 px-2.5 py-2 text-xs text-[var(--qiandu-warn-text)]">
          <span>原文可能已变化，无法自动对齐</span>
          <button
            ref={rebindButtonRef}
            type="button"
            data-start-rebind={note.id}
            onClick={() => onStartRebind(note.id)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--qiandu-accent)] px-2 py-1 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
          >
            <Link2 className="h-3 w-3" aria-hidden="true" />
            <span>{isRebindingThis ? '正在选区…' : '重新绑定到选区'}</span>
          </button>
        </div>
      )}

      {/* Inline auto-save annotation editor */}
      <div className="mt-2.5">
        <textarea
          ref={textareaRef}
          rows={isAnnotation ? 3 : 2}
          disabled={isOffline}
          value={draftBody}
          data-note-editor={note.id}
          aria-label={isInsight ? '体悟正文' : '批注正文'}
          placeholder={
            isInsight
              ? '记录你的体悟…（自动保存）'
              : isChapter
                ? '记录对本章的整体想法或疑问…（自动保存）'
                : '补充你的批注…（清空正文将还原为纯划线，自动保存）'
          }
          onFocus={() => {
            suppressFlushRef.current = false;
          }}
          onChange={handleChange}
          onBlur={() => flushSave(latestDraftRef.current)}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          className="w-full resize-y rounded-lg border border-[var(--qiandu-border)]/80 bg-[var(--qiandu-surface)] px-2.5 py-2 text-sm leading-relaxed text-[var(--qiandu-ink)] placeholder:text-[var(--qiandu-muted)]/70 focus:border-[var(--qiandu-accent)] focus:outline-none disabled:opacity-70"
        />
      </div>

      {isAnnotation && note.categorySource === 'ai' && note.category && (
        <button
          type="button"
          disabled={isOffline}
          onClick={() => selectedCategoryRef.current?.focus()}
          className="mt-2 text-left text-xs text-[var(--qiandu-muted)] hover:underline"
        >
          已归为：
          {
            CATEGORY_OPTIONS.find((option) => option.value === note.category)
              ?.label
          }
          （点击可改）
        </button>
      )}
      {!isInsight && (
        <div
          role="group"
          aria-label="笔记分类标签（可选）"
          className="mt-2 flex flex-wrap items-center gap-1.5"
        >
          {CATEGORY_OPTIONS.map((opt) => {
            const selected = note.category === opt.value;
            return (
              <button
                key={opt.value}
                ref={selected ? selectedCategoryRef : null}
                type="button"
                disabled={isOffline}
                aria-pressed={selected}
                data-note-category={`${note.id}:${opt.value}`}
                onClick={() => handleToggleCategory(opt.value)}
                className={`rounded-full px-2 py-0.5 text-xs transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  selected
                    ? 'bg-[var(--qiandu-accent)] font-medium text-[var(--qiandu-contrast)]'
                    : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:border-[var(--qiandu-accent)]/50 hover:text-[var(--qiandu-ink)]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}
      {isAnnotation && note.aiDraft && (
        <details
          key={`${note.id}:${note.aiDraft.updatedAt}`}
          className="mt-3 border-t border-[var(--qiandu-border)] pt-2 text-xs leading-relaxed text-[var(--qiandu-muted)]"
        >
          <summary className="cursor-pointer">{note.aiDraft.title}</summary>
          <p className="my-2">{note.aiDraft.summary}</p>
          {note.aiDraft.citations.map((citation, index) => (
            <button
              type="button"
              key={`${citation.physicalPage}:${index}`}
              onClick={() => onJumpToPage(citation.physicalPage)}
              className="mt-1 block w-full text-left hover:text-[var(--qiandu-ink)]"
            >
              <span className="underline">
                第 {citation.printedPage || citation.physicalPage} 页
              </span>{' '}
              · {citation.quote}
            </button>
          ))}
        </details>
      )}
    </li>
  );
}
