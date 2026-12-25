import type { FormEvent } from 'react';

interface AcpAddAccountFormProps {
  readonly busy: boolean;
  readonly nickname: string;
  readonly authHome: string;
  readonly onChangeNickname: (value: string) => void;
  readonly onChangeAuthHome: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onCancel: () => void;
}

export function AcpAddAccountForm({
  busy,
  nickname,
  authHome,
  onChangeNickname,
  onChangeAuthHome,
  onSubmit,
  onCancel,
}: AcpAddAccountFormProps) {
  return (
    <form
      aria-label="添加 AGY 账号表单"
      onSubmit={onSubmit}
      className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2.5"
    >
      <label className="block space-y-1 text-[11px]">
        <span className="text-[var(--qiandu-muted)]">备注名（可选）</span>
        <input
          type="text"
          aria-label="新账号备注名"
          value={nickname}
          onChange={(e) => onChangeNickname(e.target.value)}
          placeholder="例如：主号 / 备用号"
          className="w-full rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 text-[11px]"
        />
      </label>
      <label className="block space-y-1 text-[11px]">
        <span className="text-[var(--qiandu-muted)]">
          外部凭据目录（留空自动分配独立受管隔离目录）
        </span>
        <input
          type="text"
          aria-label="新账号外部凭据目录"
          value={authHome}
          onChange={(e) => onChangeAuthHome(e.target.value)}
          placeholder="可选：挂载已有 agy 凭据目录（绝对路径）"
          className="w-full rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 font-mono text-[11px]"
        />
      </label>
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
        >
          添加账号
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] disabled:opacity-50"
        >
          取消
        </button>
      </div>
    </form>
  );
}
