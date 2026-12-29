import type { ReactNode } from 'react';
import type { ModelExecutionMeta, TokenUsage } from '@qiandu/shared';
import { reasoningLabels } from '../reasoning-labels.ts';
import { SafeMarkdown } from '../SafeMarkdown.tsx';
import { ThoughtBlock } from '../ThoughtBlock.tsx';

const defaultUserBubbleClassName =
  'ml-auto w-fit max-w-[91%] rounded-2xl rounded-br-sm bg-[var(--qiandu-wash)] px-3 py-2.5 whitespace-pre-wrap';

export function DialogueMessage({
  className = 'space-y-2',
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return <article className={className}>{children}</article>;
}

export function DialogueUserBubble({
  content,
  className,
}: {
  readonly content: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      data-message-role="user"
      className={className ?? defaultUserBubbleClassName}
    >
      {content}
    </div>
  );
}

export function DialogueAssistantBubble({
  content,
  thought,
  streaming = false,
  subtleThought = false,
  after,
  footer,
  className = 'space-y-2',
  children,
}: {
  readonly content?: string;
  readonly thought?: string | null;
  readonly streaming?: boolean;
  readonly subtleThought?: boolean;
  readonly after?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div data-message-role="assistant" className={className}>
      <ThoughtBlock
        thought={thought}
        streaming={streaming}
        subtle={subtleThought}
      />
      {content !== undefined && <SafeMarkdown>{content}</SafeMarkdown>}
      {children}
      {after}
      {footer}
    </div>
  );
}

export function DialogueExecutionFooter({
  meta,
  usage,
}: {
  readonly meta?: Pick<
    ModelExecutionMeta,
    'providerName' | 'modelId' | 'reasoningLevel'
  > | null;
  readonly usage?: TokenUsage | null;
}) {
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
