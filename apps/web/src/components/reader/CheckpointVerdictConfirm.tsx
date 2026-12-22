import { useEffect, useRef, useState } from 'react';
import type {
  CheckpointItemView,
  CheckpointRating,
  PendingCheckpointVerdict,
  PointAdjustmentAction,
  PointVerdict,
  PreviewCheckpointAdjustResponse,
  QuoteAnchor,
} from '@qiandu/shared';
import { checkpointClient } from '../../lib/checkpoint-client.ts';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';
import {
  checkpointError,
  verdictAdjustmentRows,
  type Adjustments,
} from './checkpoint-ui-state.ts';

const verdictLabels = { hit: '命中', partial: '部分', missed: '未命中' };
const ratings = { again: '重来', hard: '吃力', good: '良好' };
const choices: ReadonlyArray<[PointAdjustmentAction, string]> = [
  ['accept', '接受'],
  ['downgrade_one', '下调一档'],
  ['disable', '这个不用记'],
];

function PointSummary({
  statement,
  verdict,
  rating,
  dueAt,
  waiting,
}: {
  statement: string;
  verdict: PointVerdict | null;
  rating: CheckpointRating | null;
  dueAt?: string | null;
  waiting?: boolean;
}) {
  return (
    <>
      <p className="text-sm font-medium">{statement}</p>
      <div
        className="flex flex-wrap items-center gap-2 text-xs"
        aria-live="polite"
      >
        {verdict && (
          <span className="rounded-full bg-[var(--qiandu-wash)] px-2 py-0.5 text-[var(--qiandu-sage)]">
            {verdictLabels[verdict]}
          </span>
        )}
        {waiting ? (
          '正在重算…'
        ) : (
          <>
            {rating ? (
              <>
                {ratings[rating]} ·{' '}
                {dueAt
                  ? `下次复习 ${new Date(dueAt).toLocaleDateString('zh-CN')}`
                  : '暂未排期'}
              </>
            ) : (
              '不计入复习'
            )}
          </>
        )}
      </div>
    </>
  );
}

export function FinalCheckpointSummary({
  item,
  summary = item.confirmedSummary,
  showThought = true,
}: {
  item: CheckpointItemView;
  summary?: CheckpointItemView['confirmedSummary'];
  showThought?: boolean;
}) {
  return (
    <section className="space-y-3" aria-label="已确认的判定">
      <h4 className="font-semibold text-[var(--qiandu-sage)]">
        已作答 · 判定已确认
      </h4>
      {showThought && <ThoughtBlock thought={summary?.thought} />}
      {summary?.results.map((result) => {
        const point = summary?.pointJudgments.find(
          (entry) => entry.objectId === result.objectId,
        );
        return (
          <div
            key={result.objectId}
            className="space-y-2 border-t border-[var(--qiandu-border)] pt-3"
          >
            <PointSummary
              statement={point?.statement ?? '知识点'}
              verdict={point?.verdict ?? null}
              rating={result.finalRating}
              dueAt={result.dueAt}
            />
          </div>
        );
      })}
    </section>
  );
}

export function CheckpointVerdictConfirm({
  bookId,
  questionId,
  verdict,
  busy,
  onJump,
  onConfirm,
  confirmLabel = '就这样',
  showNarrative = true,
  previewAdjustments = checkpointClient.previewCheckpointAdjustments,
}: {
  bookId: string;
  questionId: string;
  verdict: PendingCheckpointVerdict;
  busy: boolean;
  onJump: (anchor: QuoteAnchor) => void;
  onConfirm: (adjustments: Adjustments) => void;
  confirmLabel?: string;
  showNarrative?: boolean;
  previewAdjustments?: typeof checkpointClient.previewCheckpointAdjustments;
}) {
  const [expanded, setExpanded] = useState(false);
  const [adjustments, setAdjustments] = useState<Adjustments>({});
  const [preview, setPreview] =
    useState<PreviewCheckpointAdjustResponse | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);

  async function change(next: Adjustments) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setAdjustments(next);
    setWaiting(true);
    setError('');
    setPreview(null);
    try {
      const result = await previewAdjustments(
        bookId,
        questionId,
        {
          eventId: verdict.eventId,
          adjustments: next,
          tzOffset: -new Date().getTimezoneOffset(),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) setPreview(result);
    } catch (cause) {
      if (!controller.signal.aborted) setError(checkpointError(cause).message);
    } finally {
      if (!controller.signal.aborted) setWaiting(false);
    }
  }
  const rows = verdictAdjustmentRows(verdict, adjustments, preview);
  const changed = rows.filter((row) => row.action !== 'accept').length;
  const confirm = (
    <button
      type="button"
      className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
      disabled={busy || waiting || !!error}
      onClick={() => onConfirm(adjustments)}
    >
      {confirmLabel}
    </button>
  );
  return (
    <section className="space-y-3" aria-label="待确认判定">
      <h4 className="font-serif text-base font-semibold">
        整题建议 · {ratings[verdict.wholeSuggestedRating]}
      </h4>
      {showNarrative && (
        <>
          <ThoughtBlock thought={verdict.thought} />
          <SafeMarkdown>{verdict.overallFeedback}</SafeMarkdown>
          <p className="rounded-lg bg-[var(--qiandu-wash)] px-2 py-1 text-xs text-[var(--qiandu-muted)]">
            {verdict.providerName} · {verdict.modelUsed} · 推理{' '}
            {verdict.reasoningLevel ?? '默认'}
          </p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {confirm}
        <button
          type="button"
          aria-expanded={expanded}
          disabled={busy}
          onClick={() => setExpanded(!expanded)}
          className="text-[var(--qiandu-accent)]"
        >
          {expanded ? '收起调整' : '逐点调整'}
        </button>
        {changed > 0 && <span>已调整 {changed} 点</span>}
      </div>
      {error && (
        <p role="status">
          {error}{' '}
          <button
            type="button"
            onClick={() => void change(adjustments)}
            className="underline"
          >
            重新预览
          </button>
        </p>
      )}
      {expanded && (
        <button
          type="button"
          disabled={busy}
          className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2"
          onClick={() =>
            void change(
              Object.fromEntries(
                rows.map(({ point }) => [point.objectId, 'downgrade_one']),
              ),
            )
          }
        >
          全部下调一档
        </button>
      )}
      <ol className="space-y-4">
        {rows.map(({ point, action, preview: result }, index) => (
          <li
            key={point.objectId}
            data-point={point.objectId}
            className="space-y-2 border-t border-[var(--qiandu-border)] pt-3"
          >
            <PointSummary
              statement={point.statement}
              verdict={point.verdict}
              waiting={waiting}
              rating={result ? result.finalRating : point.suggestedRating}
              dueAt={
                result
                  ? result.dueAt
                  : verdict.previewDueByObjectId[point.objectId]
              }
            />
            <SafeMarkdown>{point.feedback}</SafeMarkdown>
            {point.evidenceAnchors.map((anchor, position) => (
              <CitationBlock
                key={position}
                anchor={anchor}
                onJumpToAnchor={onJump}
              />
            ))}
            {expanded && (
              <div
                role="group"
                aria-label={`第 ${index + 1} 点调整`}
                className="flex rounded-lg bg-[var(--qiandu-wash)] p-1 text-xs"
              >
                {choices.map(([value, label]) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={value === action}
                    disabled={busy}
                    onClick={() =>
                      void change({ ...adjustments, [point.objectId]: value })
                    }
                    className="grow rounded-md px-1 py-2 aria-pressed:bg-[var(--qiandu-surface)] aria-pressed:text-[var(--qiandu-accent)] aria-pressed:shadow-sm"
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
