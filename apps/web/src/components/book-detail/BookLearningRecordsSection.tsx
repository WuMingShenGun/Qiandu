import { useEffect, useState, type ReactNode } from 'react';
import type {
  ArchivedCheckpointThread,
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
      ) : (
        <BookLearningRecordsBody records={records} link={link} />
      )}
    </section>
  );
}

type RecordLink = (
  chapterId: string | null,
  title: string | null,
  physicalPage?: number,
) => ReactNode;

export function hasLearningRecords(records: BookLearningRecordsResponse) {
  return (
    records.summary.totalSessions > 0 ||
    records.summary.totalEvents > 0 ||
    records.summary.evaluatedCount > 0 ||
    records.summary.orphanedCount > 0 ||
    records.archivedCheckpoints.length > 0
  );
}

export function BookLearningRecordsBody({
  records,
  link,
}: {
  records: BookLearningRecordsResponse;
  link: RecordLink;
}) {
  if (!hasLearningRecords(records))
    return (
      <p className="text-[var(--qiandu-muted)]">
        暂无学习记录。完成第一次练习后，可以在这里回顾。
      </p>
    );
  return (
    <>
      <p className="text-[var(--qiandu-muted)]">
        {records.summary.totalSessions} 次会话 · {records.summary.totalEvents}{' '}
        条学习事件 · 已判定 {records.summary.evaluatedCount} 个知识点 · 薄弱{' '}
        {records.summary.weakCount} 个
      </p>
      {records.archivedCheckpoints.length > 0 && (
        <ArchivedCheckpoints
          records={records.archivedCheckpoints}
          link={link}
        />
      )}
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
      {records.implementationIntentions.length === 0 && <p>暂无行动意图。</p>}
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
  );
}

const archivedRoleLabels: Readonly<Record<'user' | 'assistant', string>> = {
  user: '我的作答',
  assistant: '伴读反馈',
};

function ArchivedCheckpoints({
  records,
  link,
}: {
  records: readonly ArchivedCheckpointThread[];
  link: RecordLink;
}) {
  return (
    <section
      aria-label="历史问答归档"
      data-archived-checkpoints="true"
      className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
    >
      <div className="space-y-1">
        <h3 className="font-semibold">历史问答归档（只读）</h3>
        <p className="text-[var(--qiandu-muted)]">
          旧版分段式回顾的记录已归档，仅供回看，不会改动你的复习进度。
        </p>
      </div>
      <ul className="space-y-2">
        {records.map((thread) => (
          <li
            key={thread.threadId}
            data-archived-checkpoint={thread.threadId}
            className="rounded-lg border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-paper)] px-2.5 py-2"
          >
            <details className="group">
              <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
                <span className="font-medium">{thread.title}</span>
                <span className="text-[var(--qiandu-muted)]">
                  {thread.messages.length} 条消息
                </span>
                {thread.isConfirmed && (
                  <span className="rounded-full bg-[var(--qiandu-wash)] px-1.5 py-0.5 text-2xs text-[var(--qiandu-accent)]">
                    已确认
                  </span>
                )}
                <span className="ml-auto">
                  {link(thread.chapterId, thread.chapterTitle)}
                </span>
              </summary>
              <div className="mt-2 space-y-2 border-t border-[var(--qiandu-border)]/60 pt-2">
                <p className="text-[var(--qiandu-muted)]">
                  原题：{thread.questionStem ?? '题干未保留'}
                </p>
                {thread.messages.length === 0 ? (
                  <p className="text-[var(--qiandu-muted)]">
                    这条历史记录没有保留消息内容。
                  </p>
                ) : (
                  <ol className="space-y-2">
                    {thread.messages.map((message) => (
                      <li
                        key={message.messageId}
                        data-archived-message-seq={message.seq}
                        className="rounded-md bg-[var(--qiandu-surface)] px-2.5 py-1.5"
                      >
                        <span className="font-medium">
                          {archivedRoleLabels[message.role]}
                        </span>
                        <p className="mt-1 whitespace-pre-wrap break-words">
                          {message.content}
                        </p>
                        {message.thought && (
                          <p className="mt-1 whitespace-pre-wrap break-words text-[var(--qiandu-muted)]">
                            思路：{message.thought}
                          </p>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
