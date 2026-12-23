import type { ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';

export function CompanionUserBubble({
  label,
  content,
  action,
  messageId,
  messageIntent,
}: {
  label: string;
  content: string;
  action?: ReactNode;
  messageId?: string;
  messageIntent?: string;
}) {
  return (
    <div
      data-checkpoint-message={messageId}
      data-message-intent={messageIntent}
      className="flex justify-end"
    >
      <div
        data-companion-user-bubble=""
        className="max-w-[88%] min-w-0 space-y-1 rounded-2xl rounded-tr-sm border border-[var(--qiandu-accent)]/20 bg-[var(--qiandu-tint)] px-3 py-2 text-[var(--qiandu-ink)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs">
          <span className="font-medium text-[var(--qiandu-muted)]">
            {label}
          </span>
          {action}
        </div>
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--qiandu-ink)] [overflow-wrap:anywhere]">
          {content}
        </p>
      </div>
    </div>
  );
}

export function CompanionAiCard({
  children,
  messageId,
  messageIntent,
  streaming = false,
}: {
  children: ReactNode;
  messageId?: string;
  messageIntent?: string;
  streaming?: boolean;
}) {
  return (
    <div
      data-checkpoint-message={messageId}
      data-message-intent={messageIntent}
      data-checkpoint-streaming={streaming ? '' : undefined}
      data-companion-ai-card=""
      className="space-y-2 rounded-xl rounded-tl-sm border border-[var(--qiandu-border)] border-l-[3px] border-l-[var(--qiandu-accent)] bg-[var(--qiandu-wash)]/55 px-3.5 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--qiandu-accent)]">
        <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>AI 伴读</span>
      </div>
      {children}
    </div>
  );
}

export function CompanionStreamingCard({
  thought,
  feedback,
  status,
  onCancel,
}: {
  thought?: string | null;
  feedback?: string | null;
  status?: string | null;
  onCancel?: () => void;
}) {
  return (
    <CompanionAiCard streaming>
      <ThoughtBlock thought={thought} streaming subtle />
      {feedback && <SafeMarkdown>{feedback}</SafeMarkdown>}
      <p
        role="status"
        className="animate-pulse text-xs text-[var(--qiandu-muted)]"
      >
        {status || '正在生成…'}
      </p>
      <button
        type="button"
        className="text-[var(--qiandu-accent)] hover:underline disabled:opacity-50"
        onClick={onCancel}
      >
        停止生成
      </button>
    </CompanionAiCard>
  );
}
