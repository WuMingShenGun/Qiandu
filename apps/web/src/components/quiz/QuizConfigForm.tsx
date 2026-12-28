import { useState } from 'react';
import type {
  BookChapterSummary,
  CreateQuizSessionRequest,
  QuizLens,
  QuizScope,
} from '@qiandu/shared';
import { isPreparableChapter } from '../../lib/section-kind.ts';

export function selectableQuizChapters(
  chapters: readonly BookChapterSummary[],
): BookChapterSummary[] {
  return chapters.filter((chapter) => isPreparableChapter(chapter));
}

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
  loading = false,
  disabled = false,
  onCreate,
}: {
  chapters: readonly BookChapterSummary[];
  allowAiReadNotes: boolean;
  loading?: boolean;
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
  const preparableChapters = selectableQuizChapters(chapters);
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
          {preparableChapters.length === 0 ? (
            <p className="text-xs text-[var(--qiandu-muted)]">暂无可选章节</p>
          ) : (
            preparableChapters.map((chapter) => {
              const disabledChapter = !chapter.prepEnabled;
              return (
                <label
                  key={chapter.id}
                  className={`flex gap-2 ${disabledChapter ? 'opacity-50' : ''}`}
                >
                  <input
                    type="checkbox"
                    disabled={disabledChapter}
                    checked={!disabledChapter && selected.includes(chapter.id)}
                    onChange={() =>
                      setSelected((ids) =>
                        ids.includes(chapter.id)
                          ? ids.filter((id) => id !== chapter.id)
                          : [...ids, chapter.id],
                      )
                    }
                  />
                  <span>
                    {chapter.title}
                    {disabledChapter && (
                      <span className="ml-1 text-xs text-[var(--qiandu-muted)]">
                        （尚未备课）
                      </span>
                    )}
                  </span>
                </label>
              );
            })
          )}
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
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          题目数量
          <input
            type="number"
            min={1}
            max={15}
            value={count}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isInteger(next) && next >= 1 && next <= 15) {
                setCount(next);
              }
            }}
            className="w-20 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1"
          />
        </label>
        {[3, 5, 10].map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => setCount(n)}
            className="rounded border border-[var(--qiandu-border)] px-2.5 py-1 text-xs"
          >
            {n} 题
          </button>
        ))}
      </div>
      <button
        type="submit"
        disabled={
          disabled ||
          chosen.length === 0 ||
          (scope === 'selected_chapters' && selected.length === 0)
        }
        className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-white disabled:opacity-50"
      >
        {loading ? '正在生成…' : '开始生成演练'}
      </button>
    </form>
  );
}
