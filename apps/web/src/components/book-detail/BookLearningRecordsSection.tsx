import { useEffect, useState } from 'react';
import type {
  BookChapterSummary,
  BookLearningRecordsResponse,
} from '@qiandu/shared';
import { buildBookReadHashUrl } from '../../lib/hash-route.ts';
import { prepClient } from '../../lib/prep-client.ts';

interface Props {
  bookId: string;
  refreshToken: number;
  chapters: readonly BookChapterSummary[];
  onJump: (page: number) => void;
}

export function BookLearningRecordsSection({
  bookId,
  refreshToken,
  chapters,
  onJump,
}: Props) {
  const [trackedBookId, setTrackedBookId] = useState(bookId);
  const [records, setRecords] = useState<BookLearningRecordsResponse | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  if (trackedBookId !== bookId) {
    setTrackedBookId(bookId);
    setRecords(null);
    setFailed(false);
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void prepClient
      .getBookLearningRecords(bookId, signal)
      .then((result) => {
        if (signal.aborted) return;
        setRecords(result);
        setFailed(false);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [bookId, refreshToken]);
  function link(
    chapterId: string | null,
    title: string | null,
    physicalPage?: number,
  ) {
    const page =
      physicalPage ??
      chapters.find((chapter) => chapter.id === chapterId)?.startPhysicalPage;
    if (!page) return title ?? '全书';
    return (
      <a
        className="text-[var(--qiandu-accent)] underline underline-offset-2"
        href={`${buildBookReadHashUrl(bookId)}?page=${page}`}
        onClick={() => onJump(page)}
      >
        {title ?? '原文'} · 第 {page} 页
      </a>
    );
  }
  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs leading-relaxed text-[var(--qiandu-ink)]">
      <h2 className="font-serif text-sm font-bold">学习记录</h2>
      {!records ? (
        <p>{failed ? '暂时无法加载学习记录。' : '正在加载学习记录…'}</p>
      ) : !records.summary.totalSessions &&
        !records.summary.totalEvents &&
        !records.summary.evaluatedCount &&
        !records.summary.orphanedCount ? (
        <p className="text-[var(--qiandu-muted)]">
          暂无学习记录。完成第一次练习后，可以在这里回顾。
        </p>
      ) : (
        <>
          <p className="text-[var(--qiandu-muted)]">
            {records.summary.totalSessions} 次会话 ·{' '}
            {records.summary.totalEvents} 条学习事件 · 已判定{' '}
            {records.summary.evaluatedCount} 个知识点 · 薄弱{' '}
            {records.summary.weakCount} 个
          </p>
          <h3 className="font-semibold">最近会话</h3>
          <ul className="space-y-2">
            {records.sessions.map((session) => (
              <li key={session.sessionId}>
                {link(session.chapterId, session.chapterTitle)} ·{' '}
                {new Date(session.startedAt).toLocaleString('zh-CN')} ·{' '}
                {session.status === 'active' ? '进行中' : '已结束'} ·{' '}
                {session.eventCount} 条记录
              </li>
            ))}
          </ul>
          <h3 className="font-semibold">薄弱知识点</h3>
          {records.weakPoints.length === 0 && <p>暂无薄弱知识点。</p>}
          <ul className="space-y-2">
            {records.weakPoints.map((point) => (
              <li key={point.objectId}>
                {point.statement} ·{' '}
                {link(
                  point.chapterId,
                  point.chapterTitle,
                  point.anchors[0]?.physicalPage,
                )}
              </li>
            ))}
          </ul>
          {records.explanations.length > 0 && (
            <h3 className="font-semibold">讲解小结</h3>
          )}
          {records.explanations.map((entry) => (
            <div key={entry.eventId}>
              {link(entry.chapterId, entry.chapterTitle)} · {entry.summary}
              {entry.weakStatements.map((statement) => (
                <p key={statement}>还需厘清 · {statement}</p>
              ))}
            </div>
          ))}
          <h3 className="font-semibold">行动意图（如果…那么…）</h3>
          {records.implementationIntentions.length === 0 && (
            <p>暂无行动意图。</p>
          )}
          <ul className="space-y-2">
            {records.implementationIntentions.map((item) => (
              <li key={item.eventId}>
                {item.intentionText} ·{' '}
                {link(
                  item.chapterId,
                  item.chapterTitle,
                  item.anchors[0]?.physicalPage,
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
