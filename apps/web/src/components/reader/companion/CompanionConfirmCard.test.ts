import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  CompanionConfirmCardPayload,
  CompanionPendingConfirmDraft,
  CheckpointPointResult,
  PointAdjustmentAction,
} from '@qiandu/shared';
import { CompanionConfirmCard } from './CompanionConfirmCard.tsx';

function preview(
  overrides: Partial<CheckpointPointResult> = {},
): CheckpointPointResult {
  return {
    objectId: 'o1',
    finalStatus: 'judged',
    finalRating: 'good',
    ratingSource: 'user_confirmed',
    dueAt: '2027-01-01T00:00:00.000Z',
    masteryScore: 80,
    masteryColor: 'green',
    stateWrite: true,
    ...overrides,
  };
}

function draftWith(
  updateBlockedReason: string | null,
): CompanionPendingConfirmDraft {
  const previews: Record<PointAdjustmentAction, CheckpointPointResult> = {
    accept: preview(),
    downgrade_one: preview({ finalRating: 'hard' }),
    disable: preview({
      finalStatus: 'candidate',
      finalRating: null,
      ratingSource: null,
      dueAt: null,
      masteryScore: null,
      masteryColor: 'gray',
      stateWrite: false,
    }),
  };
  return {
    eventId: 'event-1',
    challenge: {
      kind: 'cluster',
      clusterId: 'c1',
      objectId: null,
      label: '论点',
    },
    overallFeedback: '反馈',
    hintLevel: 'none',
    answerMode: 'free_text',
    wholeSuggestedRating: 'good',
    points: [
      {
        objectId: 'o1',
        statement: '要点一',
        verdict: 'hit',
        feedback: '答得不错',
        suggestedRating: 'good',
        evidenceAnchors: [],
        verbatimCopyDetected: false,
        previews,
      },
    ],
    createdAt: '2026-12-29T00:00:00.000Z',
    hasPriorConfirmed: true,
    updateBlockedReason,
  };
}

const payload: CompanionConfirmCardPayload = {
  eventId: 'event-1',
  challenge: {
    kind: 'cluster',
    clusterId: 'c1',
    objectId: null,
    label: '论点',
  },
  points: [
    {
      objectId: 'o1',
      statement: '要点一',
      verdict: 'hit',
      suggestedRating: 'good',
    },
  ],
  confirmed: null,
};

function render(draft: CompanionPendingConfirmDraft): string {
  return renderToStaticMarkup(
    createElement(CompanionConfirmCard, {
      payload,
      draft,
      busy: false,
      onConfirm: () => undefined,
      onJump: () => undefined,
    }),
  );
}

describe('CompanionConfirmCard blocked state', () => {
  it('disables the primary confirm button while keeping the reason visible', () => {
    const reason = '确认后已有新的复习记录，无法用本次判定覆盖当前复习进度。';
    const html = render(draftWith(reason));
    expect(html).toContain('data-companion-confirm-blocked="true"');
    expect(html).toContain(reason);
    expect(html).toMatch(
      /data-companion-confirm-primary="true"[^>]*disabled=""/,
    );
  });

  it('keeps the primary confirm button enabled when not blocked', () => {
    const html = render(draftWith(null));
    expect(html).not.toContain('data-companion-confirm-blocked');
    expect(html).not.toMatch(
      /data-companion-confirm-primary="true"[^>]*disabled=""/,
    );
  });
});
