import { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { RegionAnchor } from '@qiandu/shared';
import type { RegionTool } from './usePdfRegionTool.ts';
import { notesClient } from '../../lib/notes-client.ts';
import { ApiClientError } from '../../lib/auth-client.ts';
import { formatApiErrorMessage } from '../../lib/error-messages.ts';

export function RegionActions({
  tool,
  bookId,
  anchor,
}: {
  tool: RegionTool;
  bookId: string;
  anchor: RegionAnchor;
}) {
  const [mode, setMode] = useState<'actions' | 'edit' | 'explain'>('actions');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<AbortController | null>(null);
  const [clientId] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
  );
  useEffect(() => () => current.current?.abort(), []);
  async function run(explain: boolean) {
    if (current.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    setError('');
    setBusy(true);
    try {
      if (explain) {
        setMode('explain');
        setBody('');
        await notesClient.queryRegionVisual(
          bookId,
          { physicalPage: anchor.physicalPage, regionBox: anchor.regionBox },
          (text) => {
            if (!signal.aborted) setBody((prev) => prev + text);
          },
          signal,
        );
      } else {
        await tool.save(anchor, body, clientId);
        if (!signal.aborted) tool.exit();
      }
    } catch (err) {
      if (signal.aborted) return;
      if (explain) setMode('actions');
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : formatApiErrorMessage({ fallback: '操作失败，请重试' }).userMessage,
      );
    } finally {
      current.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  return createPortal(
    <section
      role="region"
      aria-label="选区操作"
      className="fixed inset-x-3 bottom-16 z-50 mx-auto max-h-[55vh] w-fit max-w-[min(32rem,94vw)] space-y-3 overflow-auto rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 text-sm text-[var(--qiandu-ink)] shadow-xl"
      onClick={(e) => e.stopPropagation()}
    >
      {mode === 'edit' && (
        <textarea
          autoFocus
          rows={4}
          aria-label="附图批注"
          placeholder="写下你的批注…"
          className="block w-80 max-w-full resize-y rounded border p-2"
          disabled={busy}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      )}
      {mode === 'explain' && (
        <p
          aria-live="polite"
          className="max-h-[32vh] overflow-auto whitespace-pre-wrap"
        >
          {body || (busy ? '正在解读…' : '未收到解读内容')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[var(--qiandu-warn-text)]">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3 text-[var(--qiandu-accent)]">
        {mode === 'actions' ? (
          <>
            <button type="button" onClick={() => void run(true)}>
              AI 解读此图表/公式
            </button>
            <button
              type="button"
              onClick={() => {
                setBody('');
                setError('');
                setMode('edit');
              }}
            >
              添加附图批注
            </button>
          </>
        ) : (
          <button
            type="button"
            className="disabled:opacity-50"
            disabled={busy || !body.trim()}
            onClick={() => void run(false)}
          >
            {mode === 'edit' ? '保存批注' : '将解读连同截图存为批注'}
          </button>
        )}
        <button
          type="button"
          disabled={busy && mode === 'edit'}
          className="text-[var(--qiandu-muted)]"
          onClick={tool.exit}
        >
          取消
        </button>
      </div>
    </section>,
    document.body,
  );
}
