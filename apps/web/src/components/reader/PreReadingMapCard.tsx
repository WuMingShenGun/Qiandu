import { useState } from 'react';
import type {
  PreReadingMapView,
  PreReadingStanceAnswer,
  PreReadingStanceKey,
} from '@qiandu/shared';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';

interface PreReadingMapCardProps {
  map: PreReadingMapView | null;
  stanceAnswer: PreReadingStanceAnswer | null;
  reclaimExempt: boolean;
  busy: boolean;
  onStance: (key: PreReadingStanceKey, reason: string) => void;
  onSkip: () => void;
}

export function PreReadingMapCard({
  map,
  stanceAnswer,
  reclaimExempt,
  busy,
  onStance,
  onSkip,
}: PreReadingMapCardProps) {
  const [selectedKey, setSelectedKey] = useState<PreReadingStanceKey | null>(
    stanceAnswer?.stanceKey ?? null,
  );
  const [reason, setReason] = useState(stanceAnswer?.reason ?? '');
  const [prevAnswerAt, setPrevAnswerAt] = useState<string | null>(
    stanceAnswer?.answeredAt ?? null,
  );

  if ((stanceAnswer?.answeredAt ?? null) !== prevAnswerAt) {
    setPrevAnswerAt(stanceAnswer?.answeredAt ?? null);
    setSelectedKey(stanceAnswer?.stanceKey ?? null);
    setReason(stanceAnswer?.reason ?? '');
  }

  if (!map) {
    return (
      <div className="space-y-3 border-t border-[var(--qiandu-border)] pt-3 text-sm">
        <p className="text-[var(--qiandu-muted)]">
          本章暂无读前设问，可直接开始阅读
        </p>
        <div className="flex justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={onSkip}
            className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            开始阅读
          </button>
        </div>
      </div>
    );
  }

  const activeKey = selectedKey;
  const savedLabel = stanceAnswer
    ? stanceAnswer.reason.trim()
      ? `我的读前直觉：${stanceAnswer.stanceKey} · ${stanceAnswer.reason.trim()}`
      : `我的读前直觉：${stanceAnswer.stanceKey}`
    : null;

  return (
    <div className="space-y-4 border-t border-[var(--qiandu-border)] pt-3">
      {map.questions.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-[var(--qiandu-sage)]">
            带着下面 {map.questions.length} 条设问进入正文，只看不答
          </p>
          <ol className="space-y-2.5 text-sm">
            {map.questions.map((question, index) => (
              <li
                key={question.questionKey}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0 font-mono text-xs text-[var(--qiandu-muted)]">
                    {index + 1}.
                  </span>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <SafeMarkdown>{question.stem}</SafeMarkdown>
                    {question.whyItMatters && (
                      <details className="text-xs text-[var(--qiandu-muted)]">
                        <summary className="cursor-pointer select-none hover:text-[var(--qiandu-ink)]">
                          为什么值得想一想
                        </summary>
                        <p className="mt-1 leading-relaxed">
                          {question.whyItMatters}
                        </p>
                      </details>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}

      {map.stance && (
        <div className="space-y-2.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
          <div className="text-sm font-medium">
            <SafeMarkdown>{map.stance.stem}</SafeMarkdown>
          </div>
          {savedLabel && (
            <p className="text-xs text-[var(--qiandu-sage)]">
              {savedLabel}
              {!reclaimExempt && '（读后将对照这段直觉回顾）'}
            </p>
          )}
          <div role="radiogroup" aria-label="立场快选" className="grid gap-2">
            {map.stance.options.map((option) => {
              const checked = activeKey === option.key;
              const label = option.key === 'C' ? '暂无直觉' : option.label;
              return (
                <button
                  key={option.key}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={busy}
                  onClick={() => setSelectedKey(option.key)}
                  className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors disabled:opacity-50 ${
                    checked
                      ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-wash)] font-medium'
                      : 'border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] hover:border-[var(--qiandu-muted)]'
                  }`}
                >
                  <span className="shrink-0 font-mono text-xs text-[var(--qiandu-muted)]">
                    {option.key}.
                  </span>
                  <span className="min-w-0 flex-1">{label}</span>
                </button>
              );
            })}
          </div>
          <input
            type="text"
            aria-label="一句话理由（可选）"
            maxLength={500}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
            placeholder="一句话理由（可选）"
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-sm"
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {map.stance && (
          <button
            type="button"
            disabled={busy || !activeKey}
            onClick={() => {
              if (activeKey) onStance(activeKey, reason);
            }}
            className="rounded-lg border border-[var(--qiandu-accent)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-accent)] disabled:opacity-40"
          >
            记下我的直觉
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={onSkip}
          className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
        >
          开始阅读
        </button>
      </div>
    </div>
  );
}
