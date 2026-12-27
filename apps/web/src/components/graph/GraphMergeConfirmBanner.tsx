import type {
  PendingMergeConfirmationView,
  ResolveMergeCorrectionRequest,
} from '@qiandu/shared';

interface Props {
  items: readonly PendingMergeConfirmationView[];
  busy: boolean;
  onResolve: (
    id: string,
    decision: ResolveMergeCorrectionRequest['decision'],
  ) => void;
}

export function GraphMergeConfirmBanner({ items, busy, onResolve }: Props) {
  if (!items.length) return null;
  return (
    <section className="graph-notice graph-panel" aria-label="待确认的合并">
      <h2>重新备课后，请核对合并内容</h2>
      {items.map((item) => {
        const canMerge =
          item.candidatePrimaryId &&
          item.candidateSecondaryId &&
          item.candidatePrimaryId !== item.candidateSecondaryId &&
          item.candidatePrimaryStatement &&
          item.candidateSecondaryStatement;
        return (
          <article key={item.correctionId}>
            <p>
              保留侧：{item.primaryStatementSnapshot ?? '无原记录'} →{' '}
              {item.candidatePrimaryStatement ?? '未找到候选节点'}
            </p>
            <p>
              并入侧：{item.secondaryStatementSnapshot ?? '无原记录'} →{' '}
              {item.candidateSecondaryStatement ?? '未找到候选节点'}
            </p>
            <strong>
              {canMerge
                ? '确认后合并不可撤销。'
                : '缺少两个不同的候选节点，无法延续合并。'}
            </strong>
            <div className="graph-toolbar-actions">
              <button
                type="button"
                className="graph-action"
                disabled={busy || !canMerge}
                onClick={() => onResolve(item.correctionId, 'confirm')}
              >
                确认延续合并
              </button>
              <button
                type="button"
                className="graph-details-close"
                disabled={busy}
                onClick={() => onResolve(item.correctionId, 'cancel')}
              >
                取消此合并
              </button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
