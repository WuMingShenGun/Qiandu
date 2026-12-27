import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS,
  DEFAULT_PREP_HARD_TIMEOUT_SECONDS,
  DEFAULT_PREP_IDLE_TIMEOUT_SECONDS,
  INTERACTIVE_IDLE_TIMEOUT_RANGE,
  PREP_HARD_TIMEOUT_RANGE,
  PREP_IDLE_TIMEOUT_RANGE,
  REASONING_LEVELS,
  type CognitiveRuntimeSettings,
  type UpdateCognitiveSettingsRequest,
} from '@qiandu/shared';
import { authClient } from '../lib/auth-client.ts';
import {
  THEME_PREFERENCE_LABELS,
  THEME_PREFERENCE_ORDER,
  THEME_RESOLVED_LABELS,
  useTheme,
} from '../lib/theme.ts';
import { reasoningLabels } from './shared/reasoning-labels.ts';
import { TermHint } from './shared/TermHint.tsx';

const rangeValues = (min: number, max: number, step: number) =>
  Array.from(
    { length: Math.floor((max - min) / step) + 1 },
    (_, i) => min + i * step,
  );
const uniqueSorted = (values: number[], current: number) =>
  [...new Set([...values, current])].sort((a, b) => a - b);
const PREP_IDLE_TIMEOUT_VALUES = rangeValues(
  PREP_IDLE_TIMEOUT_RANGE.min,
  PREP_IDLE_TIMEOUT_RANGE.max,
  10,
);
const PREP_HARD_TIMEOUT_VALUES = rangeValues(
  PREP_HARD_TIMEOUT_RANGE.min,
  PREP_HARD_TIMEOUT_RANGE.max,
  60,
);

