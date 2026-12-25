import { useState } from 'react';
import type { ChatMessageRecord, FeatureCapability } from '@qiandu/shared';
import { DialogueJumpCards } from './DialogueJumpCards.tsx';
import { SaveInsightDialog } from './SaveInsightDialog.tsx';
import type { Dialogue } from './useDialogue.ts';
import { reasonText } from '../reader/checkpoint-ui-state.ts';

function disabledText(value: FeatureCapability | undefined, service: string) {
  if (!value?.reason) return '';
  if (value.reason === 'feature_disabled') return `${service}已关闭`;
  if (value.reason === 'provider_not_configured') return `未配置${service}`;
  return reasonText[value.reason];
}

function SearchOptions({ dialogue }: { dialogue: Dialogue }) {
  const { scope, bookId, currentPage, free, busy, authorized } = dialogue;
  const sub = free?.sub;
  const noteReason = disabledText(sub?.noteSearch, '笔记读取');
  const webReason = disabledText(sub?.webSearch, '搜索源');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {dialogue.pending && !busy && <span>新问题范围</span>}
        <select
          aria-label="检索范围"
          disabled={!!busy}
          value={scope}
          onChange={(event) =>
            dialogue.setScope(
              event.target.value === 'book' ? 'book' : 'library',
            )
          }
          className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1.5"
        >
          {bookId && (
            <option value="book">
              本书{authorized && currentPage ? ` · 第 ${currentPage} 页` : ''}
            </option>
          )}
          <option value="library">全书库</option>
        </select>
        <label title={noteReason} className="flex items-center gap-1">
          <input
            type="checkbox"
            disabled={!!busy || !sub?.noteSearch.available}
            checked={dialogue.notes}
            onChange={(event) => dialogue.setNotes(event.target.checked)}
          />
          笔记
        </label>
        <label title={webReason} className="flex items-center gap-1">
          <input
            type="checkbox"
            disabled={!!busy || !sub?.webSearch.available}
            checked={dialogue.web}
            onChange={(event) => dialogue.setWeb(event.target.checked)}
          />
          联网
        </label>
      </div>
      {free?.available && (
        <p className="text-2xs leading-relaxed text-[var(--qiandu-muted)]">
          {[
            !authorized && '本书未授权，原文和选区不会发送',
            sub?.semanticSearch.available ? '全文与语义检索' : '全文检索',
            noteReason,
            webReason,
            dialogue.web && '将由 AI 根据问题生成搜索词发送给搜索源',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
    </div>
  );
}

export function useDialogueScene(
  dialogue: Dialogue,
  onSaved: (id: string) => void,
) {
  const [insight, setInsight] = useState<{
    message: ChatMessageRecord;
    trigger: HTMLButtonElement;
  }>();
  const [saved, setSaved] = useState(false);
  const { kind, thread, selection, busy, empty, authorized } = dialogue;
  const trace = thread?.openingTrace;
  const quote = selection && (
    <blockquote className="max-h-36 overflow-y-auto rounded-r-xl border-l-2 border-[var(--qiandu-accent)] bg-[var(--qiandu-wash)] p-3 font-serif text-sm">
      第 {selection.physicalPage} 页 · {selection.content}
    </blockquote>
  );
  const saveButton = (message?: ChatMessageRecord) =>
    message?.role === 'user' && (
      <button
        type="button"
        onClick={(event) => {
          setSaved(false);
          setInsight({ message, trigger: event.currentTarget });
        }}
        className="block text-xs text-[var(--qiandu-accent)] hover:underline"
      >
        存为体悟卡
      </button>
    );
  if (kind === 'reflective_dialogue')
    return {
      allowInput: !!thread && !empty,
      modalOpen: !!insight,
      intro: trace && (
        <blockquote className="border-l-2 border-[var(--qiandu-sage)] pl-3 text-xs text-[var(--qiandu-muted)]">
          {trace.chapterTitle} ·{' '}
          {trace.source === 'pause_point'
            ? '上次停顿'
            : trace.source === 'annotation'
              ? '我的批注'
              : '我的划线'}
          <p className="mt-1 line-clamp-3 font-serif text-sm">
            {trace.noteBody || trace.quote}
          </p>
        </blockquote>
      ),
      afterMessage: saveButton,
      controls: (
        <>
          {saveButton(
            dialogue.messages.findLast((message) => message.role === 'user'),
          )}
          {saved && <p role="status">已存为体悟卡</p>}
          {insight && (
            <SaveInsightDialog
              message={insight.message}
              trigger={insight.trigger}
              onCancel={() => setInsight(undefined)}
              onSaved={(id) => {
                setInsight(undefined);
                setSaved(true);
                onSaved(id);
              }}
            />
          )}
        </>
      ),
    };
  if (kind === 'selection_query')
    return {
      allowInput: false,
      modalOpen: false,
      intro: quote,
      afterMessage: () => null,
      controls: thread?.locked && (
        <div className="space-y-2">
          <p>单轮查询已结束，输入已锁定。</p>
          <button
            type="button"
            disabled={!!busy || !authorized}
            onClick={dialogue.fork}
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)] disabled:opacity-40"
          >
            带此片段另开自由对话
          </button>
        </div>
      ),
    };
  return {
    allowInput: kind === 'free_chat',
    modalOpen: false,
    intro:
      quote ??
      (!thread && !busy && (
        <div className="mx-auto mt-12 max-w-60 text-center">
          <p className="font-serif text-lg">想聊聊什么？</p>
          <p className="mt-2 text-xs leading-relaxed text-[var(--qiandu-muted)]">
            可以问这段文字的含义，或从已授权的书中寻找相关段落。点击引用才会跳转。
          </p>
        </div>
      )),
    afterMessage: (message: ChatMessageRecord) => (
      <DialogueJumpCards message={message} />
    ),
    controls: <SearchOptions dialogue={dialogue} />,
  };
}
