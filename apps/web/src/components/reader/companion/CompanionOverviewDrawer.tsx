import { useEffect, useState } from 'react';
import type {
  CompanionOverviewCluster,
  CompanionOverviewNote,
  CompanionOverviewPoint,
  CompanionOverviewResponse,
  QuoteAnchor,
  ReadingMode,
} from '@qiandu/shared';
import { companionClient } from '../../../lib/companion-client.ts';
import { MasteryBadge } from '../../shared/MasteryBadge.tsx';
import { BookSynthesisPanel } from '../../synthesis/BookSynthesisPanel.tsx';
import { VerdictBadge } from '../VerdictBadge.tsx';
import { describeError } from './useCompanionThread.ts';

const CLUSTER_STATUS_LABELS: Record<
  CompanionOverviewCluster['status'],
  string
> = {
  not_started: '未开始',
  in_progress: '进行中',
  completed: '已完成',
};

function formatDue(dueAt: string | null): string | null {
  if (!dueAt) return null;
  const parsed = new Date(dueAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return `下次回顾 ${parsed.toLocaleDateString('zh-CN')}`;
}

function PointRow({ point }: { readonly point: CompanionOverviewPoint }) {
  const due = formatDue(point.dueAt);
  return (
    <li
      data-companion-overview-point={point.objectId}
      className="space-y-1 rounded-lg border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-surface)] px-2.5 py-2"
    >
      <p className="leading-relaxed">{point.statement}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        <MasteryBadge score={point.masteryScore} color={point.masteryColor} />
        <VerdictBadge verdict={point.lastVerdict} />
        {due && <span className="text-[var(--qiandu-muted)]">{due}</span>}
      </div>
    </li>
  );
}

function ClusterSection({
  cluster,
  total,
}: {
  readonly cluster: CompanionOverviewCluster;
  readonly total: number;
}) {
  const percent =
    cluster.coveredPointCount > 0
      ? Math.round(
          (cluster.evaluatedPointCount / cluster.coveredPointCount) * 100,
        )
      : 0;
  return (
    <article
      data-companion-overview-cluster={cluster.clusterId}
      className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 font-medium">
          论点 {cluster.orderIndex}/{total} · {cluster.claim}
        </p>
        <span className="rounded-full bg-[var(--qiandu-wash)] px-2 py-0.5 text-2xs text-[var(--qiandu-muted)]">
          {CLUSTER_STATUS_LABELS[cluster.status]}
        </span>
      </div>
      <p
        data-companion-cluster-progress={cluster.clusterId}
        className="text-2xs text-[var(--qiandu-muted)]"
      >
        已评 {cluster.evaluatedPointCount}/{cluster.coveredPointCount} 个知识点
      </p>
      <div className="h-1.5 overflow-hidden rounded-full bg-[var(--qiandu-wash)]">
        <div
          data-companion-cluster-bar={cluster.clusterId}
          className="h-full rounded-full bg-[var(--qiandu-accent)]"
          style={{ width: `${percent}%` }}
        />
      </div>
      {cluster.points.length > 0 && (
        <ul className="space-y-1.5">
          {cluster.points.map((point) => (
            <PointRow key={point.objectId} point={point} />
          ))}
        </ul>
      )}
    </article>
  );
}

interface CompanionOverviewDrawerProps {
  readonly bookId: string;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly readingMode?: ReadingMode;
  readonly isOffline?: boolean;
  readonly busy: boolean;
  readonly readOnly?: boolean;
  readonly onClose: () => void;
  readonly onPullNote: (note: CompanionOverviewNote) => void;
  readonly onJumpToAnchor?: (anchor: QuoteAnchor) => void;
}

export function CompanionOverviewDrawer({
  bookId,
  chapterId,
  chapterTitle,
  readingMode = 'cognitive',
  isOffline = false,
  busy,
  readOnly = false,
  onClose,
  onPullNote,
  onJumpToAnchor,
}: CompanionOverviewDrawerProps) {
  const [overview, setOverview] = useState<CompanionOverviewResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(!isOffline && !!chapterId);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [showSynthesis, setShowSynthesis] = useState(false);
  const loadKey = `${bookId}:${chapterId ?? ''}:${isOffline ? 'offline' : 'online'}`;
  const [trackedLoadKey, setTrackedLoadKey] = useState(loadKey);
  if (trackedLoadKey !== loadKey) {
    setTrackedLoadKey(loadKey);
    setOverview(null);
    setError('');
    setLoading(!isOffline && !!chapterId);
  }

  useEffect(() => {
    if (!chapterId || isOffline) return;
    let active = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await companionClient.getOverview(
          bookId,
          chapterId,
          controller.signal,
        );
        if (!active) return;
        setOverview(response);
        setError('');
        setLoading(false);
      } catch (failure) {
        if (!active) return;
        setError(describeError(failure));
        setLoading(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId, chapterId, isOffline, reloadKey]);

  const visibleOverview =
    !isOffline && overview?.chapterId === chapterId ? overview : null;
  const completedClusters =
    visibleOverview?.clusters.filter(
      (cluster) => cluster.status === 'completed',
    ).length ?? 0;
  const bookScope = visibleOverview?.synthesis.bookScope ?? null;

  return (
    <section
      data-companion-overview-drawer="true"
      aria-label="本章总览与沉淀"
      className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 text-xs"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-serif text-sm font-bold">本章总览与沉淀</h3>
          <p className="truncate text-[var(--qiandu-muted)]">
            {visibleOverview?.chapterTitle ?? chapterTitle ?? '当前章节'}
          </p>
        </div>
        <button
          type="button"
          data-companion-overview-close="true"
          className="rounded-full border border-[var(--qiandu-border)] px-2.5 py-1 text-[var(--qiandu-accent)]"
          onClick={onClose}
        >
          收起
        </button>
      </header>

      {!chapterId && !isOffline && (
        <p className="text-[var(--qiandu-muted)]">当前暂无可用章节。</p>
      )}
      {isOffline && (
        <p
          role="status"
          data-companion-overview-offline="true"
          className="text-[var(--qiandu-muted)]"
        >
          离线状态下暂不可加载本章总览，恢复联网后再试。
        </p>
      )}
      {loading && chapterId && !isOffline && (
        <p role="status" className="text-[var(--qiandu-muted)]">
          正在整理本章总览…
        </p>
      )}
      {error && !isOffline && (
        <p role="status" className="text-[var(--qiandu-danger-text)]">
          {error}{' '}
          <button
            type="button"
            className="underline"
            onClick={() => {
              setLoading(true);
              setReloadKey((value) => value + 1);
            }}
          >
            重试
          </button>
        </p>
      )}

      {visibleOverview && (
        <>
          <div data-companion-overview-clusters="true" className="space-y-2">
            <h4 className="font-medium text-[var(--qiandu-ink)]">
              论点进度 · 已完成 {completedClusters}/
              {visibleOverview.clusters.length}
            </h4>
            {visibleOverview.clusters.length === 0 ? (
              <p className="text-[var(--qiandu-muted)]">
                本章没有划分论点，可按下方知识点逐条回顾。
              </p>
            ) : (
              visibleOverview.clusters.map((cluster) => (
                <ClusterSection
                  key={cluster.clusterId}
                  cluster={cluster}
                  total={visibleOverview.clusters.length}
                />
              ))
            )}
            {onJumpToAnchor &&
              visibleOverview.clusters.flatMap((cluster) =>
                cluster.anchors.slice(0, 1).map((anchor) => (
                  <button
                    key={`${cluster.clusterId}-${anchor.physicalPage}-${anchor.startOffset}`}
                    type="button"
                    className="mr-1.5 text-2xs text-[var(--qiandu-accent)] underline"
                    onClick={() => onJumpToAnchor(anchor)}
                  >
                    回看 P.{anchor.physicalPage}
                  </button>
                )),
              )}
          </div>

          {visibleOverview.isolatedObjects.length > 0 && (
            <div data-companion-overview-isolated="true" className="space-y-2">
              <h4 className="font-medium text-[var(--qiandu-ink)]">
                未归入论点的知识点 · {visibleOverview.isolatedObjects.length}
              </h4>
              <ul className="space-y-1.5">
                {visibleOverview.isolatedObjects.map((point) => (
                  <PointRow key={point.objectId} point={point} />
                ))}
              </ul>
            </div>
          )}

          <div data-companion-overview-notes="true" className="space-y-2">
            <h4 className="font-medium text-[var(--qiandu-ink)]">
              本章疑问 / 反对批注 · {visibleOverview.questionNotes.length}
            </h4>
            {visibleOverview.questionNotes.length === 0 ? (
              <p className="text-[var(--qiandu-muted)]">
                本章还没有疑问或反对批注。
              </p>
            ) : (
              <ul className="space-y-1.5">
                {visibleOverview.questionNotes.map((note) => (
                  <li
                    key={note.noteId}
                    data-companion-overview-note={note.noteId}
                    className="space-y-1 rounded-lg border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-surface)] px-2.5 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-[var(--qiandu-muted)]">
                      <span
                        className={
                          note.category === 'disagree'
                            ? 'rounded bg-[var(--qiandu-warn-bg)] px-1.5 py-0.5 font-medium text-[var(--qiandu-warn-text)]'
                            : 'rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-medium text-[var(--qiandu-accent)]'
                        }
                      >
                        {note.category === 'disagree' ? '反对' : '疑问'}
                      </span>
                      {note.physicalPage !== null && (
                        <span>PDF 第 {note.physicalPage} 页</span>
                      )}
                    </div>
                    {note.quote && (
                      <blockquote className="leading-relaxed text-[var(--qiandu-muted)]">
                        「{note.quote}」
                      </blockquote>
                    )}
                    {note.body && (
                      <p className="whitespace-pre-wrap leading-relaxed">
                        {note.body}
                      </p>
                    )}
                    <button
                      type="button"
                      data-companion-pull-note={note.noteId}
                      disabled={busy || readOnly}
                      className="rounded-full bg-[var(--qiandu-accent)] px-2.5 py-1 text-[var(--qiandu-contrast)] disabled:opacity-40"
                      onClick={() => onPullNote(note)}
                    >
                      带入伴读聊聊
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      <div
        data-companion-overview-synthesis="true"
        className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2.5"
      >
        <h4 className="font-medium text-[var(--qiandu-ink)]">整书收官统合台</h4>
        {isOffline ? (
          <p className="text-[var(--qiandu-muted)]">
            离线状态下暂不可查看全书统合状态。
          </p>
        ) : bookScope ? (
          <p className="text-[var(--qiandu-muted)]">
            已读完 {bookScope.completedChapterCount}/
            {bookScope.totalChapterCount} 章 · 已备课{' '}
            {bookScope.preparedChapterCount}/{bookScope.totalChapterCount} 章 ·{' '}
            {bookScope.completedSynthesisId
              ? '已完成整书统合'
              : bookScope.activeSynthesisId
                ? '统合进行中'
                : bookScope.unlocked || bookScope.canStartManually
                  ? '可开启整书统合'
                  : '完成全书阅读后解锁'}
          </p>
        ) : (
          <p className="text-[var(--qiandu-muted)]">暂未获取到全书统合状态。</p>
        )}
        <button
          type="button"
          data-companion-synthesis-open="true"
          disabled={readOnly}
          className="rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1 text-[var(--qiandu-accent)] disabled:opacity-40"
          onClick={() => setShowSynthesis((value) => !value)}
        >
          {showSynthesis ? '收起统合台' : '进入整书收官统合台'}
        </button>
        {showSynthesis && !readOnly && (
          <div data-companion-synthesis-panel="true">
            <BookSynthesisPanel
              bookId={bookId}
              readingMode={readingMode}
              isOffline={isOffline}
            />
          </div>
        )}
      </div>
    </section>
  );
}
