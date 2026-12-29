import { useMemo, type ReactNode } from 'react';
import type { ChatMessageRecord } from '@qiandu/shared';
import {
  DialogueAssistantBubble,
  DialogueExecutionFooter,
  DialogueMessage,
  DialogueUserBubble,
} from '../shared/dialogue/DialogueBubblePrimitives.tsx';
import { DialogueScrollList } from '../shared/dialogue/DialogueScrollList.tsx';
import type { Dialogue } from './useDialogue.ts';

export function DialogueMessageList({
  dialogue,
  afterMessage,
  children,
}: {
  dialogue: Dialogue;
  afterMessage: (message: ChatMessageRecord) => ReactNode;
  children: ReactNode;
}) {
  const {
    messages,
    partial,
    partialThought,
    searchingQueries,
    pending,
    busy,
    empty,
    kind,
  } = dialogue;
  const visible = useMemo(
    () =>
      messages.filter(
        (message) => kind !== 'selection_query' || message.role !== 'user',
      ),
    [messages, kind],
  );
  const showPending =
    !!pending &&
    kind !== 'selection_query' &&
    messages.at(-1)?.requestId !== pending.requestId;
  return (
    <DialogueScrollList
      items={visible}
      getKey={(message) => message.id}
      ariaLabel="对话消息"
      intro={children}
      empty={empty && <p className="text-[var(--qiandu-muted)]">{empty}</p>}
      pending={
        showPending ? <DialogueUserBubble content={pending.content} /> : null
      }
      pendingKey={showPending ? pending.requestId : null}
      loadingKey={busy ? `${busy}:${searchingQueries.join('/')}` : null}
      loading={
        busy && !partial && !partialThought ? (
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
        ) : null
      }
      partialThought={partialThought}
      partialText={partial}
      streaming={busy === 'sending'}
      afterMessage={afterMessage}
      renderMessage={(message, after) => (
        <DialogueMessage>
          {message.role === 'user' ? (
            <>
              <DialogueUserBubble content={message.content} />
              {after}
              <DialogueExecutionFooter
                meta={message.modelMeta}
                usage={message.usage}
              />
            </>
          ) : (
            <DialogueAssistantBubble
              content={message.content}
              thought={message.thought}
              after={after}
              footer={
                <DialogueExecutionFooter
                  meta={message.modelMeta}
                  usage={message.usage}
                />
              }
            />
          )}
        </DialogueMessage>
      )}
    />
  );
}
