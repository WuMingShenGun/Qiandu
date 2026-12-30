interface CompanionEmptyStateProps {
  readonly readOnly: boolean;
  readonly mutating: boolean;
  readonly currentPhysicalPage: number;
  readonly onCreateThread: () => void;
  readonly onCreateThreadAtPage: () => void;
}

export function CompanionEmptyState({
  readOnly,
  mutating,
  currentPhysicalPage,
  onCreateThread,
  onCreateThreadAtPage,
}: CompanionEmptyStateProps) {
  return (
    <div
      data-companion-empty="true"
      className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-sm"
    >
      <h3 className="font-serif text-base font-bold">
        {readOnly ? '暂无历史伴读对话' : '开始一段伴读对话'}
      </h3>
      <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
        {readOnly
          ? '安静阅读模式下仅可回看既有伴读记录，恢复 AI 后可新建伴读对话。'
          : '新建一条对话流，从当前章节的论点悬念出发，一小段一小段带你读过去。'}
      </p>
      {!readOnly && (
        <>
          <button
            type="button"
            data-companion-create-thread="true"
            disabled={mutating}
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-contrast)] disabled:opacity-40"
            onClick={onCreateThread}
          >
            新建伴读对话
          </button>
          <button
            type="button"
            data-companion-create-at-page="true"
            disabled={mutating}
            className="rounded-lg border border-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-accent)] disabled:opacity-40"
            onClick={onCreateThreadAtPage}
          >
            从当前页开始伴读（第 {currentPhysicalPage} 页）
          </button>
        </>
      )}
    </div>
  );
}
