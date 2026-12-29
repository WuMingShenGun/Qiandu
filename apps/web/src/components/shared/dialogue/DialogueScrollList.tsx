import { Fragment, useLayoutEffect, useRef, type ReactNode } from 'react';
import { SafeMarkdown } from '../SafeMarkdown.tsx';
import { ThoughtBlock } from '../ThoughtBlock.tsx';

const defaultListClassName =
  'space-y-5 px-5 py-4 text-sm leading-relaxed [overflow-wrap:anywhere]';

interface DialogueScrollListProps<Item> {
  readonly items: readonly Item[];
  readonly getKey: (item: Item) => string;
  readonly renderMessage: (item: Item, after: ReactNode) => ReactNode;
  readonly afterMessage?: (item: Item) => ReactNode;
  readonly intro?: ReactNode;
  readonly empty?: ReactNode;
  readonly pending?: ReactNode;
  readonly pendingKey?: string | null;
  readonly loading?: ReactNode;
  readonly loadingKey?: string | null;
  readonly partialThought?: string;
  readonly partialText?: string;
  readonly streaming?: boolean;
  readonly scrollKey?: string | number | null;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export function DialogueScrollList<Item>({
  items,
  getKey,
  renderMessage,
  afterMessage,
  intro,
  empty,
  pending,
  pendingKey = null,
  loading,
  loadingKey = null,
  partialThought,
  partialText,
  streaming = false,
  scrollKey = null,
  ariaLabel = '对话消息',
  className = defaultListClassName,
}: DialogueScrollListProps<Item>) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const scroller = list.current?.closest<HTMLElement>(
      '[data-dialogue-scroll]',
    );
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [items, partialText, partialThought, pendingKey, loadingKey, scrollKey]);
  return (
    <div ref={list} role="log" aria-label={ariaLabel} className={className}>
      {intro}
      {empty}
      {items.map((item) => (
        <Fragment key={getKey(item)}>
          {renderMessage(item, afterMessage?.(item) ?? null)}
        </Fragment>
      ))}
      {pending}
      <ThoughtBlock thought={partialThought} streaming={streaming} />
      {partialText && <SafeMarkdown>{partialText}</SafeMarkdown>}
      {loading}
    </div>
  );
}
