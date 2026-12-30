import { useEffect, useLayoutEffect, useState } from 'react';
import type { ActiveReadingBeat } from './active-beat.ts';
import type {
  BookChapterSummary,
  CapabilityReasonCode,
  CompanionStanceKey,
  CompanionTurnAction,
  JumpCard,
  QuoteAnchor,
  ReadingMode,
} from '@qiandu/shared';
import { ConfirmDeleteThreadDialog } from '../../shared/dialogue/ConfirmDeleteThreadDialog.tsx';
import { DialogueInputBar } from '../../shared/dialogue/DialogueInputBar.tsx';
import { DialogueScrollList } from '../../shared/dialogue/DialogueScrollList.tsx';
import { DialogueUserBubble } from '../../shared/dialogue/DialogueBubblePrimitives.tsx';
import { jumpToCardTarget } from '../../shared/dialogue/JumpCardList.tsx';
import { CompanionEmptyState } from './CompanionEmptyState.tsx';
import { CompanionMessageCards } from './CompanionMessageCards.tsx';
import { CompanionOverviewDrawer } from './CompanionOverviewDrawer.tsx';
import { CompanionSyncBanners } from './CompanionSyncBanners.tsx';
import { CompanionThreadHeader } from './CompanionThreadHeader.tsx';
import { useCompanionInterjectionBridge } from './companion-interjection-bridge.tsx';
import {
  hintActionLabel,
  hintBarVisible,
  hintProgressLabel,
  jumpCardAnchor,
  lastMainlineAssistantId,
  nextHintTier,
} from './companion-ui-state.ts';
import { describeError, useCompanionThread } from './useCompanionThread.ts';
import { useCompanionLessonUpgrade } from './useCompanionLessonUpgrade.ts';

interface CompanionDialoguePanelProps {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly viewportChapterId: string | null;
  readonly currentPhysicalPage: number;
  readonly readingMode?: ReadingMode;
  readonly isOffline?: boolean;
  readonly quietReason?: CapabilityReasonCode | null;
  readonly onJumpToAnchor: (anchor: QuoteAnchor, firstLine?: boolean) => void;
  readonly onActiveBeatChange?: (beat: ActiveReadingBeat | null) => void;
  readonly onJumpToPage?: (physicalPage: number) => void;
}

