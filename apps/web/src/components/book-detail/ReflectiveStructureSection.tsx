import { GraphEntryLink } from './GraphEntryLink.tsx';
import {
  isTerminalJobStatus,
  STRUCTURE_ANCHOR_INVALID,
  type BookSummary,
  type CapabilitiesResponse,
  type StructureCluster,
} from '@qiandu/shared';
import { prepClient } from '../../lib/prep-client.ts';
import { buildBookReadHashUrl } from '../../lib/hash-route.ts';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import { PrepJobProgress } from './BookPrepProgressSection.tsx';
import { usePreparation } from './usePreparation.ts';
import { blockedReasons } from './prep-state.ts';

export function ReflectiveOutline({
  bookId,
  outline,
}: {
  bookId: string;
  outline: readonly StructureCluster[];
}) {
  const link = (node: { id: string; text: string; physicalPage: number }) => (
    <a
      className="block rounded-lg px-3 py-2 hover:bg-[var(--qiandu-wash)]"
      href={buildBookReadHashUrl(bookId, node.physicalPage)}
    >
      {node.text}
      <span className="ml-2 text-[var(--qiandu-muted)]">
        第 {node.physicalPage} 页
      </span>
    </a>
  );
  return (
    <ol className="space-y-3 text-[var(--qiandu-ink)]">
      {outline.map((cluster) => (
        <li key={cluster.id}>
          {cluster.kind === 'chapter' ? (
            <h3 className="px-3 py-2 font-medium">{cluster.text}</h3>
          ) : (
            link(cluster)
          )}
          <ul className="ml-5 border-l border-[var(--qiandu-border)]">
            {cluster.children.map((child) => (
              <li key={child.id}>{link(child)}</li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}

export function ReflectiveStructureSection({
  book,
  capabilities,
}: {
  book: BookSummary;
  capabilities: CapabilitiesResponse | null;
}) {
  const { prep, pending, error, submit, refresh } = usePreparation(book.id);
  const job = prep?.latestPrepJob;
  const active = job && !isTerminalJobStatus(job.status);
  const reason = capabilities?.features.prep.reason;
  const setupRequired =
    book.importStatus === 'readable' && needsModelSetup(reason);
  const blocked =
    book.importStatus !== 'readable'
      ? '解析完成后可生成全书结构。'
      : reason
        ? blockedReasons[reason]
        : !capabilities?.features.prep.available
          ? '暂时无法确认备课能力。'
          : null;
  const retry = job && (job.status === 'canceled' || job.status === 'failed');
  const available = prep?.outline ?? [];
  const waitingForOcr = prep?.chapters.some(
    (chapter) => chapter.structureState === 'needs_ocr',
  );
  const canGenerate = prep?.chapters.some(
    (chapter) => chapter.structureState === 'missing',
  );
  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs text-[var(--qiandu-ink)]">
      <h2 className="font-serif text-sm font-bold">全书结构</h2>
      {!setupRequired && (
        <GraphEntryLink
          book={book}
          capabilities={capabilities}
          prep={prep}
          offline={false}
        />
      )}
      {job && (
        <div className="space-y-2">
          <p role="status">
            {active
              ? '正在生成结构'
              : job.status === 'canceled'
                ? '结构生成已取消'
                : job.status === 'failed'
                  ? '结构生成失败'
                  : !available.length
                    ? '未生成可导航的结构'
                    : canGenerate || waitingForOcr
                      ? '部分结构可用'
                      : '结构生成已完成'}{' '}
          </p>
          <PrepJobProgress job={job} neutral />
        </div>
      )}
      {waitingForOcr && (
        <p>部分页面尚无可读取文字，请先完成 OCR，再为这些章节生成结构。</p>
      )}
      {!available.length && !waitingForOcr && (
        <p className="text-[var(--qiandu-muted)]">
          尚无可展示的全书结构。生成后可沿论证簇与要点直达原文。
        </p>
      )}
      {prep?.chapters.some(
        (chapter) =>
          chapter.chapterPrepState.errorCode === STRUCTURE_ANCHOR_INVALID,
      ) && <p>部分论证簇的原文锚点校验失败，可重试生成。</p>}
      <ReflectiveOutline bookId={book.id} outline={available} />
      {active ? (
        <button
          disabled={pending}
          onClick={() =>
            void submit((signal) => prepClient.cancelJob(job.id, signal))
          }
        >
          取消生成
        </button>
      ) : setupRequired ? (
        <AiUnavailableInlineCard reason={reason} />
      ) : (
        canGenerate &&
        book.importStatus === 'readable' && (
          <button
            className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2 disabled:opacity-50"
            disabled={pending || !!blocked || !prep}
            onClick={() =>
              void submit((signal) =>
                retry && prep?.latestPrepMode === 'structure_only'
                  ? prepClient.retryJob(job.id, signal)
                  : prepClient.startBookStructure(book.id, signal),
              )
            }
          >
            {retry ? '断点重试' : '生成全书结构'}
          </button>
        )
      )}
      {blocked && !setupRequired && <p>{blocked}</p>}
      {error && (
        <p role="alert">
          {error} <button onClick={refresh}>刷新进度</button>
        </p>
      )}
    </section>
  );
}
