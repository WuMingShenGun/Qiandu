import { useRef, type PointerEvent } from 'react';
import {
  Copy,
  Highlighter,
  MessageCircle,
  MessagesSquare,
  NotebookPen,
  TextSelect,
  type LucideIcon,
} from 'lucide-react';

type Tap = { sentenceId: string; time: number; x: number; y: number };

export function detectSentenceDoubleTap(prev: Tap | null, next: Tap) {
  return (
    prev !== null &&
    prev.sentenceId === next.sentenceId &&
    next.time >= prev.time &&
    next.time - prev.time < 280 &&
    Math.hypot(next.x - prev.x, next.y - prev.y) < 24
  );
}

export function useSentenceTaps() {
  const last = useRef<Tap | null>(null);
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  function cancel() {
    start.current = null;
    last.current = null;
  }
  function moved(event: PointerEvent) {
    const down = start.current;
    return (
      !down ||
      down.id !== event.pointerId ||
      Math.hypot(event.clientX - down.x, event.clientY - down.y) >= 24
    );
  }
  return {
    onPointerDown(event: PointerEvent) {
      if (
        !event.isPrimary ||
        event.button !== 0 ||
        !(event.target instanceof Element) ||
        !event.target.closest('[data-sentence-id]') ||
        event.target.closest('button,a')
      )
        return cancel();
      start.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
      };
    },
    onPointerMove(event: PointerEvent) {
      if (start.current && moved(event)) cancel();
    },
    onPointerCancel: cancel,
    onPointerUp(event: PointerEvent<HTMLSpanElement>) {
      if (moved(event)) {
        cancel();
        return false;
      }
      start.current = null;
      const next = {
        sentenceId: event.currentTarget.dataset.sentenceId!,
        time: event.timeStamp,
        x: event.clientX,
        y: event.clientY,
      };
      if (!detectSentenceDoubleTap(last.current, next)) {
        last.current = next;
        return false;
      }
      last.current = null;
      // The reader's window pointerup handler maps these exact piece leaves back
      // to single-page anchors, including sentences stitched across pages.
      const range = document.createRange();
      range.selectNodeContents(event.currentTarget);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    },
  };
}

export function extendSentenceSelection() {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0).cloneRange();
  const end = range.endContainer;
  const reader = (end instanceof Element ? end : end.parentElement)?.closest(
    '[data-reflow-reader]',
  );
  const next = Array.from(
    reader?.querySelectorAll('[data-sentence-id]') ?? [],
  ).find((sentence) => range.comparePoint(sentence, 0) > 0);
  if (!next) return false;
  range.setEnd(next, next.childNodes.length);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

interface Props {
  busy?: boolean;
  isOffline?: boolean;
  queryReason?: string | null;
  askCompanionBusy?: boolean;
  onHighlight: () => void;
  onAnnotate: () => void;
  onQuery: () => void;
  onAskCompanion?: () => void;
  onExtend?: () => void;
  onCopy: () => void;
}
export function MobileActionDock({
  busy,
  isOffline = false,
  queryReason,
  askCompanionBusy = false,
  onHighlight,
  onAnnotate,
  onQuery,
  onAskCompanion,
  onExtend,
  onCopy,
}: Props) {
  type Action = readonly [string, string, LucideIcon, (() => void) | undefined];
  const actions: Action[] = isOffline
    ? [
        ['highlight', '划线', Highlighter, onHighlight],
        ['annotate', '记批注', NotebookPen, onAnnotate],
        ['extend', '扩选下一句', TextSelect, onExtend],
        ['copy', '复制', Copy, onCopy],
      ]
    : [
        ['highlight', '划线', Highlighter, onHighlight],
        ['annotate', '记批注', NotebookPen, onAnnotate],
        ['query', '问 AI', MessageCircle, onQuery],
        ...(onAskCompanion
          ? ([
              ['ask_companion', '问伴读', MessagesSquare, onAskCompanion],
            ] as Action[])
          : []),
        ['extend', '扩选下一句', TextSelect, onExtend],
        ['copy', '复制', Copy, onCopy],
      ];
  return (
    <div
      data-mobile-action-dock="true"
      data-reader-toolbar="true"
      data-toolbar-mode={isOffline ? 'offline' : 'online'}
      role="toolbar"
      aria-label="选区操作工具栏"
      onMouseDown={(event) => event.preventDefault()}
      className="fixed inset-x-0 bottom-0 z-50 mx-auto max-w-lg rounded-t-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2 font-sans text-xs text-[var(--qiandu-ink)] shadow-lg"
      style={{ paddingBottom: 'calc(8px + env(safe-area-inset-bottom))' }}
    >
      <div
        className={
          isOffline
            ? 'grid grid-cols-[1fr_1fr_1.4fr_1fr]'
            : onAskCompanion
              ? 'grid grid-cols-6'
              : 'grid grid-cols-[1fr_1fr_1fr_1.4fr_1fr]'
        }
      >
        {actions.map(([id, label, Icon, handler]) => (
          <button
            type="button"
            key={id}
            data-toolbar-action={id}
            disabled={
              busy ||
              !handler ||
              ((id === 'query' || id === 'ask_companion') && !!queryReason) ||
              (id === 'ask_companion' && askCompanionBusy)
            }
            onClick={handler}
            className="flex min-h-11 min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-0.5 active:bg-[var(--qiandu-wash)] disabled:opacity-40"
          >
            <Icon
              size={18}
              aria-hidden
              className="text-[var(--qiandu-accent)]"
            />
            <span className="max-w-full truncate">{label}</span>
          </button>
        ))}
      </div>
      {queryReason && (
        <p className="mt-1 text-center text-[var(--qiandu-muted)]">
          {queryReason}
        </p>
      )}
    </div>
  );
}
