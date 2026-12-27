import * as Tooltip from '@radix-ui/react-tooltip';
import { getTermGlossaryEntry } from '../../lib/term-glossary.ts';
export function TermHint({
  term,
  className = '',
}: {
  term: string;
  className?: string;
}) {
  const entry = getTermGlossaryEntry(term);
  if (!entry) return null;
  return (
    <Tooltip.Provider>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            className={
              'inline-flex h-5 w-5 items-center justify-center rounded-full text-xs text-[var(--qiandu-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
              className
            }
            aria-label={'什么是「' + entry.label + '」'}
          >
            ⓘ
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            sideOffset={5}
            className="z-50 max-w-xs rounded-lg bg-[var(--qiandu-ink)] px-3 py-2 text-xs text-[var(--qiandu-paper)] shadow-lg"
            role="tooltip"
          >
            {entry.summary}
            <Tooltip.Arrow />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
