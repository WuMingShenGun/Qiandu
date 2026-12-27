import { useState } from 'react';
import type {
  BookChapterSummary,
  CreateQuizSessionRequest,
  QuizLens,
  QuizScope,
} from '@qiandu/shared';

const scopes: readonly [QuizScope, string][] = [
  ['read_chapters', '已读章节（推荐 · 零后文剧透）'],
  ['selected_chapters', '自选章节'],
  ['full_book', '全书已备章节'],
  ['weak_and_questions', '专攻薄弱知识点与疑问批注'],
];
const lenses: readonly [QuizLens, string, string][] = [
  ['fallacy_trap', '伪命题排雷', '辨认论证中不易察觉的漏洞'],
  ['boundary_failure', '边界失效推演', '寻找原理不再适用的条件'],
  ['cross_chapter_bridge', '跨章机制搭桥', '连接不同章节中的相似机制'],
  ['case_diagnosis', '具体情境诊断', '把书中观点用于具体情境'],
  ['personal_clash', '个人批注交锋', '用书中观点检视自己的疑问'],
  ['core_skeleton', '核心骨架重构', '提炼并重组全书关键脉络'],
];
export function QuizConfigForm({
  chapters,
  allowAiReadNotes,
  disabled = false,
  onCreate,
}: {
  chapters: readonly BookChapterSummary[];
  allowAiReadNotes: boolean;
  disabled?: boolean;
  onCreate: (request: CreateQuizSessionRequest) => void;
}) {
  const [scope, setScope] = useState<QuizScope>('read_chapters');
  const [selected, setSelected] = useState<string[]>([]);
  const [chosen, setChosen] = useState<QuizLens[]>([
    'fallacy_trap',
    'boundary_failure',
  ]);
  const [count, setCount] = useState(5);
  const ready = chapters.filter(
    (chapter) => chapter.prepEnabled && chapter.sectionKind === 'content',
  );
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        onCreate({
          scopeKind: scope,
          selectedChapterIds:
            scope === 'selected_chapters' ? selected : undefined,
          lenses: chosen,
          itemCount: count,
        });
      }}
    >
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium">出题范围</legend>
        {scopes.map(([value, label]) => (
          <label key={value} className="flex items-center gap-2">
            <input
              type="radio"
              name="quiz-scope"
              checked={scope === value}
              onChange={() => setScope(value)}
            />
            {label}
          </label>
        ))}
      </fieldset>
      {scope === 'selected_chapters' && (
        <fieldset className="ml-5 space-y-2">
          <legend>选择已备章节</legend>
          {ready.map((chapter) => (
            <label key={chapter.id} className="flex gap-2">
              <input
                type="checkbox"
                checked={selected.includes(chapter.id)}
                onChange={() =>
                  setSelected((ids) =>
                    ids.includes(chapter.id)
                      ? ids.filter((id) => id !== chapter.id)
                      : [...ids, chapter.id],
                  )
                }
              />
              {chapter.title}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="mb-2 font-medium">思考透镜</legend>
        {lenses.map(([value, label, description]) => {
          const locked = value === 'personal_clash' && !allowAiReadNotes;
          return (
            <label
              key={value}
              className={`rounded-xl border border-[var(--qiandu-border)] p-3 ${locked ? 'opacity-50' : ''}`}
            >
              <span className="flex gap-2">
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={chosen.includes(value)}
                  onChange={() =>
                    setChosen((items) =>
                      items.includes(value)
                        ? items.filter((item) => item !== value)
                        : [...items, value],
                    )
                  }
                />
                <span>
                  <strong>{label}</strong>
                  <span className="block text-xs text-[var(--qiandu-muted)]">
                    {description}
                  </span>
                  {locked && (
                    <span className="block text-xs">
                      需在访问与隐私设置中开启允许 AI 参考笔记
                    </span>
                  )}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <label className="block space-y-2">
        题目数量{' '}
        <select
          value={count}
          onChange={(event) => setCount(Number(event.target.value))}
          className="ml-2 rounded border p-1"
        >
          {[3, 5, 10, 15].map((n) => (
            <option key={n} value={n}>
              {n} 题
            </option>
          ))}
        </select>
      </label>
      <button
        type="submit"
        disabled={
          disabled ||
          chosen.length === 0 ||
          (scope === 'selected_chapters' && selected.length === 0)
        }
        className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-white disabled:opacity-50"
      >
        {disabled ? '正在生成…' : '开始生成演练'}
      </button>
    </form>
  );
}
