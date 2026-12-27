import { useState } from 'react';
import type { QuizItemView, QuizStance } from '@qiandu/shared';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
const names = {
  fallacy_trap: '伪命题排雷',
  boundary_failure: '边界失效推演',
  cross_chapter_bridge: '跨章机制搭桥',
  case_diagnosis: '具体情境诊断',
  personal_clash: '个人批注交锋',
  core_skeleton: '核心骨架重构',
} as const;
export function QuizActiveCard({
  item,
  busy = false,
  thought = '',
  feedback = '',
  onSubmit,
  onCancel,
}: {
  item: QuizItemView;
  busy?: boolean;
  thought?: string;
  feedback?: string;
  onSubmit: (stance: QuizStance | null, answer: string) => void;
  onCancel: () => void;
}) {
  const [stance, setStance] = useState<QuizStance | null>(item.userStance);
  const [answer, setAnswer] = useState(item.answerText ?? '');
  const fallacy = item.lens === 'fallacy_trap';
  return (
    <article className="space-y-4 rounded-2xl border border-[var(--qiandu-border)] p-5">
      <header className="flex justify-between">
        <span>{names[item.lens]}</span>
        <span>第 {item.itemIndex + 1} 题</span>
      </header>
      <h2 className="font-serif text-lg font-semibold">{item.stem.title}</h2>
      <SafeMarkdown>{item.stem.prompt}</SafeMarkdown>
      {fallacy && (
        <fieldset>
          <legend>先判断推论</legend>
          <label className="mr-5">
            <input
              type="radio"
              name={`stance-${item.id}`}
              checked={stance === 'valid'}
              onChange={() => setStance('valid')}
            />{' '}
            推论成立
          </label>
          <label>
            <input
              type="radio"
              name={`stance-${item.id}`}
              checked={stance === 'flawed'}
              onChange={() => setStance('flawed')}
            />{' '}
            存在隐蔽漏洞
          </label>
        </fieldset>
      )}
      <label className="block space-y-2">
        <span>{fallacy ? '写出你的排雷或辩护理由' : '写下你的推演'}</span>
        <textarea
          className="min-h-28 w-full rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
        />
      </label>
      {busy && (
        <div className="space-y-2">
          <details open>
            <summary>思考过程</summary>
            <p>{thought}</p>
          </details>
          <p aria-live="polite">{feedback}</p>
          <button type="button" onClick={onCancel}>
            取消批改
          </button>
        </div>
      )}
      <button
        type="button"
        disabled={busy || !answer.trim() || (fallacy && !stance)}
        onClick={() => onSubmit(stance, answer)}
        className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-white disabled:opacity-50"
      >
        提交回答
      </button>
    </article>
  );
}
