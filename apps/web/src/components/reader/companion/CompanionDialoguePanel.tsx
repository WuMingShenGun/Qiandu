import { useState } from 'react';
import type {
  BookChapterSummary,
  CompanionStanceKey,
  CompanionTurnAction,
  QuoteAnchor,
} from '@qiandu/shared';
import { ConfirmDeleteThreadDialog } from '../../shared/dialogue/ConfirmDeleteThreadDialog.tsx';
import { DialogueInputBar } from '../../shared/dialogue/DialogueInputBar.tsx';
import { DialogueScrollList } from '../../shared/dialogue/DialogueScrollList.tsx';
import { DialogueUserBubble } from '../../shared/dialogue/DialogueBubblePrimitives.tsx';
import { CompanionMessageCards } from './CompanionMessageCards.tsx';
import { CompanionSyncBanners } from './CompanionSyncBanners.tsx';
import { CompanionThreadHeader } from './CompanionThreadHeader.tsx';
import { useCompanionThread } from './useCompanionThread.ts';

interface CompanionDialoguePanelProps {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly viewportChapterId: string | null;
  readonly currentPhysicalPage: number;
  readonly onJumpToAnchor: (anchor: QuoteAnchor, firstLine?: boolean) => void;
  readonly onJumpToPage: (physicalPage: number) => void;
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
  const viewportChapter =
    chapters.find((chapter) => chapter.id === viewportChapterId) ?? null;
  const lastMessageId = thread.messages.at(-1)?.id ?? null;

  function sendText() {
    const text = draft.trim();
    if (!text || thread.busy || !thread.activeThreadId) return;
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
    if (thread.busy) return;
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
      setDeleteError(
        failure instanceof Error ? failure.message : '删除失败，请重试。',
      );
    } finally {
      setDeleting(false);
    }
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
            busy={thread.busy}
            onSelectThread={(id) => void thread.selectThread(id)}
            onCreateThread={() =>
              void thread.createThread(viewportChapterId ?? undefined)
            }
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
            busy={thread.busy}
            onSwitchChapterHere={() => {
              if (viewportChapter)
                void thread.switchChapter(viewportChapter.id);
            }}
            onNewThreadHere={() => {
              if (viewportChapter) void thread.createThread(viewportChapter.id);
            }}
            onJumpToPausedPage={(page) => onJumpToPage(page)}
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
      {!thread.activeThread && !thread.loadError && (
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
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-contrast)]"
            onClick={() =>
              void thread.createThread(viewportChapterId ?? undefined)
            }
          >
            新建伴读对话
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
                  live={!thread.busy && message.id === lastMessageId}
                  busy={thread.busy}
                  onAction={runAction}
                  onStartNewThread={(chapterId) =>
                    void thread.createThread(chapterId)
                  }
                  onJumpToAnchor={(anchor) => onJumpToAnchor(anchor, false)}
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
          <DialogueInputBar
            value={draft}
            onChange={setDraft}
            onSend={sendText}
            onCancel={thread.cancel}
            busy={thread.busy}
            sending={thread.busy}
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
