import { useMemo, useState } from 'react';
import { termGlossary } from '../../lib/term-glossary.ts';
import { TermHint } from '../shared/TermHint.tsx';
export function GlossarySettingsPanel() {
  const [query, setQuery] = useState('');
  const entries = useMemo(
    () =>
      termGlossary.filter((entry) =>
        (entry.label + entry.summary + entry.group).includes(query),
      ),
    [query],
  );
  return (
    <section aria-labelledby="glossary-heading" className="space-y-5">
      <div>
        <h2 id="glossary-heading" className="font-serif text-xl">
          术语说明
        </h2>
        <p className="mt-1 text-sm text-[var(--qiandu-muted)]">
          查看阅读和复习中常用词语的含义。
        </p>
      </div>
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="搜索术语"
        aria-label="搜索术语"
        className="w-full rounded-lg border border-[var(--qiandu-border)] bg-transparent px-3 py-2 text-sm"
      />
      {entries.map((entry) => (
        <article
          key={entry.key}
          className="rounded-xl border border-[var(--qiandu-border)] p-4"
        >
          <div className="flex items-center gap-1 font-medium">
            {entry.label}
            <TermHint term={entry.key} />
          </div>
          <p className="mt-1 text-sm text-[var(--qiandu-muted)]">
            {entry.summary}
          </p>
          <p className="mt-2 text-xs text-[var(--qiandu-muted)]">
            {entry.group}
          </p>
        </article>
      ))}
    </section>
  );
}
