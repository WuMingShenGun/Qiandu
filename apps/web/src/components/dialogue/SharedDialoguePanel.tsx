import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ChatThreadRecord } from '@qiandu/shared';
import {
  useDialogueDrawer,
  type Destination,
} from './DialogueDrawerProvider.tsx';
import { DialoguePageJumpScope } from '../shared/MarkdownPageJumpContext.tsx';
import { DeleteThreadDialog } from './DeleteThreadDialog.tsx';
import { DialogueComposer } from './DialogueComposer.tsx';
import { DialogueMessageList } from './DialogueMessageList.tsx';
import { useDialogueScene } from './DialogueScenes.tsx';
import { DialogueThreadHeader } from './DialogueThreadHeader.tsx';
import { useDialogue } from './useDialogue.ts';

interface Props {
  readonly bookId?: string;
  readonly page?: number;
  readonly onSaved: (id: string) => void;
  readonly onModalOpenChange?: (open: boolean) => void;
  readonly showFontSizeControls?: boolean;
}

export function SharedDialoguePanel({
  bookId,
  page,
  onSaved,
  onModalOpenChange,
  showFontSizeControls = false,
}: Props) {
  const { request, close } = useDialogueDrawer();
  const [initial] = useState(request);
  const [initialDestination] = useState<Destination>(
    () => initial.target ?? { kind: 'free_chat' },
  );
  const dialogue = useDialogue(initialDestination, bookId, page);
  const scene = useDialogueScene(dialogue, onSaved);
  const [deleteTarget, setDeleteTarget] = useState<ChatThreadRecord | null>(
    null,
  );
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const seenSeq = useRef(initial.seq);
  const onRequest = useEffectEvent((next: Destination) => {
    dialogue.startDestination(next);
  });
  useEffect(() => {
    if (request.seq === seenSeq.current) return;
    seenSeq.current = request.seq;
    if (request.target) onRequest(request.target);
  }, [request]);
  const modalOpen = scene.modalOpen || deleteTarget !== null;
  useEffect(() => {
    onModalOpenChange?.(modalOpen);
  }, [modalOpen, onModalOpenChange]);
  useEffect(() => () => onModalOpenChange?.(false), [onModalOpenChange]);
  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await dialogue.deleteThread(deleteTarget.id);
      setDeleteTarget(null);
    } catch (failure) {
      setDeleteError(
        failure instanceof Error ? failure.message : '删除失败，请重试。',
      );
    } finally {
      setDeleting(false);
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col text-sm">
      <div
        data-dialogue-scroll="true"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
      >
        <DialogueThreadHeader
          dialogue={dialogue}
          showFontSizeControls={showFontSizeControls}
          onRequestDelete={() => {
            if (!dialogue.thread) return;
            setDeleteError('');
            setDeleteTarget(dialogue.thread);
          }}
        />
        <DialoguePageJumpScope
          bookId={dialogue.bookId}
          onBeforeNavigate={close}
        >
          <DialogueMessageList
            dialogue={dialogue}
            afterMessage={scene.afterMessage}
          >
            {scene.intro}
          </DialogueMessageList>
        </DialoguePageJumpScope>
      </div>
      <DialogueComposer dialogue={dialogue} allowInput={scene.allowInput}>
        {scene.controls}
      </DialogueComposer>
      <DeleteThreadDialog
        thread={deleteTarget}
        busy={deleting}
        error={deleteError}
        onCancel={() => {
          if (deleting) return;
          setDeleteTarget(null);
          setDeleteError('');
        }}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
