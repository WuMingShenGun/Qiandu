import type {
  CompanionCursor,
  CompanionMessageRecord,
  CompanionPendingConfirmDraft,
  CompanionPrerequisiteState,
  CompanionStanceKey,
  CompanionTurnAction,
  JumpCard,
  PointAdjustmentAction,
  QuoteAnchor,
} from '@qiandu/shared';
import { JumpCardList } from '../../shared/dialogue/JumpCardList.tsx';
import { CompanionConfirmCard } from './CompanionConfirmCard.tsx';
import {
  DialogueAssistantBubble,
  DialogueMessage,
  DialogueUserBubble,
} from '../../shared/dialogue/DialogueBubblePrimitives.tsx';

interface CompanionMessageCardsProps {
  readonly message: CompanionMessageRecord;
  readonly cursor: CompanionCursor | null;
  readonly live: boolean;
  readonly busy: boolean;
  readonly onAction: (
    action: CompanionTurnAction,
    options?: {
      readonly stanceKey?: CompanionStanceKey;
      readonly text?: string;
    },
  ) => void;
  readonly pendingConfirmDraft: CompanionPendingConfirmDraft | null;
  readonly onConfirmCard: (options: {
    readonly adjustments: Record<string, PointAdjustmentAction>;
    readonly downgradeAll: boolean;
    readonly updateConfirmed?: boolean;
  }) => void;
  readonly onStartNewThread: (chapterId: string) => void;
  readonly onJumpToAnchor: (anchor: QuoteAnchor) => void;
  readonly onBacktrackMessage: (messageId: string) => void;
  readonly onJumpToPage?: (physicalPage: number) => void;
  readonly onJumpCard?: (card: JumpCard) => void;
}

const actionButton =
  'rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs text-[var(--qiandu-ink)] disabled:opacity-40';
const primaryButton =
  'rounded-full bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs text-[var(--qiandu-contrast)] disabled:opacity-40';
const prerequisiteStateLabel: Readonly<
  Record<CompanionPrerequisiteState, string>
> = {
  unlearned: '未学过 · 先铺垫',
  weak_or_fading: '印象薄弱 · 轻温习',
  mastered: '已掌握 · 直接唤醒',
};