export function CognitiveSettingsSection() {
  const {
    preference,
    resolvedTheme,
    darkPdfDim,
    setPreference,
    setDarkPdfDim,
  } = useTheme();
  const [settings, setSettings] = useState<CognitiveRuntimeSettings | null>(
    null,
  );
  const [interactiveIdleDraft, setInteractiveIdleDraft] = useState(
    String(DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS),
  );
  const [retentionWarning, setRetentionWarning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const saveGuard = useRef({ mounted: false, sequence: 0 });
  useEffect(() => {
    const guard = saveGuard.current;
    guard.mounted = true;
    const controller = new AbortController();
    void authClient.getCognitiveSettings(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) {
          setSettings(result);
          setInteractiveIdleDraft(String(result.interactiveIdleTimeoutSeconds));
        }
      },
      () => {
        if (!controller.signal.aborted) setError('加载阅读偏好失败。');
      },
    );
    return () => {
      controller.abort();
      guard.mounted = false;
      guard.sequence++;
    };
  }, []);
  async function update(patch: UpdateCognitiveSettingsRequest) {
    if (
      patch.targetRetention !== undefined &&
      settings &&
      patch.targetRetention > settings.targetRetention
    )
      setRetentionWarning(true);
    const guard = saveGuard.current;
    const sequence = ++guard.sequence;
    setSaving(true);
    setError('');
    try {
      const result = await authClient.updateCognitiveSettings(patch);
      if (guard.mounted && sequence === guard.sequence) {
        setSettings(result);
        setInteractiveIdleDraft(String(result.interactiveIdleTimeoutSeconds));
      }
    } catch (cause) {
      if (!guard.mounted || sequence !== guard.sequence) return;
      setError(cause instanceof Error ? cause.message : '保存阅读偏好失败。');
    } finally {
      if (guard.mounted && sequence === guard.sequence) setSaving(false);
    }
  }
  function handleInteractiveIdleChange(raw: string) {
    setInteractiveIdleDraft(raw);
    const parsed = Number(raw);
    if (
      raw.trim() &&
      Number.isInteger(parsed) &&
      parsed >= INTERACTIVE_IDLE_TIMEOUT_RANGE.min &&
      parsed <= INTERACTIVE_IDLE_TIMEOUT_RANGE.max
    )
      void update({ interactiveIdleTimeoutSeconds: parsed });
  }
  function handleThemeChoiceKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const keys = [
      'ArrowRight',
      'ArrowDown',
      'ArrowLeft',
      'ArrowUp',
      'Home',
      'End',
    ];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const currentIndex = THEME_PREFERENCE_ORDER.indexOf(preference);
    const optionCount = THEME_PREFERENCE_ORDER.length;
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % optionCount;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + optionCount) % optionCount;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = optionCount - 1;
    }
    const nextPreference = THEME_PREFERENCE_ORDER[nextIndex];
    if (!nextPreference) return;
    setPreference(nextPreference);
    event.currentTarget
      .querySelector<HTMLButtonElement>(
        `[data-theme-preference-choice="${nextPreference}"]`,
      )
      ?.focus();
  }

  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-serif text-base font-bold">认知理解与阅读偏好</h3>
        <span className="rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-0.5 text-[10px] text-[var(--qiandu-muted)]">
          阅读与复习
        </span>
      </div>
      <div
        data-theme-settings
        className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h4 className="font-medium text-[var(--qiandu-ink)]">界面主题</h4>
            <p
              role="status"
              data-theme-status
              className="text-[11px] text-[var(--qiandu-muted)]"
            >
              {preference === 'system'
                ? `跟随系统 · 实际生效：${THEME_RESOLVED_LABELS[resolvedTheme]}`
                : `固定为${THEME_PREFERENCE_LABELS[preference]} · 实际生效：${THEME_RESOLVED_LABELS[resolvedTheme]}`}
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="界面主题偏好"
            data-theme-segmented
            onKeyDown={handleThemeChoiceKeyDown}
            className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-0.5"
          >
            {THEME_PREFERENCE_ORDER.map((option) => {
              const active = preference === option;
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  data-theme-preference-choice={option}
                  onClick={() => setPreference(option)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                      : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]'
                  }`}
                >
                  {THEME_PREFERENCE_LABELS[option]}
                </button>
              );
            })}
          </div>
        </div>
        <label className="flex items-start justify-between gap-3 border-t border-[var(--qiandu-border)] pt-2.5">
          <span>
            <span className="font-medium text-[var(--qiandu-ink)]">
              深色 PDF 柔和调暗
            </span>
            <span className="mt-0.5 block text-[11px] text-[var(--qiandu-muted)]">
              在深色主题下柔和调暗 PDF 页面，减轻夜间刺眼；浅色主题下不生效。
            </span>
          </span>
          <input
            type="checkbox"
            data-theme-dim-toggle="checkbox"
            checked={darkPdfDim}
            onChange={(event) => setDarkPdfDim(event.currentTarget.checked)}
            className="mt-0.5 size-4 shrink-0 accent-[var(--qiandu-accent)]"
          />
        </label>
      </div>
      {settings && (
        <fieldset disabled={saving} className="space-y-3 text-sm">
          <label className="flex flex-wrap items-center justify-between gap-2">
            备课并行章节数（1–8，默认 3）
            <select
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5"
              value={settings.prepMaxParallel}
              onChange={(event) =>
                void update({
                  prepMaxParallel: Number(event.currentTarget.value),
                })
              }
            >
              {Array.from({ length: 8 }, (_, index) => (
                <option key={index} value={index + 1}>
                  {index + 1}
                </option>
              ))}
            </select>
          </label>
          {(
            [
              [
                'prepIdleTimeoutSeconds',
                `备课 · 无响应超时（${PREP_IDLE_TIMEOUT_RANGE.min}–${PREP_IDLE_TIMEOUT_RANGE.max} 秒，默认 ${DEFAULT_PREP_IDLE_TIMEOUT_SECONDS}）`,
                '模型连续这么久没有收到新内容，就认为这次调用卡住了，会自动重试一次。',
                PREP_IDLE_TIMEOUT_VALUES,
              ],
              [
                'prepHardTimeoutSeconds',
                `备课 · 单次调用上限（${PREP_HARD_TIMEOUT_RANGE.min}–${PREP_HARD_TIMEOUT_RANGE.max} 秒，默认 ${DEFAULT_PREP_HARD_TIMEOUT_SECONDS}）`,
                '一次模型调用最多持续这么久，到时间就停止，不会重试。',
                PREP_HARD_TIMEOUT_VALUES,
              ],
            ] as const
          ).map(([field, label, desc, values]) => (
            <label
              key={field}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span>
                {label}
                <span className="block text-xs text-[var(--qiandu-muted)]">
                  {desc}
                </span>
              </span>
              <select
                name={field}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5"
                value={settings[field]}
                onChange={(event) =>
                  void update({ [field]: Number(event.currentTarget.value) })
                }
              >
                {uniqueSorted(values, settings[field]).map((value) => (
                  <option key={value} value={value}>
                    {value} 秒
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {`前台对话与批改流式空闲超时（秒，${INTERACTIVE_IDLE_TIMEOUT_RANGE.min}–${INTERACTIVE_IDLE_TIMEOUT_RANGE.max}）`}
              <span className="block text-xs text-[var(--qiandu-muted)]">
                模型持续思考或吐字期间不会超时；仅当连续停顿超过该秒数时自动中止
              </span>
            </span>
            <input
              type="number"
              name="interactiveIdleTimeoutSeconds"
              min={INTERACTIVE_IDLE_TIMEOUT_RANGE.min}
              max={INTERACTIVE_IDLE_TIMEOUT_RANGE.max}
              step={1}
              className="w-24 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-right"
              value={interactiveIdleDraft}
              onChange={(event) =>
                handleInteractiveIdleChange(event.currentTarget.value)
              }
              onBlur={() =>
                setInteractiveIdleDraft(
                  String(settings.interactiveIdleTimeoutSeconds),
                )
              }
            />
          </label>
          <label className="flex flex-wrap items-center justify-between gap-2">
            <span>
              备课推理强度
              <span className="block text-xs text-[var(--qiandu-muted)]">
                越高越慢、越贵，备课更容易超时
              </span>
            </span>
            <select
              name="prepReasoningLevel"
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5"
              value={settings.prepReasoningLevel}
              onChange={(event) => {
                const level = REASONING_LEVELS.find(
                  (entry) => entry === event.currentTarget.value,
                );
                if (level) void update({ prepReasoningLevel: level });
              }}
            >
              {REASONING_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {reasoningLabels[level]}
                </option>
              ))}
            </select>
          </label>
          {(
            [
              ['dailyNew', '每日新增（5–30，默认 15）', rangeValues(5, 30, 1)],
              [
                'dailyTotal',
                '每日总复习（5–100，默认 30）',
                rangeValues(5, 100, 1),
              ],
              ['perBookRatio', '每本激活上限（默认 75%）', [0.4, 0.75, 1]],
              [
                'targetRetention',
                '目标保持率（默认 0.8）',
                uniqueSorted(
                  rangeValues(75, 90, 1).map((v) => v / 100),
                  settings.targetRetention,
                ),
              ],
            ] as const
          ).map(([field, label, values]) => (
            <label
              key={field}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span className="inline-flex items-center gap-1">
                {label}
                {field === 'targetRetention' && (
                  <TermHint term="target-retention" />
                )}
              </span>
              <select
                name={field}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5"
                value={settings[field]}
                onChange={(event) =>
                  void update({ [field]: Number(event.currentTarget.value) })
                }
              >
                {values.map((value) => (
                  <option key={value} value={value}>
                    {field === 'perBookRatio'
                      ? `${Math.round(value * 100)}%`
                      : value}
                  </option>
                ))}
              </select>
            </label>
          ))}
          {retentionWarning && (
            <p role="alert">
              提高目标保持率会增加复习负担。0.9 相比
              0.8，复习次数大约翻倍以上，间隔约缩短 2.25 倍。
            </p>
          )}
          <label className="flex flex-wrap items-center justify-between gap-2">
            时区
            <select
              name="timezone"
              value={settings.timezone}
              onChange={(event) =>
                void update({ timezone: event.currentTarget.value })
              }
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5"
            >
              {[
                ...new Set([
                  'UTC',
                  settings.timezone,
                  ...Intl.supportedValuesOf('timeZone'),
                ]),
              ].map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center justify-between gap-2">
            答题框允许粘贴（默认禁止）
            <input
              type="checkbox"
              checked={settings.allowAnswerPaste}
              onChange={(event) =>
                void update({ allowAnswerPaste: event.currentTarget.checked })
              }
              className="size-4 accent-[var(--qiandu-accent)]"
            />
          </label>
        </fieldset>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--qiandu-warn-text)]">
          {error}
        </p>
      )}
    </section>
  );
}
