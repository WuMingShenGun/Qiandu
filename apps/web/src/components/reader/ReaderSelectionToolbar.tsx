import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { MobileActionDock } from './mobile/MobileActionDock.tsx';
import {
  Check,
  Copy,
  Highlighter,
  Link2,
  MessageSquareText,
  X,
} from 'lucide-react';
import type { ExtractedReaderSelection } from './reader-selection.ts';
import type { FeatureCapability } from '@qiandu/shared';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import { useDialogueDrawer } from '../dialogue/DialogueDrawerProvider.tsx';
import { reasonText } from './checkpoint-ui-state.ts';

interface ReaderSelectionToolbarProps {
  readonly bookId: string;
  readonly capability?: FeatureCapability;
  readonly selection: ExtractedReaderSelection | null;
  readonly isOffline: boolean;
  readonly isRebinding: boolean;
  readonly busy?: boolean;
  readonly onHighlight: () => void;
  readonly onAnnotate: () => void;
  readonly onExtend?: () => void;
  readonly onCopy: () => void;
  readonly onConfirmRebind: () => void;
  readonly onCancelRebind: () => void;
}

/**
 * Floating selection toolbar anchored near the active reader text selection.
 * Never renders without an active selection.
 */
export function ReaderSelectionToolbar({
  bookId,
  capability,
  selection,
  isOffline,
  isRebinding,
  busy = false,
  onHighlight,
  onAnnotate,
  onCopy,
  onExtend,
  onConfirmRebind,
  onCancelRebind,
}: ReaderSelectionToolbarProps) {
  const { isMobileLayout, isCoarseTouch } = useResponsiveLayout();
  const { show } = useDialogueDrawer();
  if (!selection) {
    return null;
  }

  const rebindCrossPage = isRebinding && selection.anchors.length > 1;
  const content = selection.copyText.trim();
  const first = selection.anchors[0];
  const reason = isOffline
    ? '离线只读'
    : !first || Array.from(content).length < 8
      ? '请至少选中 8 个字符'
      : capability?.reason
        ? reasonText[capability.reason]
        : !capability?.available
          ? '正在检查 AI 权限'
          : null;

  const query = () => {
    if (!first || reason) return;
    show({
      kind: 'selection_query',
      bookId,
      content,
      physicalPage: first.physicalPage,
    });
    window.getSelection()?.removeAllRanges();
  };
  if ((isMobileLayout || isCoarseTouch) && !isRebinding && !isOffline)
    return (
      <MobileActionDock
        busy={busy}
        queryReason={reason}
        onHighlight={onHighlight}
        onAnnotate={onAnnotate}
        onQuery={query}
        onCopy={onCopy}
        onExtend={onExtend}
      />
    );
  return (
    <div
      role="toolbar"
      aria-label={isRebinding ? '重新绑定锚点工具栏' : '选区操作工具栏'}
      data-reader-toolbar="true"
      data-toolbar-mode={
        isRebinding ? 'rebind' : isOffline ? 'offline' : 'online'
      }
      onMouseDown={(event) => {
        // Keep browser selection intact until button click runs.
        event.preventDefault();
      }}
      style={{
        top: `${selection.toolbarPosition.top}px`,
        left: `clamp(12px, ${selection.toolbarPosition.left}px, 100vw - ${reason ? 415 : 300}px)`,
        maxWidth: 'calc(100vw - 24px)',
      }}
      className="fixed z-50 flex flex-wrap items-center gap-1 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/95 px-1.5 py-1 font-sans text-xs text-[var(--qiandu-ink)] shadow-[var(--qiandu-shadow)] backdrop-blur-md"
    >
      {isRebinding ? (
        rebindCrossPage ? (
          <div className="flex items-center gap-2 px-2 py-1 text-[11px] text-[var(--qiandu-warn-text)]">
            <span>重新绑定仅支持单页选区，请在同一页内选择</span>
            <button
              type="button"
              onClick={onCancelRebind}
              className="rounded-md border border-[var(--qiandu-border)] px-2 py-0.5 text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)]"
            >
              取消
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              disabled={busy}
              data-confirm-rebind="true"
              onClick={onConfirmRebind}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-2.5 py-1.5 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
            >
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>确认绑定至此选区</span>
              <Check className="h-3 w-3" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onCancelRebind}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>取消</span>
            </button>
          </>
        )
      ) : isOffline ? (
        <button
          type="button"
          data-toolbar-action="copy"
          onClick={onCopy}
          className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition hover:bg-[var(--qiandu-wash)]"
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          <span>复制</span>
        </button>
      ) : (
        <>
          <button
            type="button"
            disabled={busy}
            data-toolbar-action="highlight"
            onClick={onHighlight}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <Highlighter
              className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <span>划线</span>
          </button>

          <button
            type="button"
            disabled={busy}
            data-toolbar-action="annotate"
            onClick={onAnnotate}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <MessageSquareText
              className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <span>批注</span>
          </button>

          <span
            aria-hidden="true"
            className="mx-0.5 h-4 w-px bg-[var(--qiandu-border)]"
          />

          <button
            type="button"
            data-toolbar-action="copy"
            onClick={onCopy}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            <span>复制</span>
          </button>
        </>
      )}
      {!isRebinding &&
        (!isOffline && needsModelSetup(capability?.reason) ? (
          <AiUnavailableInlineCard />
        ) : (
          <span
            title={reason ?? '单轮解释选区'}
            className="flex items-center gap-1"
          >
            <button
              type="button"
              disabled={busy || !!reason}
              data-toolbar-action="query"
              onClick={query}
              className="rounded-lg px-2 py-1.5 text-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
            >
              查询
            </button>
            {reason && (
              <small className="text-[var(--qiandu-muted)]">{reason}</small>
            )}
          </span>
        ))}
    </div>
  );
}
