import { useEffect, useRef, useState } from 'react';
import type {
  BookChapterSummary,
  CompanionStanceKey,
  CompanionThreadDetail,
  CompanionTurnAction,
  JumpCard,
  QuoteAnchor,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../../lib/capabilities-client.ts';
import { prepClient } from '../../../lib/prep-client.ts';
import { ConfirmDeleteThreadDialog } from '../../shared/dialogue/ConfirmDeleteThreadDialog.tsx';
import { DialogueInputBar } from '../../shared/dialogue/DialogueInputBar.tsx';
import { DialogueScrollList } from '../../shared/dialogue/DialogueScrollList.tsx';
import { DialogueUserBubble } from '../../shared/dialogue/DialogueBubblePrimitives.tsx';
import { jumpToCardTarget } from '../../shared/dialogue/JumpCardList.tsx';
import { CompanionMessageCards } from './CompanionMessageCards.tsx';
import { CompanionSyncBanners } from './CompanionSyncBanners.tsx';
import { CompanionThreadHeader } from './CompanionThreadHeader.tsx';
import {
  hintActionLabel,
  hintBarVisible,
  hintProgressLabel,
  nextHintTier,
} from './companion-ui-state.ts';
import { describeError, useCompanionThread } from './useCompanionThread.ts';

interface CompanionDialoguePanelProps {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly viewportChapterId: string | null;
  readonly currentPhysicalPage: number;
  readonly onJumpToAnchor: (anchor: QuoteAnchor, firstLine?: boolean) => void;
  readonly onJumpToPage?: (physicalPage: number) => void;
}

export function CompanionDialoguePanel({
  bookId,
  chapters,
  viewportChapterId,
  currentPhysicalPage,
  onJumpToAnchor,
  onJumpToPage,
}: CompanionDialoguePanelProps) {
  const thread = useCompanionThread({ bookId, currentPhysicalPage });
  const [draft, setDraft] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [prepAvailable, setPrepAvailable] = useState(false);
  const [lessonUpgrading, setLessonUpgrading] = useState(false);
  const [lessonUpgradeErrorState, setLessonUpgradeErrorState] = useState<{
    readonly key: string;
    readonly message: string;
  }>({ key: '', message: '' });
  const [dismissedLessonKey, setDismissedLessonKey] = useState<string | null>(
    null,
  );
  const upgradeInFlightRef = useRef(false);
  const upgradeAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const interacting = thread.busy || thread.mutating || thread.confirming;
  const viewportChapter =
    chapters.find((chapter) => chapter.id === viewportChapterId) ?? null;
  const lastMessageId = thread.messages.at(-1)?.id ?? null;
  const showHintBar = hintBarVisible(thread.cursor?.phase, thread.messages);
  const lessonKey = `${bookId}:${thread.cursor?.chapterId ?? ''}`;
  const lessonUpgradeError =
    lessonUpgradeErrorState.key === lessonKey
      ? lessonUpgradeErrorState.message
      : '';
  const setLessonUpgradeError = (message: string) =>
    setLessonUpgradeErrorState({ key: lessonKey, message });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      upgradeAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void capabilitiesClient
      .getCapabilities({ bookId, signal: controller.signal })
      .then((capabilities) => {
        if (active) setPrepAvailable(capabilities.features.prep.available);
      })
      .catch(() => {
        if (active) setPrepAvailable(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId]);

  async function refreshLessonTruth(): Promise<CompanionThreadDetail | null> {
    try {
      return await thread.refreshThreadDetail();
    } catch {
      return null;
    }
  }

  async function reconcileUpgradeFailure(
    fallbackMessage: string,
    controller: AbortController,
  ) {
    const refreshed = await refreshLessonTruth();
    if (!mountedRef.current || controller.signal.aborted) return;
    if (refreshed && !refreshed.needsLessonUpgrade) {
      setLessonUpgradeError('');
      return;
    }
    setLessonUpgradeError(fallbackMessage);
  }

  async function upgradeLesson() {
    const chapterId = thread.cursor?.chapterId;
    if (!chapterId || upgradeInFlightRef.current) return;
    upgradeInFlightRef.current = true;
    const controller = new AbortController();
    upgradeAbortRef.current = controller;
    setLessonUpgrading(true);
    setLessonUpgradeError('');
    let rerunTriggered = false;
    try {
      const triggered = await prepClient.rerunChapterPrep(
        bookId,
        chapterId,
        'questions_only',
        controller.signal,
      );
      rerunTriggered = true;
      const finished = await prepClient.streamJobEvents(triggered.job.id, {
        onEvent: () => undefined,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!finished || finished.status !== 'succeeded') {
        await reconcileUpgradeFailure(
          finished?.status === 'canceled'
            ? '升级已取消，请重试。'
            : '升级备课未能完成，请重试。',
          controller,
        );
        return;
      }
      const refreshed = await refreshLessonTruth();
      if (!mountedRef.current || controller.signal.aborted) return;
      if (refreshed && !refreshed.needsLessonUpgrade) {
        setLessonUpgradeError('');
        return;
      }
      setLessonUpgradeError('升级备课未能生成可用的伴读教案，请重试。');
    } catch (failure) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!rerunTriggered) {
        setLessonUpgradeError(describeError(failure));
        return;
      }
      await reconcileUpgradeFailure(describeError(failure), controller);
    } finally {
      if (upgradeAbortRef.current === controller)
        upgradeAbortRef.current = null;
      upgradeInFlightRef.current = false;
      if (mountedRef.current) setLessonUpgrading(false);
    }
  }

  function sendText() {
    const text = draft.trim();
    if (!text || thread.busy || thread.mutating || !thread.activeThreadId)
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
    if (thread.busy || thread.mutating) return;
    void thread.sendTurn({ action, ...options });
  }

  async function confirmDelete() {
    const id = thread.activeThread?.id;
    if (!id || deleting) return;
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
    if (thread.busy || thread.mutating) return;
    void thread.sendTurn({ action: 'jump_to_page' });
  }

  function jumpToCard(card: JumpCard) {
    if (card.physicalPage !== null && onJumpToPage)
      onJumpToPage(card.physicalPage);
    else jumpToCardTarget(card);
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
    <section data-companion-dialogue="true" className="space-y-3">
      {thread.activeThread && (
        <>
          <CompanionThreadHeader
            threads={thread.threads}
            activeThread={thread.activeThread}
            cursor={thread.cursor}
            currentPhysicalPage={currentPhysicalPage}
            busy={interacting}
            onSelectThread={(id) => void thread.selectThread(id)}
            onCreateThread={() =>
              void thread.createThread(viewportChapterId ?? undefined)
            }
            onJumpToCurrentPage={jumpToCurrentPage}
            onRenameThread={(title) => void thread.renameThread(title)}
            onRequestDelete={() => {
              setDeleteError('');
              setDeleteOpen(true);
            }}
            onTrackModeChange={(mode) =>
              void thread.updateThreadSettings({ trackMode: mode })
            }
            onIntensityChange={(intensity) =>
              void thread.updateThreadSettings({ intensity })
            }
          />
          <CompanionSyncBanners
            viewportChapter={viewportChapter}
            cursor={thread.cursor}
            currentPhysicalPage={currentPhysicalPage}
            busy={interacting}
            onSwitchChapterHere={() => {
              if (viewportChapter)
                void thread.switchChapter(viewportChapter.id);
            }}
            onNewThreadHere={() => {
              if (viewportChapter) void thread.createThread(viewportChapter.id);
            }}
            onJumpToCurrentPage={jumpToCurrentPage}
            onJumpToPausedPage={onJumpToPage}
            needsLessonUpgrade={
              thread.needsLessonUpgrade && dismissedLessonKey !== lessonKey
            }
            prepAvailable={prepAvailable}
            lessonUpgrading={lessonUpgrading}
            lessonUpgradeError={lessonUpgradeError}
            onUpgradeLesson={() => void upgradeLesson()}
            onDismissLessonUpgrade={() => setDismissedLessonKey(lessonKey)}
          />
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
        <div
          data-companion-empty="true"
          className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-sm"
        >
          <h3 className="font-serif text-base font-bold">开始一段伴读对话</h3>
          <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
            新建一条对话流，从当前章节的论点悬念出发，一小段一小段带你读过去。
          </p>
          <button
            type="button"
            data-companion-create-thread="true"
            disabled={thread.mutating}
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-contrast)] disabled:opacity-40"
            onClick={() =>
              void thread.createThread(viewportChapterId ?? undefined)
            }
          >
            新建伴读对话
          </button>
          <button
            type="button"
            data-companion-create-at-page="true"
            disabled={thread.mutating}
            className="rounded-lg border border-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-accent)] disabled:opacity-40"
            onClick={() => void thread.createThreadAtPage(currentPhysicalPage)}
          >
            从当前页开始伴读（第 {currentPhysicalPage} 页）
          </button>
        </div>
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
            className="max-h-[52vh] min-h-40 overflow-y-auto overscroll-contain"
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
                  live={!interacting && message.id === lastMessageId}
                  busy={interacting}
                  pendingConfirmDraft={
                    thread.detail?.pendingConfirmDraft ?? null
                  }
                  onAction={runAction}
                  onConfirmCard={(options) =>
                    void thread.confirmPending(options)
                  }
                  onStartNewThread={(chapterId) =>
                    void thread.createThread(chapterId)
                  }
                  onJumpToAnchor={(anchor) => onJumpToAnchor(anchor, false)}
                  onJumpToPage={onJumpToPage}
                  onJumpCard={jumpToCard}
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
          {showHintBar && thread.cursor && (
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
            sending={interacting}
            error={thread.error}
            ariaLabel="伴读输入"
            placeholder="写下你的直觉、回答或问题…（可直接粘贴原文或笔记）"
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
