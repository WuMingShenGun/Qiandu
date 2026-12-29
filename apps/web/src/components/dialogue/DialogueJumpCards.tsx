import type { ChatMessageRecord } from '@qiandu/shared';
import {
  JumpCardList,
  jumpToCardTarget,
} from '../shared/dialogue/JumpCardList.tsx';
import { useDialogueDrawer } from './DialogueDrawerProvider.tsx';

export function DialogueJumpCards({ message }: { message: ChatMessageRecord }) {
  const { close } = useDialogueDrawer();
  return (
    <JumpCardList
      jumpCards={message.jumpCards}
      webSearchQueries={message.webSearchQueries}
      webSources={message.webSources}
      onJumpCard={(card) => {
        close();
        jumpToCardTarget(card);
      }}
    />
  );
}
