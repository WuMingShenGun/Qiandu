import type {
  CheckpointMessageIntent,
  CheckpointThreadView,
  QuoteAnchor,
} from '@qiandu/shared';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';
import {
  CompanionAiCard,
  CompanionUserBubble,
} from './CompanionChatMessage.tsx';

const readerIntentLabel: Partial<Record<CheckpointMessageIntent, string>> = {
  answer: '我的回答',
  followup: '追问',
  supplement_regrade: '补充',
};

export function CheckpointThreadMessages({
  thread,
  busy,
  onJump,
  onBacktrack,
}: {
  thread: CheckpointThreadView;
  busy: boolean;
  onJump: (anchor: QuoteAnchor) => void;
  onBacktrack: (messageId: string) => void;
}) {
  if (!thread.messages.length) return null;
  return (
    <div data-checkpoint-messages="" className="space-y-3">
      {thread.messages.map((message) =>
        message.role === 'user' ? (
          <CompanionUserBubble
            key={message.id}
            messageId={message.id}
            messageIntent={message.intent}
            label={readerIntentLabel[message.intent] ?? '我的回答'}
            content={message.content}
            action={
              <button
                type="button"
                data-checkpoint-backtrack={message.id}
                disabled={busy}
                className="shrink-0 text-2xs text-[var(--qiandu-accent)] hover:underline disabled:opacity-50"
                onClick={() => onBacktrack(message.id)}
              >
                从此回溯
              </button>
            }
          />
        ) : (
          <CompanionAiCard
            key={message.id}
            messageId={message.id}
            messageIntent={message.intent}
          >
            <ThoughtBlock thought={message.thought} subtle />
            {message.content && <SafeMarkdown>{message.content}</SafeMarkdown>}
            {message.evidenceAnchors.map((anchor, index) => (
              <CitationBlock
                key={`${anchor.physicalPage}-${anchor.startOffset}-${index}`}
                anchor={anchor}
                onJumpToAnchor={onJump}
              />
            ))}
          </CompanionAiCard>
        ),
      )}
    </div>
  );
}
