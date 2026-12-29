import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../../lib/auth-client.ts';
import { describeError, describeStreamError } from './useCompanionThread.ts';

describe('companion error copy', () => {
  it('shows natural Chinese reason copy without raw codes or English server messages', () => {
    const aiOff = new ApiClientError({
      status: 503,
      code: 'MODEL_UNAVAILABLE',
      reason: 'ai_off',
      message: 'Global AI switch is disabled (ai_off).',
    });
    expect(describeError(aiOff)).toBe('全局 AI 已关闭');
    expect(describeError(aiOff)).not.toMatch(
      /ai_off|Global AI|MODEL_UNAVAILABLE/,
    );

    const unauthorized = new ApiClientError({
      status: 403,
      code: 'FORBIDDEN',
      reason: 'book_not_authorized',
      message: 'Book content is local only (book_not_authorized).',
    });
    expect(describeError(unauthorized)).toBe('本书未授权原文外发');
    expect(describeError(unauthorized)).not.toMatch(
      /book_not_authorized|Book content|FORBIDDEN/,
    );

    const noProvider = new ApiClientError({
      status: 503,
      message: 'Provider not configured.',
      reason: 'provider_not_configured',
    });
    expect(describeError(noProvider)).toBe('尚未配置模型接入点');
    expect(describeError(noProvider)).not.toMatch(/provider_not_configured/);

    expect(describeError(new TypeError('Failed to fetch'))).toBe(
      '网络连接中断，请重试。',
    );
    const unknown = describeError(new Error('Internal English detail'));
    expect(unknown).toMatch(/[一-鿿]/);
    expect(unknown).not.toMatch(/Internal|English/);
  });

  it('surfaces Chinese conflict explanations without leaking English server messages', () => {
    const newerReview = new ApiClientError({
      status: 409,
      code: 'SUBMISSION_CONFLICT',
      message: '确认后已有新的复习记录，无法用本次判定覆盖当前复习进度。',
    });
    expect(describeError(newerReview)).toBe(
      '确认后已有新的复习记录，无法用本次判定覆盖当前复习进度。',
    );
    const englishConflict = new ApiClientError({
      status: 409,
      code: 'SUBMISSION_CONFLICT',
      message:
        'Checkpoint already has a confirmed judgment; resubmit with updateConfirmed: true to update.',
    });
    const localized = describeError(englishConflict);
    expect(localized).toMatch(/[一-鿿]/);
    expect(localized).not.toMatch(
      /Checkpoint|updateConfirmed|confirmed judgment/,
    );
  });

  it('localizes stream errors without appending raw message or enum names', () => {
    const aiOff = describeStreamError({
      code: 'MODEL_UNAVAILABLE',
      reason: 'ai_off',
      message: 'Global AI switch is disabled (ai_off).',
    });
    expect(aiOff).toBe('全局 AI 已关闭');
    expect(aiOff).not.toMatch(/ai_off|Global AI|MODEL_UNAVAILABLE/);

    const unauthorized = describeStreamError({
      code: 'FORBIDDEN',
      reason: 'book_not_authorized',
      message: 'Book content is local only (book_not_authorized).',
    });
    expect(unauthorized).toBe('本书未授权原文外发');
    expect(unauthorized).not.toMatch(/book_not_authorized|Book content/);

    const unknown = describeStreamError({
      code: 'UNKNOWN_SERVER_CODE',
      message: 'Internal stack trace',
    });
    expect(unknown).toBe('伴读回合未能完成，请重试。');
    expect(unknown).not.toMatch(/UNKNOWN_SERVER_CODE|Internal/);
  });
});
