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
  onFollowup,
  onSync,
  onSaveNote,
}: {
  item: QuizItemView;
  onFollowup: (message: string) => void;
  onSync: () => void;
  onSaveNote: () => void;
}) {
  const [message, setMessage] = useState('');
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
            key={card.marker}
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
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (message.trim()) {
              onFollowup(message);
              setMessage('');
            }
          }}
        >
          <input
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            className="mr-2 rounded border p-2"
            aria-label="继续追问"
          />
          <button>追问</button>
        </form>
      </section>
      <footer className="space-y-2 border-t border-[var(--qiandu-border)] pt-3">
        <p className="text-xs">演练沙盒默认不改动日常复习排程</p>
        <button
          type="button"
          disabled={!!item.fsrsSyncedAt}
          onClick={onSync}
          className="mr-3 rounded-lg border px-3 py-2 disabled:opacity-60"
        >
          {item.fsrsSyncedAt ? '✓ 已同步至复习进度' : '加入近期复习'}
        </button>
        <button
          type="button"
          disabled={!!item.savedNoteId}
          onClick={onSaveNote}
          className="rounded-lg border px-3 py-2 disabled:opacity-60"
        >
          {item.savedNoteId ? '查看已存笔记' : '存为本书笔记'}
        </button>
      </footer>
    </article>
  );
}
