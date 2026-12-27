import { useEffect, useRef, useState } from 'react';
import {
  getReviewRatingSource,
  type ReviewQueueSummaryResponse,
  type ReviewUpcomingResponse,
  type ReviewSession,
  type ReviewRating,
  type QuoteAnchor,
  type ReviewPointResult,
} from '@qiandu/shared';
import { reviewClient } from '../lib/review-client.ts';
import { buildBookReadHashUrl } from '../lib/hash-route.ts';
import { authClient } from '../lib/auth-client.ts';
import { ReviewSessionFlow } from './ReviewSessionFlow.tsx';
import { TermHint } from './shared/TermHint.tsx';
import { ReviewUpcomingSection } from './ReviewUpcomingSection.tsx';
import {
  reviewRatingLabels,
  reviewResultStatement,
} from './review-ui-state.ts';

const requestId = () => globalThis.crypto.randomUUID();
const fetchUpcoming = (signal?: AbortSignal) =>
  reviewClient.upcoming({ tzOffset: -new Date().getTimezoneOffset() }, signal);

export function ReviewPage({
  isOffline,
  onSummary,
}: {
  isOffline: boolean;
  onSummary?: (summary: ReviewQueueSummaryResponse) => void;
}) {
  const [summary, setSummary] = useState<ReviewQueueSummaryResponse | null>(
    null,
  );
  const [upcoming, setUpcoming] = useState<ReviewUpcomingResponse | null>(null);
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ratings, setRatings] = useState<readonly ReviewRating[]>([]);
  const [results, setResults] = useState<readonly ReviewPointResult[]>([]);
  const [allowPaste, setAllowPaste] = useState(false);
  const saveSequence = useRef(new Map<string, number>());
  const saveQueue = useRef(Promise.resolve());
  const mounted = useRef(true);
  const activeSaveKey = useRef('');
  const upcomingSequence = useRef(0);
  function refreshUpcoming(signal?: AbortSignal) {
    const sequence = ++upcomingSequence.current;
    return fetchUpcoming(signal)
      .then((value) => {
        if (mounted.current && sequence === upcomingSequence.current)
          setUpcoming(value);
      })
      .catch(() => {
        // Keep the last loaded plan when a refresh fails or is aborted.
      });
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (isOffline) return;
    const controller = new AbortController();
    let active = true;
    void Promise.all([
      reviewClient.summary(),
      reviewClient.active(),
      authClient.getCognitiveSettings(),
    ])
      .then(([value, current, settings]) => {
        if (active) {
          setSummary(value);
          setSession(current.session);
          setResults(current.session?.draft?.results ?? []);
          setAllowPaste(settings.allowAnswerPaste);
        }
      })
      .catch((failure: unknown) => {
        if (active)
          setError(failure instanceof Error ? failure.message : '复习暂不可用');
      });
    void refreshUpcoming(controller.signal);
    return () => {
      active = false;
      controller.abort();
    };
  }, [isOffline]);
  useEffect(() => {
    if (summary) onSummary?.(summary);
  }, [summary, onSummary]);
  const current = session?.current;
  const draft = session?.draft;
  const activeEntity =
    session && current
      ? `${session.id}:${current.leaseToken}:${session.stage}`
      : '';

  async function run(action: () => Promise<void | { session: ReviewSession }>) {
    setBusy(true);
    setError('');
    setNotice('');
    activeSaveKey.current = '';
    try {
      const response = await action();
      if (!mounted.current) return;
      if (response) setSession(response.session);
    } catch (failure) {
      if (!mounted.current) return;
      setError(failure instanceof Error ? failure.message : '保存失败');
      const latest = await (
        session && !session.closedAt
          ? reviewClient.session(session.id)
          : reviewClient.active()
      ).catch(() => null);
      if (latest && mounted.current) {
        setSession(latest.session);
        if (
          !latest.session?.current ||
          latest.session.current.leaseToken !== current?.leaseToken
        ) {
          setRatings([]);
          setResults(latest.session?.draft?.results ?? []);
        }
      }
    } finally {
      const [latestSummary] = await Promise.all([
        reviewClient.summary().catch(() => null),
        refreshUpcoming(),
      ]);
      if (mounted.current) {
        if (latestSummary) setSummary(latestSummary);
        setBusy(false);
      }
    }
  }
  async function saveText(
    stage: NonNullable<ReviewSession['stage']>,
    patch: Partial<NonNullable<ReviewSession['draft']>>,
  ) {
    if (!session || !current || !draft) return;
    const entityKey = activeEntity;
    activeSaveKey.current = entityKey;
    const sequence = (saveSequence.current.get(entityKey) ?? 0) + 1;
    saveSequence.current.set(entityKey, sequence);
    const updated = { ...draft, ...patch };
    setSession({ ...session, draft: updated });
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        await reviewClient.saveDraft(
          session.id,
          requestId(),
          current.leaseToken,
          stage,
          updated,
        );
      } catch (failure) {
        if (
          mounted.current &&
          activeSaveKey.current === entityKey &&
          sequence === saveSequence.current.get(entityKey)
        )
          setError(failure instanceof Error ? failure.message : '保存失败');
      }
    });
    await saveQueue.current;
  }
  async function loadNext(id: string) {
    const next = await reviewClient.next(id, requestId());
    const latest = await reviewClient.session(id);
    if (mounted.current) {
      setNotice(next.notice ?? '');
      setSession(latest.session);
      setRatings([]);
      setResults(latest.session.draft?.results ?? []);
    }
  }
  async function start() {
    const { session } = await reviewClient.start(requestId());
    await loadNext(session.id);
  }
  async function deferAndContinue() {
    if (!session || !current) return;
    await run(async () => {
      await reviewClient.defer(session.id, requestId(), current.leaseToken);
      await loadNext(session.id);
    });
  }
  function chooseRating(
    rating: ReviewRating,
    finalRating: ReviewRating['finalRating'],
  ) {
    if (!draft) return;
    setRatings((old) => [
      ...(old.length ? old : draft.ratings).filter(
        (item) => item.objectId !== rating.objectId,
      ),
      {
        ...rating,
        finalRating,
        ratingSource: getReviewRatingSource(
          finalRating,
          rating.suggestedRating,
        ),
      },
    ]);
  }
  function ratingsForCurrentQuestion() {
    const current = session?.current;
    const currentDraft = session?.draft;
    if (!current || !currentDraft) return [];
    const chosen: ReviewRating[] = [];
    for (const point of current.coverage) {
      const selected = ratings.find((item) => item.objectId === point.objectId);
      const saved = currentDraft.ratings.find(
        (item) => item.objectId === point.objectId,
      );
      if (!selected && !saved)
        throw new Error('Review ratings are incomplete.');
      chosen.push(selected ?? saved!);
    }
    return chosen;
  }
  async function showReviewResults() {
    const current = session?.current;
    if (!session || !current) return;
    const chosen = ratingsForCurrentQuestion();
    await run(async () => {
      await reviewClient.ratings(
        session.id,
        requestId(),
        current.leaseToken,
        chosen,
      );
      const response = await reviewClient.submit(
        session.id,
        requestId(),
        current.leaseToken,
        chosen,
      );
      if (mounted.current) {
        setSession(response.session);
        setResults(response.results);
        setRatings(chosen);
      }
    });
  }
  async function updateReviewRatings() {
    const current = session?.current;
    if (!session || !current) return;
    const chosen = ratingsForCurrentQuestion();
    await run(async () => {
      const response = await reviewClient.ratings(
        session.id,
        requestId(),
        current.leaseToken,
        chosen,
      );
      if (mounted.current) {
        setSession(response.session);
        setResults(response.session.draft?.results ?? []);
        setRatings([]);
      }
    });
  }
  async function finishAndSaveReview(continueQueue = false) {
    const current = session?.current;
    if (!session || !current || !draft) return;
    const chosen = ratingsForCurrentQuestion();
    await run(async () => {
      await reviewClient.ratings(
        session.id,
        requestId(),
        current.leaseToken,
        chosen,
      );
      const response = await reviewClient.close(session.id, requestId());
      if (mounted.current) {
        setSession(response.session);
        setResults(response.results ?? draft.results ?? []);
        setRatings([]);
      }
      if (
        continueQueue &&
        mounted.current &&
        (await reviewClient.summary()).groupCount > 0
      )
        await start();
    });
  }
  async function exitReview() {
    if (!session) return;
    await run(async () => {
      await reviewClient.close(session.id, requestId());
      if (mounted.current) {
        setSession(null);
        setRatings([]);
      }
    });
  }
  function jump(anchor: QuoteAnchor) {
    window.location.hash = buildBookReadHashUrl(
      current?.bookId ?? '',
      anchor.physicalPage,
      undefined,
      {
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        layerType: anchor.layerType,
      },
    );
  }
  return (
    <main className="mx-auto w-full max-w-3xl space-y-5 px-4 py-8 sm:px-6">
      <header className="rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6">
        <h1 className="text-xl font-semibold">间隔复习</h1>
        {summary && (
          <p className="mt-2 text-sm text-[var(--qiandu-muted)]">
            今天 {summary.dueCount} 个到期 · {summary.newCount} 个新 · 分{' '}
            {summary.groupCount} 组 · 待安排复习 {summary.backlogCount}
            <br />
            另有 {summary.waitingCount} 个已学完，等待排入每日复习 ·{' '}
            {summary.unauthorizedCount} 个因未授权暂不可复习
            <br />
            今日还可加入：新增 {summary.remainingNew} · 总量{' '}
            {summary.remainingTotal}
          </p>
        )}
      </header>
      {!current && (
        <ReviewUpcomingSection
          upcoming={upcoming}
          tzOffset={-new Date().getTimezoneOffset()}
        />
      )}
      {isOffline ? <p role="status">复习需要连接个人服务端。</p> : null}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {summary && summary.groupCount === 0 && !session && (
        <p role="status">今天没有到期的复习</p>
      )}
      {!session && !isOffline && (
        <button
          disabled={busy || !summary?.groupCount}
          onClick={() => void run(start)}
          className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
        >
          开始复习
        </button>
      )}
      {session && !current && !session.closedAt && summary?.groupCount ? (
        <>
          <button
            disabled={busy}
            onClick={() => void run(() => loadNext(session.id))}
          >
            下一题
          </button>
          <button disabled={busy} onClick={() => void exitReview()}>
            结束复习
          </button>
        </>
      ) : null}
      {session && !current && summary?.groupCount === 0 && (
        <section className="space-y-3">
          <p role="status">本次复习已完成</p>
          {!session.closedAt && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const response = await reviewClient.close(
                    session.id,
                    requestId(),
                  );
                  setSession(null);
                  setResults(response.results ?? []);
                })
              }
            >
              结束复习
            </button>
          )}
        </section>
      )}
      {session?.closedAt && !isOffline && (
        <button
          disabled={busy || !summary?.groupCount}
          onClick={() => void run(start)}
        >
          继续复习
        </button>
      )}
      <TermHint term="retrieval-probability" />
      {session && current && draft && (
        <ReviewSessionFlow
          session={session}
          current={current}
          draft={draft}
          busy={busy}
          allowPaste={allowPaste}
          ratings={ratings}
          onSaveText={(stage, patch) => void saveText(stage, patch)}
          onRecall={() =>
            run(() =>
              reviewClient.grade(
                session.id,
                requestId(),
                current.leaseToken,
                draft.answerText,
              ),
            )
          }
          onKeywords={() =>
            run(() =>
              reviewClient.keywords(
                session.id,
                requestId(),
                current.leaseToken,
                draft.keywordAnswerText,
              ),
            )
          }
          onEvidence={() =>
            void run(() =>
              reviewClient.evidence(
                session.id,
                requestId(),
                current.leaseToken,
              ),
            )
          }
          onVariant={() =>
            run(() =>
              reviewClient.variant(
                session.id,
                requestId(),
                current.leaseToken,
                draft.variantAnswerText,
              ),
            )
          }
          onChooseRating={chooseRating}
          onShowResults={() => void showReviewResults()}
          onUpdateRatings={() => void updateReviewRatings()}
          onFinish={() => void finishAndSaveReview()}
          onNext={() => void finishAndSaveReview(true)}
          onDefer={() => void deferAndContinue()}
          onExit={() => void exitReview()}
          onJumpToAnchor={jump}
        />
      )}
      {!current && results.length > 0 && (
        <section
          aria-label="复习结果"
          className="space-y-3 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6"
        >
          <h2>本次结果</h2>
          {results.map((result) => (
            <article key={result.objectId} className="space-y-1">
              <p className="font-medium">
                {reviewResultStatement(result, session?.draft?.judgments)}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  {reviewRatingLabels[result.finalRating]} · 下次复习{' '}
                  {result.dueAt.slice(0, 10)}
                </span>
              </div>
              {result.isStabilized && <p role="status">已稳固</p>}
            </article>
          ))}
        </section>
      )}
    </main>
  );
}
