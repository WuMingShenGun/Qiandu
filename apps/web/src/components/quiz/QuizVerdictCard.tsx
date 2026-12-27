import { useState } from 'react';
import type { QuizItemView } from '@qiandu/shared';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';

const grounded = {
  strong: '扎实',
  partial: '部分到位',
  missed: '偏离',
} as const;
const reasoning = {
  coherent: '自洽',
  flawed: '有漏洞',
  unanswered: '未展开',
} as const;

export function QuizVerdictCard({
  item,
  followupBusy = false,
  followupFeedback = '',
  onFollowup,
  onCancelFollowup,
  onSync,
  onSaveNote,
}: {
  item: QuizItemView;
  followupBusy?: boolean;
  followupFeedback?: string;
  onFollowup: (message: string) => void;
  onCancelFollowup?: () => void;
  onSync: (objectIds?: readonly string[]) => void;
  onSaveNote: () => void;
}) {
  const [message, setMessage] = useState('');
  const [selectedObjectIds, setSelectedObjectIds] = useState<string[]>(() =>
    item.weakObjectIds.length > 0
      ? [...item.weakObjectIds]
      : [...item.targetObjectIds],
  );
  const canSelectObjects =
    item.fsrsSyncedAt === null && item.targetObjectIds.length > 0;

  return (
    <article className="space-y-4 rounded-2xl border border-[var(--qiandu-border)] p-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-[var(--qiandu-wash)] p-3">
          <strong>原书原理锚定</strong>
          <p>
            {item.groundedVerdict ? grounded[item.groundedVerdict] : '待评定'}
          </p>
        </div>
        <div className="rounded-xl bg-[var(--qiandu-wash)] p-3">
          <strong>推演逻辑自洽</strong>
          <p>
            {item.reasoningVerdict
              ? reasoning[item.reasoningVerdict]
              : '待评定'}
          </p>
        </div>
      </div>
      {item.feedbackMd && <SafeMarkdown>{item.feedbackMd}</SafeMarkdown>}
      <div className="space-y-2">
        {item.jumpCards.map((card) => (
          <a
            key={card.id}
            href={card.targetHashUrl}
            className="block rounded-lg border border-[var(--qiandu-border)] p-3"
          >
            <strong>
              {card.marker} · 第 {card.physicalPage} 页
            </strong>
            <span className="block text-xs">{card.excerpt}</span>
          </a>
        ))}
      </div>
      <section className="space-y-2">
        <p className="text-xs text-[var(--qiandu-muted)]">
          追问仅供深入思辨，不改动本题评定
        </p>
        {item.followupMessages.map((entry, index) => (
          <p key={`${entry.createdAt}-${index}`}>
            <b>{entry.role === 'reader' ? '我' : '回应'}：</b>
            {entry.content}
          </p>
        ))}
        {followupBusy && (
          <div className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] p-3 text-sm">
            <p aria-live="polite">{followupFeedback || '正在思考追问回应…'}</p>
            {onCancelFollowup && (
              <button
                type="button"
                onClick={onCancelFollowup}
                className="rounded border border-[var(--qiandu-border)] px-2.5 py-1 text-xs"
              >
                取消追问
              </button>
            )}
          </div>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!followupBusy && message.trim()) {
              onFollowup(message);
              setMessage('');
            }
          }}
        >
          <input
            value={message}
            disabled={followupBusy}
            onChange={(event) => setMessage(event.target.value)}
            className="mr-2 rounded border p-2 disabled:opacity-60"
            aria-label="继续追问"
          />
          <button
            type="submit"
            disabled={followupBusy || !message.trim()}
            className="rounded border px-3 py-2 disabled:opacity-60"
          >
            追问
          </button>
        </form>
      </section>
      <footer className="space-y-3 border-t border-[var(--qiandu-border)] pt-3">
        <p className="text-xs">演练沙盒默认不改动日常复习排程</p>
        {canSelectObjects && (
          <fieldset className="space-y-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] p-3 text-xs">
            <legend className="px-1 text-[var(--qiandu-muted)]">
              选择要同步至复习进度的知识点
            </legend>
            <div className="flex flex-wrap gap-3">
              {item.targetObjectIds.map((objectId, index) => {
                const isWeak = item.weakObjectIds.includes(objectId);
                return (
                  <label
                    key={objectId}
                    className="inline-flex items-center gap-1.5"
                  >
                    <input
                      type="checkbox"
                      checked={selectedObjectIds.includes(objectId)}
                      onChange={() =>
                        setSelectedObjectIds((ids) =>
                          ids.includes(objectId)
                            ? ids.filter((id) => id !== objectId)
                            : [...ids, objectId],
                        )
                      }
                    />
                    <span>
                      知识点 {index + 1}
                      {isWeak ? '（薄弱）' : ''}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={
              !!item.fsrsSyncedAt ||
              (canSelectObjects && selectedObjectIds.length === 0)
            }
            onClick={() =>
              onSync(canSelectObjects ? selectedObjectIds : undefined)
            }
            className="rounded-lg border px-3 py-2 disabled:opacity-60"
          >
            {item.fsrsSyncedAt ? '✓ 已同步至复习进度' : '加入近期复习'}
          </button>
          {item.savedNoteId ? (
            <a
              href={`#/books/${encodeURIComponent(item.bookId)}/notes`}
              className="rounded-lg border px-3 py-2 text-[var(--qiandu-accent)] hover:underline"
            >
              查看已存笔记
            </a>
          ) : (
            <button
              type="button"
              onClick={onSaveNote}
              className="rounded-lg border px-3 py-2"
            >
              存为本书笔记
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}
