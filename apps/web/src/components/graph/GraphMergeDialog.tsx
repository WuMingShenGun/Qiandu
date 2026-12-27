import type { GraphObject, ReadingMode } from '@qiandu/shared';
import {
  GraphCorrectionDialog,
  type CorrectionNode,
  type ApplyCorrection,
} from './GraphCorrectionMenu.tsx';

type Pair = { from: CorrectionNode; to: CorrectionNode; mode: ReadingMode };

export function nodeTitle(node: CorrectionNode) {
  return 'claim' in node ? node.claim : node.statement;
}

function progress(from: GraphObject, to: GraphObject) {
  const source =
    from.reviewStability ?? from.reviewHistory[0]?.schedulerAfter.stability;
  const target =
    to.reviewStability ?? to.reviewHistory[0]?.schedulerAfter.stability;
  if (source === undefined && target === undefined) return '双方暂无复习进度。';
  const winner = (source ?? -1) > (target ?? -1) ? from : to;
  const reason =
    source === undefined || target === undefined
      ? '此侧已有复习记录'
      : source === target
        ? '稳定度相同，沿用保留节点的记录'
        : '此侧稳定度更高';
  return (
    '采用「' +
    winner.statement +
    '」的复习进度（' +
    reason +
    '）。双方复习记录将合并。'
  );
}

export function MergeSummary({ from, to, mode }: Pair) {
  return (
    <>
      <p>
        将「{nodeTitle(from)}」合并到「{nodeTitle(to)}」，保留「{nodeTitle(to)}
        」。
      </p>
      <p>
        {mode === 'reflective'
          ? '阅读体悟模式下不安排复习。'
          : 'statement' in from && 'statement' in to
            ? progress(from, to)
            : '两个论点下的知识点将合在一起，各自保留复习进度。'}
      </p>
      <strong>合并操作不可撤销（合并后仅可停用复习）</strong>
    </>
  );
}

export function GraphMergeDialog({
  from,
  to,
  mode,
  onCancel,
  onCorrect,
}: Pair & { onCancel: () => void; onCorrect: ApplyCorrection }) {
  return (
    <GraphCorrectionDialog
      title="确认合并节点"
      action="确认合并"
      onCancel={onCancel}
      onConfirm={() => {
        onCancel();
        onCorrect({
          kind: 'merge_node',
          targetLayer: 'claim' in from ? 'l1' : 'l2',
          primaryId: to.id,
          secondaryId: from.id,
        });
      }}
    >
      <MergeSummary from={from} to={to} mode={mode} />
    </GraphCorrectionDialog>
  );
}