export function CompanionDialoguePanel({
  bookId,
  chapters,
  viewportChapterId,
  currentPhysicalPage,
  readingMode = 'cognitive',
  isOffline = false,
  quietReason = null,
  onJumpToAnchor,
  onJumpToPage,
  onActiveBeatChange,
}: CompanionDialoguePanelProps) {
  const thread = useCompanionThread({ bookId, currentPhysicalPage });
  const bridge = useCompanionInterjectionBridge();
  const askInterjection = thread.askInterjection;
  const [draft, setDraft] = useState('');
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const readOnly = quietReason !== null;
  const interacting = thread.busy || thread.mutating || thread.confirming;
  const writeBlocked = readOnly || interacting;
  const lessonUpgrade = useCompanionLessonUpgrade({
    bookId,
    chapterId: thread.cursor?.chapterId,
    needsLessonUpgrade: thread.needsLessonUpgrade,
    refreshThreadDetail: thread.refreshThreadDetail,
  });
  const { activeThreadId, activeBeatSpan, cursor, sendTurn, detail } = thread;
  // Prediction and debrief can carry the same source span as a reading task.
  const reading =
    cursor?.phase === 'beat_reading' && detail?.thread.id === activeThreadId;
  useLayoutEffect(() => {
    if (!onActiveBeatChange) return;
    onActiveBeatChange(
      reading && activeThreadId && activeBeatSpan
        ? {
            threadId: activeThreadId,
            chapterId: cursor.chapterId,
            span: activeBeatSpan,
            onMarkActiveBeatReadDone: writeBlocked
              ? undefined
              : () => void sendTurn({ action: 'read_done' }),
          }
        : null,
    );
    return () => onActiveBeatChange(null);
  }, [
    reading,
    cursor,
    activeThreadId,
    activeBeatSpan,
    writeBlocked,
    sendTurn,
    onActiveBeatChange,
  ]);
  const viewportChapter =
    chapters.find((chapter) => chapter.id === viewportChapterId) ?? null;
  const lastMainlineId = lastMainlineAssistantId(thread.messages);
  const showHintBar = hintBarVisible(thread.cursor?.phase, thread.messages);

  useEffect(() => {
    bridge.register((payload) => {
      if (writeBlocked) return false;
      const excerpt = Array.from(payload.content).slice(0, 180).join('');
      return askInterjection({
        text: `关于这段原文，我想问一下：「${excerpt}」`,
        selectionQuote: {
          content: payload.content,
          physicalPage: payload.physicalPage,
          ...(payload.anchor ? { anchor: payload.anchor } : {}),
        },
        chapterId: viewportChapterId ?? undefined,
      });
    });
    return () => bridge.register(null);
  }, [askInterjection, bridge, viewportChapterId, writeBlocked]);

  const setBridgeBusy = bridge.setBusy;
  useEffect(() => {
    setBridgeBusy(writeBlocked);
    return () => setBridgeBusy(false);
  }, [setBridgeBusy, writeBlocked]);

  function sendText() {
    const text = draft.trim();
    if (
      readOnly ||
      !text ||
      thread.busy ||
      thread.mutating ||
      !thread.activeThreadId
    )
      return;
    setDraft('');
    void thread.sendTurn({ action: 'message', text }).then((ok) => {
      if (!ok) setDraft((current) => (current ? current : text));
    });
  }

  function runAction(
    action: CompanionTurnAction,
    options?: {
      readonly stanceKey?: CompanionStanceKey;
      readonly text?: string;
    },
  ) {
    if (readOnly || thread.busy || thread.mutating) return;
    void thread.sendTurn({ action, ...options });
  }

  async function confirmDelete() {
    const id = thread.activeThread?.id;
    if (readOnly || !id || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await thread.deleteThread(id);
      setDeleteOpen(false);
    } catch (failure) {
      setDeleteError(describeError(failure));
    } finally {
      setDeleting(false);
    }
  }

  function jumpToCurrentPage() {
    if (readOnly || thread.busy || thread.mutating) return;
    void thread.sendTurn({ action: 'jump_to_page' });
  }

  function jumpToCard(card: JumpCard) {
    const anchor = jumpCardAnchor(card);
    if (anchor) {
      onJumpToAnchor(anchor, false);
      return;
    }
    if (card.physicalPage !== null && onJumpToPage)
      onJumpToPage(card.physicalPage);
    else jumpToCardTarget(card);
  }

  function guardWrite(operation: () => void) {
    if (!writeBlocked) operation();
  }

  if (thread.loading && !thread.activeThread) {
    return (
      <section data-companion-dialogue="true">
        <p role="status" className="text-xs text-[var(--qiandu-muted)]">
          正在载入伴读对话…
        </p>
      </section>
    );
  }

  return (
    <section
      data-companion-dialogue="true"
      data-companion-readonly={readOnly ? 'true' : undefined}
      className="space-y-3"
    >
      {thread.activeThread && (
        <>
          <CompanionThreadHeader
            threads={thread.threads}
            activeThread={thread.activeThread}
            cursor={thread.cursor}
            currentPhysicalPage={currentPhysicalPage}
            busy={interacting}
            readOnly={readOnly}
            onSelectThread={(id) => void thread.selectThread(id)}
            onCreateThread={() =>
              guardWrite(
                () => void thread.createThread(viewportChapterId ?? undefined),
              )
            }
            onJumpToCurrentPage={jumpToCurrentPage}
            onRenameThread={(title) =>
              guardWrite(() => void thread.renameThread(title))
            }
            onRequestDelete={() =>
              guardWrite(() => {
                setDeleteError('');
                setDeleteOpen(true);
              })
            }
            onTrackModeChange={(mode) =>
              guardWrite(
                () => void thread.updateThreadSettings({ trackMode: mode }),
              )
            }
            onIntensityChange={(intensity) =>
              guardWrite(() => void thread.updateThreadSettings({ intensity }))
            }
            overviewOpen={overviewOpen}
            onToggleOverview={() => setOverviewOpen((value) => !value)}
          />
          <CompanionSyncBanners
            viewportChapter={viewportChapter}
            cursor={thread.cursor}
            activeBeatSpan={thread.activeBeatSpan}
            currentPhysicalPage={currentPhysicalPage}
            busy={interacting}
            readOnly={readOnly}
            onSwitchChapterHere={() =>
              guardWrite(() => {
                if (viewportChapter)
                  void thread.switchChapter(viewportChapter.id);
              })
            }
            onNewThreadHere={() =>
              guardWrite(() => {
                if (viewportChapter)
                  void thread.createThread(viewportChapter.id);
              })
            }
            onJumpToCurrentPage={jumpToCurrentPage}
            onJumpToPausedPage={onJumpToPage}
            needsLessonUpgrade={lessonUpgrade.needsLessonUpgrade}
            prepAvailable={lessonUpgrade.prepAvailable}
            lessonUpgrading={lessonUpgrade.lessonUpgrading}
            lessonUpgradeError={lessonUpgrade.lessonUpgradeError}
            onUpgradeLesson={() => guardWrite(lessonUpgrade.onUpgradeLesson)}
            onDismissLessonUpgrade={lessonUpgrade.onDismissLessonUpgrade}
          />
          {overviewOpen && (
            <CompanionOverviewDrawer
              bookId={bookId}
              chapterId={thread.cursor?.chapterId ?? viewportChapterId ?? null}
              chapterTitle={thread.cursor?.chapterTitle ?? null}
              readingMode={readingMode}
              isOffline={isOffline}
              busy={writeBlocked}
              readOnly={readOnly}
              onClose={() => setOverviewOpen(false)}
              onPullNote={(note) =>
                guardWrite(() => {
                  setOverviewOpen(false);
                  thread.askInterjection({
                    noteId: note.noteId,
                    text: `我想聊聊这条${
                      note.category === 'disagree' ? '反对' : '疑问'
                    }批注：「${note.body || note.quote || ''}」`,
                    chapterId: viewportChapterId ?? undefined,
                  });
                })
              }
              onJumpToAnchor={(anchor) => onJumpToAnchor(anchor, false)}
            />
          )}
        </>
      )}
      {thread.loadError && (
        <p role="status" className="text-xs text-[var(--qiandu-danger-text)]">
          {thread.loadError}{' '}
          <button
            type="button"
            className="underline"
            onClick={() => void thread.reload()}
          >
            重新载入
          </button>
        </p>
      )}
      {thread.refreshError && (
        <p
          role="status"
          data-companion-refresh-error="true"
          className="text-xs text-[var(--qiandu-danger-text)]"
        >
          {thread.refreshError}{' '}
          <button
            type="button"
            className="underline"
            onClick={() => void thread.retryThreadList()}
          >
            重试刷新
          </button>
        </p>
      )}
      {!thread.activeThread && !thread.loadError && !thread.loading && (
        <CompanionEmptyState
          readOnly={readOnly}
          mutating={thread.mutating}
          currentPhysicalPage={currentPhysicalPage}
          onCreateThread={() =>
            guardWrite(
              () => void thread.createThread(viewportChapterId ?? undefined),
            )
          }
          onCreateThreadAtPage={() =>
            guardWrite(
              () => void thread.createThreadAtPage(currentPhysicalPage),
            )
          }
        />
      )}
      {thread.activeThread && (
        <div className="overflow-hidden rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]">
          {thread.detailLoading && !thread.detail && (
            <p
              role="status"
              className="px-4 py-3 text-xs text-[var(--qiandu-muted)]"
            >
              正在切换伴读对话…
            </p>
          )}
          <div
            data-dialogue-scroll="true"
            className="max-h-[52vh] min-h-40 overflow-y-auto overscroll-contain max-md:max-h-[18dvh] max-md:min-h-24"
          >
            <DialogueScrollList
              items={thread.messages}
              getKey={(message) => message.id}
              ariaLabel="伴读对话消息"
              empty={
                thread.messages.length === 0 ? (
                  <p className="text-xs text-[var(--qiandu-muted)]">
                    这条对话还没有消息。
                  </p>
                ) : null
              }
              renderMessage={(message) => (
                <CompanionMessageCards
                  message={message}
                  cursor={thread.cursor}
                  live={!interacting && message.id === lastMainlineId}
                  busy={writeBlocked}
                  pendingConfirmDraft={
                    thread.detail?.pendingConfirmDraft ?? null
                  }
                  onAction={runAction}
                  onConfirmCard={(options) =>
                    guardWrite(() => void thread.confirmPending(options))
                  }
                  onStartNewThread={(chapterId) =>
                    guardWrite(() => void thread.createThread(chapterId))
                  }
                  onJumpToAnchor={(anchor) => onJumpToAnchor(anchor, true)}
                  onJumpToPage={onJumpToPage}
                  onJumpCard={jumpToCard}
                  onBacktrackMessage={(messageId) =>
                    guardWrite(() => void thread.backtrack(messageId))
                  }
                />
              )}
              pending={
                thread.busy && thread.pendingUserText ? (
                  <DialogueUserBubble content={thread.pendingUserText} />
                ) : null
              }
              pendingKey={thread.busy ? thread.pendingUserText : null}
              partialThought={thread.streamingThought}
              partialText={thread.streamingText}
              streaming={thread.busy}
              loadingKey={thread.busy ? 'companion-thinking' : null}
              loading={
                thread.busy &&
                !thread.streamingText &&
                !thread.streamingThought ? (
                  <p
                    role="status"
                    className="animate-pulse text-xs text-[var(--qiandu-muted)]"
                  >
                    正在思考…
                  </p>
                ) : null
              }
              scrollKey={thread.messages.length}
            />
          </div>
          {thread.notice && (
            <p
              role="status"
              data-companion-notice="true"
              className="px-4 py-1.5 text-xs text-[var(--qiandu-muted)]"
            >
              {thread.notice}
            </p>
          )}
          {!readOnly && showHintBar && thread.cursor && (
            <div
              data-companion-hint-bar="true"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--qiandu-border)] px-4 py-1.5 text-xs"
            >
              <span
                data-companion-hint-progress="true"
                className="text-[var(--qiandu-muted)]"
              >
                当前{hintProgressLabel(thread.cursor.activeHintLevel)}
              </span>
              <button
                type="button"
                data-companion-hint-request="true"
                data-companion-hint-next={nextHintTier(
                  thread.cursor.activeHintLevel,
                )}
                disabled={interacting}
                className="rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-[var(--qiandu-accent)] disabled:opacity-40"
                onClick={() => runAction('request_hint')}
              >
                {hintActionLabel(thread.cursor.activeHintLevel)}
              </button>
            </div>
          )}
          <DialogueInputBar
            value={draft}
            onChange={setDraft}
            onSend={sendText}
            onCancel={thread.cancel}
            busy={interacting}
            sending={thread.busy}
            disabled={writeBlocked}
            error={thread.error}
            ariaLabel="伴读输入"
            placeholder={
              readOnly
                ? '安静阅读模式下暂不可发送消息'
                : '写下你的直觉、回答或问题…（可直接粘贴原文或笔记）'
            }
          />
        </div>
      )}
      <ConfirmDeleteThreadDialog
        open={deleteOpen}
        title="删除这条伴读对话？"
        description="仅删除这条伴读对话与其中的消息，不会删除已确认的回顾记录、复习进度或收获清单。"
        busy={deleting}
        error={deleteError}
        onCancel={() => {
          if (deleting) return;
          setDeleteOpen(false);
          setDeleteError('');
        }}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  );
}
