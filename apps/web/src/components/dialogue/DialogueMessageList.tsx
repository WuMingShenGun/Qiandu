import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { ChatMessageRecord } from '@qiandu/shared';
import { reasoningLabels } from '../shared/reasoning-labels.ts';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';
import type { Dialogue } from './useDialogue.ts';

function Execution({ message }: { message: ChatMessageRecord }) {
  const { modelMeta: meta, usage } = message;
  if (!meta || !usage) return null;
  return (
    <footer className="text-2xs leading-relaxed text-[var(--qiandu-muted)]">
      {meta.providerName} · {meta.modelId} · 思考
      {meta.reasoningLevel ? reasoningLabels[meta.reasoningLevel] : '默认'}
      <div>
        {usage.usageEstimated ? '估算 ' : ''}Token · 输入 {usage.inputTokens} ·
        输出 {usage.outputTokens} · 缓存命中 {usage.cacheHitTokens} · 缓存写入{' '}
        {usage.cacheWriteTokens}
      </div>
    </footer>
  );
}
const bubble =
  'ml-auto w-fit max-w-[91%] rounded-2xl rounded-br-sm bg-[var(--qiandu-wash)] px-3 py-2.5 whitespace-pre-wrap';
export function DialogueMessageList({
  dialogue,
  afterMessage,
  children,
}: {
  dialogue: Dialogue;
  afterMessage: (message: ChatMessageRecord) => ReactNode;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const {
    messages,
    partial,
    partialThought,
    searchingQueries,
    pending,
    busy,
    empty,
  } = dialogue;
  useLayoutEffect(() => {
    const scroller = list.current?.closest<HTMLElement>(
      '[data-dialogue-scroll]',
    );
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [messages, partial, partialThought, searchingQueries, pending]);
  return (
    <div
      ref={list}
      role="log"
      aria-label="对话消息"
      className="space-y-5 px-5 py-4 text-sm leading-relaxed [overflow-wrap:anywhere]"
    >
      {children}
      {empty && <p className="text-[var(--qiandu-muted)]">{empty}</p>}
      {messages
        .filter(
          (message) =>
            dialogue.kind !== 'selection_query' || message.role !== 'user',
        )
        .map((message) => (
          <article
            key={message.id}
            className="space-y-2"
            data-message-role={message.role}
          >
            {message.role === 'user' ? (
              <div className={bubble}>{message.content}</div>
            ) : (
              <>
                <ThoughtBlock thought={message.thought} />
                <SafeMarkdown>{message.content}</SafeMarkdown>
              </>
            )}
            {afterMessage(message)}
            <Execution message={message} />
          </article>
        ))}
      {pending &&
        dialogue.kind !== 'selection_query' &&
        messages.at(-1)?.requestId !== pending.requestId && (
          <div className={bubble}>{pending.content}</div>
        )}
      <ThoughtBlock thought={partialThought} streaming={busy === 'sending'} />
      {partial && <SafeMarkdown>{partial}</SafeMarkdown>}
      {busy && !partial && !partialThought && (
        <p
          role="status"
          className="animate-pulse text-xs text-[var(--qiandu-muted)]"
        >
          {busy === 'sending'
            ? searchingQueries.length > 0
              ? `正在检索：${searchingQueries.join(' / ')}`
              : '正在思考…'
            : '正在打开对话…'}
        </p>
      )}
    </div>
  );
}
