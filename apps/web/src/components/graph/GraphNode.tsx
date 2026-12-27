import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { BookGraphResponse } from '@qiandu/shared';
import {
  chapterLabel,
  isInteractiveNode,
  type GraphChapter,
  type LayoutNode,
} from './graph-layout.ts';

type Props = {
  node: LayoutNode;
  graph: BookGraphResponse;
  chapter: GraphChapter | undefined;
  merging: boolean;
  disabled: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
  onToggleExpand: (viewId: string) => void;
  onActivate: (node: LayoutNode) => void;
  onDeactivate: (node: LayoutNode) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>, viewId: string) => void;
};

const colorLabels = {
  gray: '未评估',
  red: '需复习',
  yellow: '接近阈值',
  green: '掌握良好',
  exempt: '顺延豁免',
} as const;
const verdictLabels = {
  hit: '掌握',
  partial: '部分掌握',
  missed: '未掌握',
} as const;
const verdictAria = {
  hit: '掌握良好',
  partial: '部分掌握',
  missed: '未掌握',
} as const;

export function GraphNodeView({
  node,
  graph,
  chapter,
  selected,
  merging,
  disabled,
  onSelect,
  onToggleExpand,
  onActivate,
  onDeactivate,
  onKeyDown,
}: Props) {
  const cluster = node.cluster;
  const members = cluster
    ? new Set([
        ...cluster.childObjectIds,
        ...cluster.childSnapshots.map((child) => child.id),
      ]).size
    : 0;
  const title = Array.from(chapter?.title ?? '');
  const shortTitle =
    title.length > 9 ? title.slice(0, 8).join('') + '…' : chapter?.title;
  const object = node.object;
  const exempt = graph.mode === 'cognitive' && object?.exempt === true;
  const relearn = !exempt && graph.mode === 'cognitive' && object?.needsRelearn;
  const color = exempt
    ? 'exempt'
    : relearn
      ? 'red'
      : object && graph.mode === 'cognitive' && chapter?.read === true
        ? object.masteryColor
        : 'gray';
  const unprepared = chapter ? chapter.structureState !== 'available' : false;
  const read = chapter?.read === true;
  const className = [
    'graph-node',
    disabled ? 'graph-node--blocked' : '',
    `graph-node--${node.kind}`,
    node.kind === 'object' || node.kind === 'cluster'
      ? `graph-node--${color}`
      : '',
    unprepared ? 'graph-node--unprepared' : '',
    read && node.kind !== 'root' && node.kind !== 'isolated'
      ? 'graph-node--read'
      : '',
    node.expandable ? 'graph-node--expandable' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const interactive = isInteractiveNode(node);
  const selectedPressed =
    (node.kind === 'cluster' || node.kind === 'object') && selected;
  function activate() {
    onActivate(node);
  }
  function deactivate() {
    onDeactivate(node);
  }
  function click() {
    if (node.kind === 'chapter' || node.kind === 'isolated') {
      if (node.expandable) onToggleExpand(node.viewId);
      return;
    }
    if (node.kind === 'cluster' || node.kind === 'object') onSelect(node.id);
  }
  const body = (
    <>
      {cluster && graph.mode === 'cognitive' && (
        <span
          className="graph-coverage"
          title="已判定的知识点数占该论点全部知识点数的比例"
          style={{
            background: `conic-gradient(var(--qiandu-sage) ${cluster.coverage * 100}%, var(--qiandu-border) 0)`,
          }}
        >
          <span>{Math.round(cluster.coverage * 100)}%</span>
        </span>
      )}
      {node.kind === 'root' && (
        <span className="graph-node-content">
          <strong>全书</strong>
          <small>
            {graph.mode === 'reflective' ? '阅读体悟' : '认知理解'} ·{' '}
            {graph.clusters.length} 个论点 · {graph.objects.length} 个知识点
          </small>
        </span>
      )}
      {node.kind === 'chapter' && (
        <span className="graph-node-content">
          <strong>{chapter ? chapterLabel(chapter) : node.id}</strong>
          <small>
            第 {Number(chapter?.chapterIndex ?? 0) + 1} 章
            {!unprepared && (chapter?.read ? ' · 已读' : ' · 已备课')}
          </small>
        </span>
      )}
      {node.kind === 'isolated' && (
        <span className="graph-node-content">
          <strong>孤立知识点</strong>
          <small title={chapter?.title}>
            {node.childCount} 个 · {shortTitle ?? '未归入论点'}
          </small>
        </span>
      )}
      {node.kind === 'cluster' && cluster && (
        <>
          <span className="graph-node-content">
            <strong>{cluster.claim}</strong>
            <small title={chapter?.title}>
              {graph.mode === 'cognitive' && members > 0 && (
                <span title="已判定的知识点数 / 该论点全部知识点数">
                  {Math.round(cluster.coverage * members)}/{members} 已判定
                  ·{' '}
                </span>
              )}
              {cluster.stale && '结构待更新 · '}
              {shortTitle ?? '论点'}
            </small>
          </span>
          {graph.mode === 'cognitive' &&
            (cluster.hasRed || cluster.hasYellow) && (
              <span
                className={`graph-risk ${cluster.hasRed ? 'graph-risk--red' : 'graph-risk--yellow'}`}
                aria-label={
                  cluster.hasRed ? '包含需复习的知识点' : '包含接近阈值的知识点'
                }
              />
            )}
        </>
      )}
      {node.kind === 'object' && object && (
        <>
          <span className="graph-node-content">
            <strong>{object.statement}</strong>
            <small title={chapter?.title}>
              {node.sharedCount === 0 && shortTitle && shortTitle + ' · '}
              {unprepared
                ? '未备课'
                : graph.mode === 'reflective'
                  ? '知识点'
                  : relearn
                    ? '待重学'
                    : colorLabels[color]}
              {object.waitingForAdmission ? ' · 等待排入复习' : ''}
              {graph.mode === 'cognitive' && object.status === 'paused_quota'
                ? ' · 超出本书复习上限，暂缓排入'
                : ''}
            </small>
            {node.sharedCount > 1 && (
              <span className="graph-shared-badge">
                共属 {node.sharedCount} 论点
              </span>
            )}
          </span>
          {exempt && (
            <span role="img" aria-label="顺延豁免中">
              ⏳
            </span>
          )}
          {!exempt && object.lastVerdict && graph.mode === 'cognitive' && (
            <span
              className={`graph-quality graph-quality--${object.lastVerdict}`}
              aria-label={`上次作答质量：${verdictAria[object.lastVerdict]}`}
            >
              {verdictLabels[object.lastVerdict]}
            </span>
          )}
        </>
      )}
    </>
  );
  return (
    <div
      className="graph-node-wrap"
      style={{
        left: node.x,
        top: node.y,
        width: node.width,
        height: node.height,
      }}
    >
      {interactive ? (
        <button
          type="button"
          disabled={disabled}
          className={className}
          data-graph-node={node.id}
          data-graph-view-id={node.viewId}
          data-graph-kind={node.kind}
          aria-pressed={
            node.kind === 'cluster' || node.kind === 'object'
              ? selectedPressed
              : undefined
          }
          onPointerEnter={activate}
          onPointerLeave={deactivate}
          onFocus={activate}
          onBlur={deactivate}
          onClick={click}
          onKeyDown={(event) => onKeyDown(event, node.viewId)}
        >
          {body}
        </button>
      ) : (
        <div
          className={className}
          data-graph-node={node.id}
          data-graph-view-id={node.viewId}
          data-graph-kind={node.kind}
          role="note"
        >
          {body}
        </div>
      )}
      {!merging && node.expandable && (
        <button
          type="button"
          className="graph-node-toggle"
          data-graph-toggle={node.viewId}
          aria-expanded={node.expanded}
          aria-label={`${node.expanded ? '收起' : '展开'}${
            node.kind === 'chapter'
              ? '章节'
              : node.kind === 'cluster'
                ? '论点'
                : '孤立知识点'
          }`}
          onClick={(event) => {
            event.stopPropagation();
            onToggleExpand(node.viewId);
          }}
        >
          {node.expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}