export function CompanionMessageCards({
  message,
  cursor,
  live,
  busy,
  pendingConfirmDraft,
  onAction,
  onConfirmCard,
  onStartNewThread,
  onJumpToAnchor,
  onBacktrackMessage,
  onJumpToPage,
  onJumpCard,
}: CompanionMessageCardsProps) {
  if (message.role === 'user') {
    return (
      <DialogueMessage>
        <div
          data-companion-message-kind={message.kind}
          className="flex flex-col items-end gap-1"
        >
          <DialogueUserBubble content={message.content} />
          <button
            type="button"
            data-companion-backtrack={message.id}
            disabled={busy}
            title="从此处分叉新对话，原对话保持不变"
            className="rounded-full px-1.5 py-0.5 text-2xs text-[var(--qiandu-muted)] underline-offset-2 hover:underline disabled:opacity-40"
            onClick={() => onBacktrackMessage(message.id)}
          >
            从此分叉
          </button>
        </div>
      </DialogueMessage>
    );
  }
  const payload = message.structuredPayload;
  if (message.kind === 'confirm_card' && payload?.confirmCard) {
    return (
      <DialogueMessage>
        <div data-companion-message-kind="confirm_card">
          <CompanionConfirmCard
            payload={payload.confirmCard}
            draft={
              pendingConfirmDraft &&
              pendingConfirmDraft.eventId === payload.confirmCard.eventId
                ? pendingConfirmDraft
                : null
            }
            busy={busy}
            onConfirm={onConfirmCard}
            onJump={onJumpToAnchor}
          />
        </div>
      </DialogueMessage>
    );
  }
  const stancePrompt = payload?.stancePrompt;
  const readingTask = payload?.readingTask;
  const continuation = payload?.chapterContinuation;
  const effectiveTrack =
    cursor?.tempTrackOverride ?? cursor?.trackMode ?? 'read_guided';
  const showStance =
    live &&
    !busy &&
    cursor?.phase === 'chapter_opening' &&
    cursor.intensity !== 'light' &&
    !!stancePrompt;
  const showLightStart =
    live &&
    !busy &&
    cursor?.phase === 'chapter_opening' &&
    message.kind === 'opening' &&
    (!stancePrompt || cursor.intensity === 'light');
  const showReadingBar =
    live && !busy && cursor?.phase === 'beat_reading' && !!readingTask;
  const showContinuation =
    live && !busy && cursor?.phase === 'chapter_done' && !!continuation;
  const showJumpBegin =
    live &&
    !busy &&
    cursor?.phase === 'jump_in_intro' &&
    message.kind === 'jump_in' &&
    !payload?.honestNotice;
  return (
    <DialogueMessage>
      <div data-companion-message-kind={message.kind}>
        <DialogueAssistantBubble
          content={message.content}
          thought={message.thought}
          subtleThought
          className="space-y-2.5"
        >
          {payload?.hint && (
            <p
              data-companion-hint-message={payload.hint.level}
              className="w-fit rounded-full bg-[var(--qiandu-wash)] px-2 py-0.5 text-2xs text-[var(--qiandu-muted)]"
            >
              提示 {payload.hint.step}/4
            </p>
          )}
          {payload?.takeaway && (
            <p
              data-companion-takeaway="true"
              className="rounded-lg bg-[var(--qiandu-ok-bg)] px-2.5 py-1.5 text-xs text-[var(--qiandu-ok-text)]"
            >
              已记入收获清单：{payload.takeaway.title}
            </p>
          )}
          {payload?.contradictionMap && (
            <div
              data-companion-contradiction-map="true"
              className="space-y-1 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 text-xs leading-relaxed"
            >
              <p className="text-[var(--qiandu-muted)]">本章矛盾地图</p>
              <p className="font-medium text-[var(--qiandu-ink)]">
                {payload.contradictionMap.coreQuestion}
              </p>
              {payload.contradictionMap.targetMisconception && (
                <p className="text-[var(--qiandu-muted)]">
                  {payload.contradictionMap.targetMisconception}
                </p>
              )}
              {(payload.argumentTeasers?.length ?? 0) > 0 && (
                <ol className="space-y-1 pt-1">
                  {payload.argumentTeasers!.map((teaser, index) => (
                    <li key={teaser.clusterId} className="flex gap-2">
                      <span className="shrink-0 text-[var(--qiandu-muted)]">
                        {index + 1}.
                      </span>
                      <span className="min-w-0 flex-1">
                        {teaser.claim}
                        {teaser.physicalPage !== null && (
                          <span className="text-[var(--qiandu-muted)]">
                            {' '}
                            · 第 {teaser.physicalPage} 页
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
          {payload?.challenge && (
            <p
              data-companion-challenge={payload.challenge.kind}
              className="rounded-lg bg-[var(--qiandu-wash)] px-2.5 py-1.5 text-xs text-[var(--qiandu-muted)]"
            >
              过招焦点：{payload.challenge.label}
            </p>
          )}
          {live &&
            !busy &&
            cursor?.phase === 'beat_debrief' &&
            message.kind === 'debrief' && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-companion-next-beat="true"
                  disabled={busy}
                  className={primaryButton}
                  onClick={() => onAction('read_done')}
                >
                  下一段
                </button>
              </div>
            )}
          {live &&
            !busy &&
            cursor?.phase === 'cluster_challenge' &&
            message.kind === 'challenge' &&
            payload?.challenge?.kind !== 'rescue' && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-companion-escape-reveal="true"
                  disabled={busy}
                  className={actionButton}
                  onClick={() => onAction('escape_reveal')}
                >
                  直接揭底
                </button>
              </div>
            )}
          {live &&
            !busy &&
            cursor?.phase === 'chapter_closing' &&
            message.kind === 'challenge' &&
            payload?.challenge?.kind === 'rescue' && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-companion-rescue-skip="true"
                  disabled={busy}
                  className={actionButton}
                  onClick={() => onAction('skip')}
                >
                  跳过补救
                </button>
              </div>
            )}
          {live &&
            !busy &&
            cursor?.phase === 'chapter_closing' &&
            payload?.closingStage === 'if_then' && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-companion-if-then-skip="true"
                  disabled={busy}
                  className={actionButton}
                  onClick={() => onAction('skip')}
                >
                  跳过这一步
                </button>
              </div>
            )}
          {payload?.honestNotice && (
            <p
              data-companion-honest-notice="true"
              className="rounded-lg bg-[var(--qiandu-wash)] px-2.5 py-1.5 text-xs"
            >
              {payload.honestNotice}
            </p>
          )}
          {payload?.redirect &&
            payload.redirect.physicalPage !== null &&
            onJumpToPage && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-companion-suggested-jump="true"
                  disabled={busy}
                  className={primaryButton}
                  onClick={() => onJumpToPage(payload.redirect!.physicalPage!)}
                >
                  去《{payload.redirect.chapterTitle ?? '最近已备课正文'}》第{' '}
                  {payload.redirect.physicalPage} 页开始伴读 ↗
                </button>
              </div>
            )}
          {(payload?.prerequisites?.length ?? 0) > 0 && (
            <div
              data-companion-prerequisites="true"
              className="space-y-1 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs leading-relaxed"
            >
              <p className="text-[var(--qiandu-muted)]">前文知识点速览</p>
              <ul className="space-y-1">
                {payload!.prerequisites!.map((item) => (
                  <li
                    key={`${item.kind}:${item.id}`}
                    data-companion-prerequisite-state={item.state}
                    className="flex gap-1.5"
                  >
                    <span className="shrink-0 rounded-full bg-[var(--qiandu-wash)] px-1.5 py-0.5">
                      {prerequisiteStateLabel[item.state]}
                    </span>
                    <span className="min-w-0 flex-1">
                      {item.label}
                      {item.chapterTitle && (
                        <span className="text-[var(--qiandu-muted)]">
                          {' '}
                          · {item.chapterTitle}
                          {item.physicalPage !== null
                            ? ` 第 ${item.physicalPage} 页`
                            : ''}
                        </span>
                      )}
                      {item.marker && (
                        <span className="text-[var(--qiandu-accent)]">
                          {' '}
                          {item.marker}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {showJumpBegin && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-companion-jump-begin="true"
                disabled={busy}
                className={primaryButton}
                onClick={() => onAction('message', { text: '开始这一段' })}
              >
                开始这一段
              </button>
            </div>
          )}
          {showStance && stancePrompt && (
            <div
              data-companion-stance-prompt="true"
              className="flex flex-wrap items-center gap-1.5"
            >
              {stancePrompt.options.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  data-companion-stance={option.key}
                  disabled={busy}
                  className={actionButton}
                  onClick={() =>
                    onAction('select_stance', { stanceKey: option.key })
                  }
                >
                  {option.key}. {option.label}
                </button>
              ))}
              <button
                type="button"
                data-companion-stance="skip"
                disabled={busy}
                className={actionButton}
                onClick={() => onAction('skip')}
              >
                {stancePrompt.skipLabel} · 跳过
              </button>
            </div>
          )}
          {showLightStart && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-companion-start-reading="true"
                disabled={busy}
                className={primaryButton}
                onClick={() => onAction('skip')}
              >
                开始阅读
              </button>
            </div>
          )}
          {showReadingBar && readingTask && (
            <div
              data-companion-reading-bar="true"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                data-companion-reading-jump="true"
                className={actionButton}
                onClick={() => onJumpToAnchor(readingTask.startAnchor)}
              >
                跳转起点 P.{readingTask.startPhysicalPage} ↗
              </button>
              <button
                type="button"
                data-companion-read-done="true"
                disabled={busy}
                className={primaryButton}
                onClick={() => onAction('read_done')}
              >
                我读完了
              </button>
              {effectiveTrack === 'read_guided' && (
                <button
                  type="button"
                  data-companion-temp-coach-explain="true"
                  disabled={busy}
                  className={actionButton}
                  onClick={() => onAction('temp_coach_explain')}
                >
                  这段你直接讲
                </button>
              )}
              <button
                type="button"
                data-companion-read-skip="true"
                disabled={busy}
                className={actionButton}
                onClick={() => onAction('skip')}
              >
                跳过
              </button>
            </div>
          )}
          {showContinuation && continuation && (
            <div
              data-companion-continuation-bar="true"
              className="flex flex-wrap items-center gap-1.5"
            >
              {continuation.nextChapterId ? (
                <>
                  <button
                    type="button"
                    data-companion-continue-next="true"
                    disabled={busy}
                    className={primaryButton}
                    onClick={() => onAction('continue_next_chapter')}
                  >
                    在这条对话里继续下一章
                  </button>
                  <button
                    type="button"
                    data-companion-new-next="true"
                    disabled={busy}
                    className={actionButton}
                    onClick={() =>
                      onStartNewThread(continuation.nextChapterId!)
                    }
                  >
                    新开一条对话读下一章
                  </button>
                </>
              ) : (
                <span className="text-xs text-[var(--qiandu-muted)]">
                  已读到全书最后一章。
                </span>
              )}
            </div>
          )}
          {(payload?.jumpCards?.length ?? 0) > 0 && (
            <JumpCardList
              jumpCards={payload!.jumpCards!}
              onJumpCard={onJumpCard}
            />
          )}
        </DialogueAssistantBubble>
      </div>
    </DialogueMessage>
  );
}
