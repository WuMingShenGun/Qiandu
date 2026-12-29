import type { ReactNode } from 'react';
import { needsModelSetup } from '../AiUnavailableInlineCard.tsx';
import { DialogueInputBar } from '../shared/dialogue/DialogueInputBar.tsx';
import type { Dialogue } from './useDialogue.ts';

export function DialogueComposer({
  dialogue,
  children,
  allowInput,
}: {
  dialogue: Dialogue;
  children: ReactNode;
  allowInput: boolean;
}) {
  const {
    busy,
    error,
    blocked,
    draft,
    focusDraftSeq,
    send,
    setDraft,
    cancel,
    retry,
    refreshCapabilities,
    free,
    models,
    kind,
    pending,
    scope,
    authorized,
    retryPage,
  } = dialogue;
  const unavailable =
    needsModelSetup(free?.reason) || (!!free?.available && models.length === 0);
  const retryDetail =
    kind === 'free_chat' && pending ? (
      <span>
        · 重试范围：{scope === 'library' ? '全书库' : '本书'}
        {authorized && retryPage ? ` · 第 ${retryPage} 页` : ''}{' '}
      </span>
    ) : null;
  return (
    <DialogueInputBar
      value={draft}
      onChange={setDraft}
      onSend={send}
      onCancel={cancel}
      busy={!!busy}
      sending={busy === 'sending'}
      allowInput={allowInput}
      disabled={!!blocked}
      error={error}
      retryDetail={retryDetail}
      onRetry={retry}
      retryDisabled={!!busy || (!!pending && !!blocked)}
      blocked={blocked}
      onRefreshBlocked={refreshCapabilities}
      unavailable={unavailable}
      unavailableControls={kind === 'reflective_dialogue' ? children : null}
      extraControls={children}
      focusDraftSeq={focusDraftSeq}
    />
  );
}
