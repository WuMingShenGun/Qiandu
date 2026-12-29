import { randomUUID } from 'node:crypto';
import {
  assertAnswerMode,
  type ConfirmFreeRecallRequest,
  type PendingRecallVerdict,
  type PostReadingModeRequest,
  type PostReadingStateResponse,
  type PostReadingStep,
  type PostReadingStepRequest,
  type PreviewFreeRecallAdjustRequest,
  type SubmitFreeRecallRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { serializeTakeawayJson } from './book-takeaways-service.ts';
import {
  createJudgmentService,
  decisions,
  finalizeJudgmentInTx,
  fingerprint,
} from './fsrs-judgment-kernel.ts';
import { confirmedEventSummary } from './checkpoint-store.ts';
import { createLearningSessionService } from './learning-session-service.ts';
import { postReadingModel } from './post-reading-model.ts';
import { readPost } from './post-reading-store.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import {
  createReadingProgressService,
  sessionError,
} from './reading-progress-service.ts';

type Loaded = ReturnType<typeof readPost>;
function coverage(state: PostReadingStateResponse) {
  return state.consolidation.objects.filter(
    (object) => !object.isOrphaned && object.status !== 'disabled',
  );
}

export function createPostReadingService(
  runtime: PrepRuntime,
  bookId: string,
  chapterId: string,
) {
  const { db } = runtime;
  const { timing, scheduler } = createJudgmentService(runtime);
  const sessions = createLearningSessionService(runtime);
  const progress = createReadingProgressService(runtime);
  const load = () => readPost(runtime, bookId, chapterId);
  const get = () => load().state;

  function session(sessionId?: string) {
    const location = { chapterId, stage: 'post_reading' };
    return sessionId
      ? sessions.writeSessionInTx(sessionId, location, bookId).id
      : sessions.startOrResumeSessionInTx({ bookId, ...location }).id;
  }
  function advance() {
    const state = get();
    progress.writeProgressInTx(bookId, {
      chapterId,
      currentChapterId: chapterId,
      lastStage: 'post_reading',
      chapterState: {
        postReadingMode: state.mode!,
        postReadingStep: state.currentStep,
      },
    });
    return state;
  }
  function open(step: PostReadingStep) {
    const loaded = load();
    if (
      loaded.state.currentStep !== step ||
      loaded.state.statuses[step] === 'pending_confirm'
    )
      sessionError(409, 'Post-reading step closed or pending confirmation.');
    return loaded;
  }
  function persist(
    loaded: Loaded,
    step: PostReadingStep,
    input: { sessionId?: string; tzOffset?: number; localDay?: string },
    kind: 'draft' | 'skipped' | 'completed' | 'pending',
    pending?: PendingRecallVerdict,
  ) {
    const { state, events } = loaded;
    const { mode, freeRecall, apply, explain, reclaim } = state;
    const event = events.get(step);
    const { nowIso, localDay, tzOffset } = timing(input);
    const start = event?.started_at ?? nowIso;
    const done = kind === 'completed' || kind === 'skipped';
    const active = coverage(state);
    const plan = freeRecall.plan;
    const ids =
      step === 'explain'
        ? explain.targets.map((target) => target.objectId)
        : step === 'free_recall' && plan.mode === 'skeleton'
          ? plan.remediationTargets.map((target) => target.objectId)
          : active.map((object) => object.objectId);
    const evidenceAnchors =
      step === 'reclaim'
        ? reclaim.guesses.flatMap((guess) => guess.evidenceAnchors)
        : active
            .filter((object) => ids.includes(object.objectId))
            .flatMap((object) => object.anchors);
    const snapshot = {
      mode,
      questionType: step,
      coverageObjectIds: ids,
      evidenceAnchors,
      ...(step === 'explain' && { explain, stem: explain.prompt }),
      ...(step === 'apply' && { apply, stem: apply.scenario }),
      ...(step === 'reclaim' && {
        guesses: reclaim.guesses,
        stance: reclaim.stance,
      }),
    };
    const answer = {
      free_recall: freeRecall.draftAnswerText,
      explain: JSON.stringify({
        turns: explain.turns,
        summary: explain.summary,
      }),
      apply: JSON.stringify({
        answerText: apply.draftAnswerText,
        intentionText:
          kind === 'completed' ? apply.implementationIntention : null,
      }),
      reclaim: reclaim.draftAnswerText,
    }[step];
    const trimmedIntention =
      step === 'apply' && kind === 'completed'
        ? (apply.implementationIntention?.trim() ?? '')
        : '';
    const trimmedReclaim =
      step === 'reclaim' && kind === 'completed'
        ? reclaim.draftAnswerText.trim()
        : '';
    const takeawayJson = trimmedIntention
      ? serializeTakeawayJson({
          schemaVer: 1,
          kind: 'if_then',
          title: '行动意图',
          body: trimmedIntention,
          source: {
            chapterId,
            objectIds: ids,
            noteId: null,
            anchorPage: null,
          },
        })
      : trimmedReclaim
        ? serializeTakeawayJson({
            schemaVer: 1,
            kind: 'belief_reversal',
            title: '读前直觉 → 读后结论',
            body: trimmedReclaim,
            source: {
              chapterId,
              objectIds: [],
              noteId: null,
              anchorPage: null,
            },
          })
        : null;
    db.prepare(
      `INSERT INTO learning_events (id,book_id,chapter_id,session_id,event_type,trigger_reason,object_ids_json,question_snapshot_json,answer_text,answer_mode,pending_draft_json,model_suggested_rating,confirmed_at,started_at,submitted_at,elapsed_ms,created_at,local_day,tz_offset,takeaway_json)
      VALUES (?,?,?,?,?,'manual',?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      session_id=excluded.session_id,object_ids_json=excluded.object_ids_json,question_snapshot_json=excluded.question_snapshot_json,answer_text=excluded.answer_text,answer_mode=excluded.answer_mode,
      pending_draft_json=excluded.pending_draft_json,model_suggested_rating=excluded.model_suggested_rating,confirmed_at=excluded.confirmed_at,submitted_at=excluded.submitted_at,elapsed_ms=excluded.elapsed_ms,local_day=excluded.local_day,tz_offset=excluded.tz_offset,takeaway_json=excluded.takeaway_json WHERE learning_events.confirmed_at IS NULL`,
    ).run(
      event?.id ?? randomUUID(),
      bookId,
      chapterId,
      session(input.sessionId),
      `post_${step}`,
      JSON.stringify(ids),
      JSON.stringify(snapshot),
      kind === 'skipped' ? '' : answer,
      assertAnswerMode(
        kind === 'draft' || kind === 'skipped' ? kind : 'free_text',
      ),
      pending ? JSON.stringify(pending) : null,
      pending?.wholeSuggestedRating ?? null,
      done ? nowIso : null,
      start,
      kind === 'draft' ? null : nowIso,
      Math.max(0, Date.parse(nowIso) - Date.parse(start)),
      start,
      localDay,
      tzOffset,
      takeawayJson,
    );
    return advance();
  }
  function mode(input: PostReadingModeRequest) {
    return withImmediateTransaction(db, () => {
      const loaded = load();
      const { state } = loaded;
      if (
        state.mode &&
        (state.currentStep !== 'free_recall' || state.freeRecall.pendingVerdict)
      )
        sessionError(409, 'Recall already submitted.');
      state.mode = input.mode;
      if (input.reset) state.freeRecall.draftAnswerText = '';
      return persist(loaded, 'free_recall', input, 'draft');
    });
  }
  async function submit(input: SubmitFreeRecallRequest) {
    const loaded = open('free_recall');
    if (!coverage(loaded.state).length)
      sessionError(409, 'No eligible objects.');
    const plan = loaded.state.freeRecall.plan;
    const exemptObjectIds =
      plan.mode === 'skeleton' ? loaded.readCoverage.hitObjectIds : [];
    const graded = await postReadingModel(runtime, loaded.state, input, {
      skeletonClaims: loaded.skeletonClaims,
      exemptObjectIds,
    }).grade(input.answerText);
    return withImmediateTransaction(db, () => {
      if (load().revision !== loaded.revision)
        sessionError(409, 'Chapter changed during grading.');
      const { results, previewDueByObjectId } = scheduler.previewAdjustments({
        bookId,
        ...timing(input),
        points: graded.pointJudgments.map((point) => ({
          ...point,
          adjustmentAction: 'accept',
        })),
      });
      const verdict: PendingRecallVerdict = {
        ...graded,
        recallMode: plan.mode,
        exemptObjectIds,
        eventId: loaded.events.get('free_recall')!.id,
        previewDueByObjectId,
        previewResults: results,
      };
      loaded.state.freeRecall.draftAnswerText = input.answerText;
      persist(loaded, 'free_recall', input, 'pending', verdict);
      return verdict;
    });
  }
  function pending(loaded: Loaded, input: PreviewFreeRecallAdjustRequest) {
    const event = loaded.events.get('free_recall');
    const verdict = loaded.state.freeRecall.pendingVerdict;
    const activeObjectIds = coverage(loaded.state).map(
      (object) => object.objectId,
    );
    const activeIdSet = new Set(activeObjectIds);
    const verdictIdsJson = verdict
      ? JSON.stringify(verdict.pointJudgments.map((point) => point.objectId))
      : '';
    const matchesObjects =
      !!verdict &&
      event?.object_ids_json === verdictIdsJson &&
      (verdict.recallMode === 'skeleton'
        ? verdict.pointJudgments.every((point) =>
            activeIdSet.has(point.objectId),
          )
        : event?.object_ids_json === JSON.stringify(activeObjectIds));
    if (
      !event ||
      event.id !== input.eventId ||
      event.confirmed_at ||
      !matchesObjects
    )
      sessionError(409, 'No matching pending recall.');
    return {
      verdict,
      schedule: {
        bookId,
        eventId: event.id,
        ...timing(input),
        points: decisions(verdict, input),
      },
    };
  }
  function preview(input: PreviewFreeRecallAdjustRequest) {
    const { results, previewDueByObjectId } = scheduler.previewAdjustments(
      pending(load(), input).schedule,
    );
    return { results, previewDueByObjectId };
  }
  function confirm(input: ConfirmFreeRecallRequest) {
    return withImmediateTransaction(db, () => {
      const loaded = load();
      const hash = fingerprint(bookId, chapterId, input);
      const replay = db
        .prepare(
          'SELECT id,payload_hash,confirmed_at,state_write,point_judgments_json,scheduler_after_json,final_rating,thought FROM learning_events WHERE request_id=?',
        )
        .get(input.requestId);
      if (replay) {
        if (
          replay.id !== loaded.events.get('free_recall')?.id ||
          replay.payload_hash !== hash
        )
          sessionError(409, 'Request ID already used.');
        const summary = confirmedEventSummary(
          replay as Parameters<typeof confirmedEventSummary>[0],
        )!;
        return {
          eventId: summary.eventId,
          confirmedAt: summary.confirmedAt,
          results: summary.results,
          idempotentReplay: true,
        };
      }
      const { verdict, schedule } = pending(loaded, input);
      const extraExclusions =
        verdict.recallMode === 'skeleton'
          ? verdict.exemptObjectIds.map((objectId) => ({
              objectId,
              reason: 'covered_in_reading',
            }))
          : undefined;
      const result = finalizeJudgmentInTx(
        runtime,
        verdict,
        schedule,
        { ...input, sessionId: session(input.sessionId) },
        hash,
        extraExclusions,
      );
      advance();
      return result;
    });
  }
  async function step(input: PostReadingStepRequest) {
    const { step, action } = input;
    const loaded = open(step);
    const { state } = loaded;
    const { explain, apply, reclaim } = state;
    function model() {
      if (!input.requestId) sessionError(400, 'Model request ID required.');
      return postReadingModel(runtime, state, {
        ...input,
        requestId: input.requestId,
      });
    }
    let kind: 'draft' | 'completed' | 'skipped' = 'draft';
    if (action === 'skip') kind = 'skipped';
    else if (action === 'save_draft') {
      const target = step === 'free_recall' ? state.freeRecall : state[step];
      target.draftAnswerText = input.answerText;
      if (step === 'apply')
        apply.implementationIntention = input.implementationIntention ?? null;
    } else if (step === 'explain') {
      if (action === 'start') {
        if (explain.prompt) sessionError(409, 'Dialogue already started.');
        explain.prompt = (await model().dialogue(0)).followUpQuestion;
      } else if (action === 'finish') {
        const last = explain.turns.at(-1);
        if (!last) sessionError(409, 'No explanation yet.');
        explain.summary = last.feedback;
        kind = 'completed';
      } else {
        if (input.round < 1 || input.round > 2)
          sessionError(400, 'Dialogue round must be 1 or 2.');
        if (!explain.prompt || input.round !== explain.turns.length + 1)
          sessionError(409, 'Unexpected dialogue turn.');
        const answer = await model().dialogue(input.round, input.answerText);
        const shouldClose = input.round >= 2 || answer.shouldClose;
        explain.turns = [
          ...explain.turns,
          {
            ...answer,
            shouldClose,
            round: input.round,
            answerText: input.answerText,
          },
        ];
        explain.draftAnswerText = '';
        if (shouldClose) {
          explain.summary = answer.feedback;
          kind = 'completed';
        }
      }
    } else if (step === 'apply') {
      if (action === 'start') {
        if (apply.scenario) sessionError(409, 'Scenario already generated.');
        apply.scenario = await model().scenario();
      } else {
        if (!apply.scenario) sessionError(409, 'Generate the scenario first.');
        apply.feedback = await model().scenario(
          input.answerText,
          input.implementationIntention ?? undefined,
        );
        apply.draftAnswerText = input.answerText;
        apply.implementationIntention =
          input.implementationIntention?.trim() || null;
        kind = 'completed';
      }
    } else if (input.action === 'submit') {
      if (reclaim.autoSkipped) sessionError(409, '本章读前未作答，无需回收。');
      reclaim.draftAnswerText = input.answerText;
      kind = 'completed';
    }
    return withImmediateTransaction(db, () => {
      if (load().revision !== loaded.revision)
        sessionError(409, 'Post-reading state changed.');
      return persist(loaded, step, input, kind);
    });
  }
  return { get, mode, submit, preview, confirm, step };
}
