import type {
  CheckpointMessageIntent,
  CheckpointMessageRecord,
  CheckpointThreadView,
  QuoteAnchor,
} from '@qiandu/shared';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';

const readerIntentLabel: Partial<Record<CheckpointMessageIntent, string>> = {
  answer: '我的回答',
  followup: '追问',
  supplement_regrade: '补充',
};

function readerLine(message: CheckpointMessageRecord) {
  const label =
    (message.role === 'user' ? readerIntentLabel[message.intent] : null) ??
    '我的回答';
  return `${label} · ${message.content}`;
}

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
          <div
            key={message.id}
            data-checkpoint-message={message.id}
            data-message-intent={message.intent}
            className="space-y-1 rounded-lg bg-[var(--qiandu-wash)] px-3 py-2"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="min-w-0 whitespace-pre-wrap text-sm text-[var(--qiandu-ink)]">
                {readerLine(message)}
              </p>
              <button
                type="button"
                data-checkpoint-backtrack={message.id}
                disabled={busy}
                className="shrink-0 text-xs text-[var(--qiandu-accent)] hover:underline disabled:opacity-50"
                onClick={() => onBacktrack(message.id)}
              >
                从此回溯
              </button>
            </div>
          </div>
        ) : (
          <div
            key={message.id}
            data-checkpoint-message={message.id}
            data-message-intent={message.intent}
            className="space-y-2 rounded-lg border border-[var(--qiandu-border)] px-3 py-2"
          >
            <ThoughtBlock thought={message.thought} />
            {message.content && <SafeMarkdown>{message.content}</SafeMarkdown>}
            {message.evidenceAnchors.map((anchor, index) => (
              <CitationBlock
                key={`${anchor.physicalPage}-${anchor.startOffset}-${index}`}
                anchor={anchor}
                onJumpToAnchor={onJump}
              />
            ))}
          </div>
        ),
      )}
    </div>
  );
}
