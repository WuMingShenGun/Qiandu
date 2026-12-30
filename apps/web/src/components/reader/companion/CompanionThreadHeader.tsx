import { useState } from 'react';
import type { CompanionCursor, CompanionThreadSummary } from '@qiandu/shared';
import { companionPillClass as pill } from './companion-pill.ts';

function companionProgressLabel(cursor: CompanionCursor | null) {
  if (!cursor) return '';
  const parts: string[] = [];
  if (cursor.clusterIndex !== null && cursor.clusterTotal > 0)
    parts.push(`论点 ${cursor.clusterIndex}/${cursor.clusterTotal}`);
  if (cursor.beatIndex !== null && cursor.beatTotal !== null)
    parts.push(`第 ${cursor.beatIndex}/${cursor.beatTotal} 段`);
  if (parts.length > 0) return parts.join(' · ');
  if (cursor.phase === 'chapter_opening')
    return cursor.clusterTotal > 0 ? `论点 0/${cursor.clusterTotal}` : '章开场';
  if (cursor.phase === 'chapter_done') return '本章完成';
  return '伴读中';
}

interface CompanionThreadHeaderProps {
  readonly threads: readonly CompanionThreadSummary[];
  readonly activeThread: CompanionThreadSummary | null;
  readonly cursor: CompanionCursor | null;
  readonly currentPhysicalPage: number;
  readonly busy: boolean;
  readonly readOnly?: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateThread: () => void;
  readonly onJumpToCurrentPage: () => void;
  readonly onRenameThread: (title: string) => void;
  readonly onRequestDelete: () => void;
  readonly onTrackModeChange: (mode: 'read_guided' | 'coach_explain') => void;
  readonly onIntensityChange: (intensity: 'standard' | 'light') => void;
  readonly overviewOpen: boolean;
  readonly onToggleOverview: () => void;
}

export function CompanionThreadHeader({
  threads,
  activeThread,
  cursor,
  currentPhysicalPage,
  busy,
  readOnly = false,
  onSelectThread,
  onCreateThread,
  onJumpToCurrentPage,
  onRenameThread,
  onRequestDelete,
  onTrackModeChange,
  onIntensityChange,
  overviewOpen,
  onToggleOverview,
}: CompanionThreadHeaderProps) {
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [prevThreadId, setPrevThreadId] = useState(activeThread?.id ?? null);
  if ((activeThread?.id ?? null) !== prevThreadId) {
    setPrevThreadId(activeThread?.id ?? null);
    setRenaming(false);
    setTitleDraft('');
  }
  const trackMode = cursor?.trackMode ?? 'read_guided';
  const intensity = cursor?.intensity ?? 'standard';
  const writeDisabled = busy || readOnly;
  const progress = companionProgressLabel(cursor);
  if (!activeThread) return null;
  return (
    <div
      data-companion-header="true"
      className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        {renaming ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = titleDraft.trim();
              if (!trimmed) return;
              onRenameThread(trimmed);
              setRenaming(false);
            }}
          >
            <input
              aria-label="伴读对话名称"
              data-companion-rename-input="true"
              value={titleDraft}
              maxLength={200}
              onChange={(event) => setTitleDraft(event.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-sm"
            />
            <button
              type="submit"
              data-companion-rename-save="true"
              disabled={writeDisabled || !titleDraft.trim()}
              className="rounded-lg bg-[var(--qiandu-accent)] px-2.5 py-1 text-xs text-[var(--qiandu-contrast)] disabled:opacity-40"
            >
              保存
            </button>
            <button
              type="button"
              className="text-xs text-[var(--qiandu-muted)] underline"
              onClick={() => {
                setRenaming(false);
                setTitleDraft('');
              }}
            >
              取消
            </button>
          </form>
        ) : (
          <>
            <h3
              data-companion-thread-title="true"
              className="min-w-0 flex-1 truncate font-serif text-sm font-bold"
            >
              {activeThread.title}
            </h3>
            <button
              type="button"
              data-companion-rename-start="true"
              disabled={writeDisabled}
              className="text-xs text-[var(--qiandu-accent)] underline disabled:opacity-40"
              onClick={() => {
                setTitleDraft(activeThread.title);
                setRenaming(true);
              }}
            >
              重命名
            </button>
            <button
              type="button"
              data-companion-delete-thread="true"
              disabled={writeDisabled}
              className="text-xs text-[var(--qiandu-danger-text)] underline disabled:opacity-40"
              onClick={onRequestDelete}
            >
              删除
            </button>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          aria-label="切换伴读对话"
          data-companion-thread-select="true"
          value={activeThread.id}
          disabled={busy}
          onChange={(event) => onSelectThread(event.target.value)}
          className="min-w-0 max-w-full flex-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs"
        >
          {threads.map((thread) => (
            <option key={thread.id} value={thread.id}>
              {thread.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-companion-new-thread="true"
          disabled={writeDisabled}
          className="shrink-0 rounded-lg border border-[var(--qiandu-border)] px-2.5 py-1 text-xs text-[var(--qiandu-accent)] disabled:opacity-40"
          onClick={onCreateThread}
        >
          新建对话
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {progress && (
          <span
            data-companion-progress="true"
            className="rounded-full bg-[var(--qiandu-wash)] px-2 py-1 text-xs text-[var(--qiandu-ink)]"
          >
            {progress}
          </span>
        )}
        <button
          type="button"
          data-companion-jump-current-page="true"
          disabled={writeDisabled}
          className="rounded-full border border-[var(--qiandu-accent)] px-2.5 py-1 text-xs text-[var(--qiandu-accent)] disabled:opacity-40"
          onClick={onJumpToCurrentPage}
        >
          从当前页开始伴读（第 {currentPhysicalPage} 页）
        </button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-companion-track-mode="read_guided"
            aria-pressed={trackMode === 'read_guided'}
            disabled={writeDisabled}
            className={pill}
            onClick={() => onTrackModeChange('read_guided')}
          >
            领读原书
          </button>
          <button
            type="button"
            data-companion-track-mode="coach_explain"
            aria-pressed={trackMode === 'coach_explain'}
            disabled={writeDisabled}
            className={pill}
            onClick={() => onTrackModeChange('coach_explain')}
          >
            AI 讲书
          </button>
        </div>
        <button
          type="button"
          data-companion-light-mode="true"
          aria-pressed={intensity === 'light'}
          disabled={writeDisabled}
          className={pill}
          onClick={() =>
            onIntensityChange(intensity === 'light' ? 'standard' : 'light')
          }
        >
          轻度模式
        </button>
        <button
          type="button"
          data-companion-overview-toggle="true"
          aria-expanded={overviewOpen}
          className={pill}
          onClick={onToggleOverview}
        >
          本章总览与沉淀
        </button>
      </div>
    </div>
  );
}
