import type {
  BookChapterSummary,
  CapabilityReasonCode,
  QuoteAnchor,
  ReadingMode,
} from '@qiandu/shared';
import { reasonText } from '../../lib/error-messages.ts';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import type { ActiveReadingBeat } from './companion/active-beat.ts';
import { CompanionDialoguePanel } from './companion/CompanionDialoguePanel.tsx';

interface CompanionTabPanelProps {
  readonly bookId: string;
  readonly chapters?: readonly BookChapterSummary[];
  readonly viewportChapterId?: string | null;
  readonly currentPhysicalPage?: number;
  readonly readingMode?: ReadingMode;
  readonly isOffline?: boolean;
  readonly quietReason?: CapabilityReasonCode | null;
  readonly onJumpToAnchor: (anchor: QuoteAnchor, firstLine?: boolean) => void;
  readonly onJumpToPage?: (physicalPage: number) => void;
  readonly onActiveBeatChange?: (beat: ActiveReadingBeat | null) => void;
}

export function CompanionTabPanel({
  bookId,
  chapters = [],
  viewportChapterId = null,
  currentPhysicalPage = 1,
  readingMode = 'cognitive',
  isOffline = false,
  quietReason = null,
  onJumpToAnchor,
  onJumpToPage,
  onActiveBeatChange,
}: CompanionTabPanelProps) {
  if (isOffline) {
    return (
      <section
        data-companion-offline="true"
        className="space-y-2 rounded-xl bg-[var(--qiandu-wash)] p-4 leading-relaxed"
      >
        <h3 className="font-serif text-base">离线只读模式</h3>
        <p className="text-xs text-[var(--qiandu-muted)]">
          离线状态下暂不可使用伴读对话，仍可阅读正文、查看缓存页与只读笔记。
        </p>
      </section>
    );
  }
  return (
    <section
      data-companion-mode="dialogue"
      data-companion-quiet={quietReason ?? undefined}
      className={quietReason ? 'space-y-3' : 'contents'}
    >
      {quietReason && (
        <section
          data-companion-quiet-notice="true"
          className="space-y-2 rounded-xl bg-[var(--qiandu-wash)] p-4 leading-relaxed"
        >
          {needsModelSetup(quietReason) ? (
            <AiUnavailableInlineCard />
          ) : (
            <h3 className="font-serif text-base">安静阅读</h3>
          )}
          <p className="text-xs text-[var(--qiandu-muted)]">
            {reasonText[quietReason]}
            ，仍可阅读原文和记录笔记，也可在下方只读回看既有伴读对话与本章总览。
          </p>
        </section>
      )}
      <CompanionDialoguePanel
        bookId={bookId}
        chapters={chapters}
        viewportChapterId={viewportChapterId}
        currentPhysicalPage={currentPhysicalPage}
        readingMode={readingMode}
        isOffline={isOffline}
        quietReason={quietReason}
        onJumpToAnchor={onJumpToAnchor}
        onJumpToPage={onJumpToPage}
        onActiveBeatChange={onActiveBeatChange}
      />
    </section>
  );
}
