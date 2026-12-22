import { Plus, Trash2, X } from 'lucide-react';
import { ModelReasoningSelectors } from '../shared/ModelReasoningSelectors.tsx';
import { SidebarFontSizeControls } from '../shared/SidebarFontSizeControls.tsx';
import { useDialogueDrawer } from './DialogueDrawerProvider.tsx';
import type { Dialogue } from './useDialogue.ts';

const titles = {
  free_chat: '自由对话',
  selection_query: '划词查询',
  reflective_dialogue: '体悟对话',
  history: '历史会话',
};
const field =
  'min-w-0 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1.5';
type HeaderDialogue = Pick<
  Dialogue,
  | 'thread'
  | 'threads'
  | 'threadFilter'
  | 'setThreadFilter'
  | 'hasBookFilter'
  | 'kind'
  | 'models'
  | 'selector'
  | 'choice'
  | 'busy'
  | 'messages'
  | 'draft'
  | 'partial'
  | 'pending'
  | 'selection'
  | 'choose'
  | 'setReasoning'
  | 'newChat'
  | 'openThread'
>;
export function DialogueThreadHeader({
  dialogue,
  showFontSizeControls = false,
  onRequestDelete,
}: {
  dialogue: HeaderDialogue;
  showFontSizeControls?: boolean;
  onRequestDelete: () => void;
}) {
  const { close } = useDialogueDrawer();
  const { thread, threads, kind, models, selector, choice, busy } = dialogue;
  const options =
    thread && !threads.some((item) => item.id === thread.id)
      ? [thread, ...threads]
      : threads;
  const tokens = Math.ceil(
    (dialogue.messages.reduce((total, item) => total + item.content.length, 0) +
      dialogue.draft.length +
      dialogue.partial.length +
      (dialogue.pending?.content.length ?? 0) +
      (dialogue.selection?.content.length ?? 0)) /
      1.5,
  );
  const limit = selector.effectiveModel?.contextWindow;
  return (
    <header className="shrink-0 space-y-3 border-b border-[var(--qiandu-border)] px-4 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <h2 className="mr-auto min-w-0 truncate font-serif text-base font-semibold">
          {titles[kind]}
        </h2>
        <button
          type="button"
          className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)]"
          onClick={() => dialogue.newChat()}
        >
          <Plus size={14} />
          新对话
        </button>
        <button
          type="button"
          disabled={!thread}
          aria-label="删除对话"
          title="删除对话"
          onClick={onRequestDelete}
          className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-40"
        >
          <Trash2 size={14} />
          删除对话
        </button>
        {showFontSizeControls && <SidebarFontSizeControls />}
        <button
          type="button"
          aria-label="关闭对话"
          onClick={close}
          className="shrink-0 rounded-lg p-1.5 hover:bg-[var(--qiandu-wash)]"
        >
          <X size={17} />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {dialogue.hasBookFilter && (
          <div
            role="group"
            aria-label="筛选会话"
            className="flex shrink-0 rounded-lg bg-[var(--qiandu-wash)] p-0.5"
          >
            {(['book', 'all'] as const).map((option) => (
              <button
                key={option}
                type="button"
                data-thread-filter={option}
                aria-pressed={dialogue.threadFilter === option}
                onClick={() => dialogue.setThreadFilter(option)}
                className="rounded-md px-2 py-1 text-[var(--qiandu-muted)] aria-pressed:bg-[var(--qiandu-surface)] aria-pressed:text-[var(--qiandu-accent)] aria-pressed:shadow-sm"
              >
                {option === 'book' ? '本书' : '全部'}
              </button>
            ))}
          </div>
        )}
        <select
          aria-label="切换会话"
          className={`${field} min-w-0 flex-1`}
          value={thread?.id ?? ''}
          onChange={(event) => dialogue.openThread(event.target.value)}
        >
          <option disabled value="">
            历史会话
          </option>
          {options.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title} · {new Date(item.updatedAt).toLocaleString('zh-CN')}
            </option>
          ))}
        </select>
      </div>
      <ModelReasoningSelectors
        choice={choice}
        models={models}
        selector={selector}
        busy={!!busy}
        modelAriaLabel="对话模型"
        reasoningAriaLabel="推理强度"
        onChooseModel={dialogue.choose}
        onChooseReasoning={dialogue.setReasoning}
      />
      <div className="flex flex-wrap items-center gap-2 text-2xs text-[var(--qiandu-muted)]">
        <progress
          aria-label="上下文占用估算"
          className="h-1 min-w-0 flex-1 accent-[var(--qiandu-accent)]"
          value={limit ? tokens : undefined}
          max={limit}
        />
        上下文约 {tokens.toLocaleString()}
        {limit ? ` / ${limit.toLocaleString()}` : ''} tokens
      </div>
    </header>
  );
}
