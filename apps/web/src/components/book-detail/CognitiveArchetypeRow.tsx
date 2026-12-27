import { useEffect, useRef, useState } from 'react';
import {
  COGNITIVE_ARCHETYPES,
  type BookSummary,
  type CognitiveArchetype,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';

const COGNITIVE_ARCHETYPE_LABELS: Readonly<Record<CognitiveArchetype, string>> =
  {
    system_tech: '系统技术',
    argument_history: '论证历史',
    methodology: '方法实践',
    conceptual_theory: '概念理论',
    general: '通用社科',
  };

interface CognitiveArchetypeRowProps {
  readonly bookId: string;
  readonly cognitiveArchetype: CognitiveArchetype;
  readonly archetypeConfirmed: boolean;
  readonly offline: boolean;
  readonly onChanged?: (book: BookSummary) => void;
}

export function CognitiveArchetypeRow({
  bookId,
  cognitiveArchetype,
  archetypeConfirmed,
  offline,
  onChanged,
}: CognitiveArchetypeRowProps) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);

  useEffect(
    () => () => {
      mutation.current?.abort();
      mutation.current = null;
    },
    [bookId],
  );

  useEffect(() => {
    if (editing) {
      selectRef.current?.focus();
    }
  }, [editing]);

  async function save(nextArchetype: CognitiveArchetype) {
    if (offline || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await libraryClient.updateBookMetadata(
        bookId,
        { cognitiveArchetype: nextArchetype },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      onChanged?.(updated);
      setEditing(false);
      setNotice('已保存，将在下次备课或重跑出题时生效');
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(caught instanceof Error ? caught.message : '保存失败。');
      }
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setBusy(false);
      }
    }
  }

  const label = COGNITIVE_ARCHETYPE_LABELS[cognitiveArchetype];
  const statusSuffix = archetypeConfirmed
    ? '（点此修改）'
    : '（自动识别，点此修改）';

  if (offline) {
    return (
      <div>
        <dt className="text-[var(--qiandu-muted)]">体裁</dt>
        <dd className="mt-1 font-medium text-[var(--qiandu-muted)]">
          体裁：{label}
        </dd>
      </div>
    );
  }

  return (
    <div>
      <dt className="text-[var(--qiandu-muted)]">体裁</dt>
      <dd className="mt-1 space-y-1.5">
        {editing ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              ref={selectRef}
              aria-label="选择认知体裁"
              value={cognitiveArchetype}
              disabled={busy}
              onChange={(event) =>
                void save(event.target.value as CognitiveArchetype)
              }
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              {COGNITIVE_ARCHETYPES.map((value) => (
                <option key={value} value={value}>
                  {COGNITIVE_ARCHETYPE_LABELS[value]}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing(false)}
              className="rounded border border-[var(--qiandu-border)] px-2 py-0.5 text-[11px] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
            >
              取消
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNotice(null);
              setError(null);
              setEditing(true);
            }}
            className="text-left font-medium text-[var(--qiandu-ink)] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--qiandu-accent)] disabled:opacity-50"
          >
            体裁：{label}
            {statusSuffix}
          </button>
        )}
        {notice && (
          <p role="status" className="text-[11px] text-[var(--qiandu-sage)]">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="text-[11px] text-[var(--qiandu-danger)]">
            {error}
          </p>
        )}
      </dd>
    </div>
  );
}
