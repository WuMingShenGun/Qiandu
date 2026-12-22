import { useEffect, useRef, useState } from 'react';
import type {
  PrivacyReadingSettings,
  UpdatePrivacyReadingSettingsRequest,
} from '@qiandu/shared';
import { authClient } from '../lib/auth-client.ts';

export function PrivacyReadingSettingsSection() {
  const [settings, setSettings] = useState<PrivacyReadingSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const sequence = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const requestSequence = ++sequence.current;
    void authClient
      .getPrivacyReadingSettings(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && sequence.current === requestSequence)
          setSettings(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted && sequence.current === requestSequence)
          setError(
            reason instanceof Error ? reason.message : '读取隐私设置失败。',
          );
      })
      .finally(() => {
        if (!controller.signal.aborted && sequence.current === requestSequence)
          setLoading(false);
      });
    return () => {
      controller.abort();
      sequence.current += 1;
    };
  }, [retry]);

  async function update(patch: UpdatePrivacyReadingSettingsRequest) {
    if (!settings) return;
    const requestSequence = ++sequence.current;
    const optimistic = { ...settings, ...patch };
    setSettings(optimistic);
    setBusy(true);
    setError(null);
    try {
      const value = await authClient.updatePrivacyReadingSettings(patch);
      if (sequence.current === requestSequence) setSettings(value);
    } catch (reason) {
      if (sequence.current === requestSequence) {
        setSettings(settings);
        setError(
          reason instanceof Error ? reason.message : '更新隐私设置失败。',
        );
      }
    } finally {
      if (sequence.current === requestSequence) setBusy(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <h3 className="text-sm font-medium">笔记与体悟 AI 隐私设置</h3>
      {loading && !settings ? (
        <p className="text-xs text-[var(--qiandu-muted)]">正在加载…</p>
      ) : !settings ? (
        <div className="space-y-2">
          <p role="alert" className="text-xs text-[var(--qiandu-danger-text)]">
            {error ?? '读取隐私设置失败。'}
          </p>
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={settings.allowAiReadNotes}
              disabled={busy}
              onChange={(event) =>
                void update({ allowAiReadNotes: event.target.checked })
              }
            />
            <span>
              <strong>允许 AI 读取我的笔记</strong>
              <span className="mt-1 block text-xs text-[var(--qiandu-muted)]">
                开启后允许你的笔记正文参与跨书检索与自动分类/草拟；对禁止原文外发的书仅发送你写下的正文，绝不发送该书的引文与上下文
              </span>
            </span>
          </label>
          <label
            className={`flex items-start gap-3 ${settings.allowAiReadNotes ? '' : 'opacity-50'}`}
          >
            <input
              type="checkbox"
              checked={settings.autoClassifyNotes}
              disabled={busy || !settings.allowAiReadNotes}
              onChange={(event) =>
                void update({ autoClassifyNotes: event.target.checked })
              }
            />
            <span>
              <strong>自动分类批注</strong>
              <span className="mt-1 block text-xs text-[var(--qiandu-muted)]">
                {settings.allowAiReadNotes
                  ? '按笔记内容提供可关闭的分类辅助。'
                  : '需先开启上方「允许 AI 读取我的笔记」后生效'}
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={settings.researchEnhancedMode}
              disabled={busy}
              onChange={(event) =>
                void update({ researchEnhancedMode: event.target.checked })
              }
            />
            <span>
              <strong>体悟后台草拟增强版（使用标准档）</strong>
              <span className="mt-1 block text-xs text-[var(--qiandu-muted)]">
                开启后每次后台整理的 token 消耗更高，但草稿更详细
              </span>
            </span>
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--qiandu-danger-text)]">
          {error}
        </p>
      )}
    </section>
  );
}
