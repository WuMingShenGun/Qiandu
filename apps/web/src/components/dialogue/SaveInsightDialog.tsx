import * as Dialog from '@radix-ui/react-dialog';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ChatMessageRecord } from '@qiandu/shared';
import { chatClient } from '../../lib/chat-client.ts';

export function SaveInsightDialog({
  message,
  trigger,
  onCancel,
  onSaved,
}: {
  message: ChatMessageRecord;
  trigger: HTMLButtonElement;
  onCancel: () => void;
  onSaved: (id: string) => void;
}) {
  const [body, setBody] = useState(
    message.role === 'user' ? message.content : '',
  );
  const [error, setError] = useState('');
  const [drawer] = useState(() =>
    trigger.closest<HTMLElement>('[data-dialogue-host]'),
  );
  const [busy, setBusy] = useState(false);
  const work = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => work.current?.abort(), []);
  if (message.role !== 'user') return null;
  async function save() {
    if (work.current || !body.trim()) return;
    const controller = new AbortController();
    work.current = controller;
    setBusy(true);
    try {
      const { note } = await chatClient.saveInsight(
        message.threadId,
        { messageId: message.id, body },
        controller.signal,
      );
      if (!controller.signal.aborted) onSaved(note.bookId);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '保存失败');
        work.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-[70] bg-black/30" />
        <Dialog.Content
          data-dialogue-surface="true"
          data-qiandu-font-scope="sidebar"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!drawer?.isConnected) return;
            if (drawer.contains(trigger))
              trigger.focus({ preventScroll: true });
            if (document.activeElement !== trigger)
              drawer.focus({ preventScroll: true });
          }}
          className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-[71] w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 space-y-3 rounded-2xl bg-[var(--qiandu-surface)] p-5 text-sm text-[var(--qiandu-ink)] shadow-xl"
        >
          <Dialog.Title className="font-serif text-lg font-semibold">
            存为体悟卡
          </Dialog.Title>
          <Dialog.Description>
            只带入你说过的话，可在保存前修改。
          </Dialog.Description>
          <textarea
            aria-label="体悟卡正文"
            disabled={busy}
            rows={6}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
          />
          {error && <p role="alert">{error}</p>}
          <div className="flex justify-end gap-4">
            <button type="button" disabled={busy} onClick={onCancel}>
              取消
            </button>
            <button
              type="button"
              disabled={!body.trim() || busy}
              onClick={save}
              className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-[var(--qiandu-contrast)]"
            >
              保存
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
