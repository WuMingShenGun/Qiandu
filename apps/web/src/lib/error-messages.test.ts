import { API_ERROR_CODES, CAPABILITY_REASON_CODES } from '@qiandu/shared';
import { describe, expect, it } from 'vitest';
import {
  errorReasonMessage,
  formatApiErrorMessage,
  localizedErrorText,
} from './error-messages.ts';

describe('formatApiErrorMessage', () => {
  it('provides Chinese copy for every shared API and capability code', () => {
    for (const code of [...API_ERROR_CODES, ...CAPABILITY_REASON_CODES]) {
      const result = formatApiErrorMessage({ code });
      expect(result.userMessage, code).not.toBe('请求失败，请稍后重试');
      expect(result.userMessage).toMatch(/[一-鿿]/);
    }
  });

  it('formats rate limits and keeps unknown upstream details separate', () => {
    expect(
      formatApiErrorMessage({ code: 'RATE_LIMITED', retryAfterSeconds: 12 })
        .userMessage,
    ).toContain('12 秒');
    expect(
      formatApiErrorMessage({ code: 'QC_REPAIR_FAILED' }).userMessage,
    ).toContain('修复');
    expect(
      formatApiErrorMessage({
        code: 'SOME_WEIRD_UPSTREAM_CODE',
        rawMessage: 'upstream failed',
      }),
    ).toEqual({
      userMessage: '请求失败，请稍后重试',
      rawDetail: 'SOME_WEIRD_UPSTREAM_CODE：upstream failed',
    });
  });

  it('falls back to HTTP status messages, formats lockedUntil, honors fallback, and clarifies undo expiry', () => {
    expect(formatApiErrorMessage({ status: 400 }).userMessage).toBe(
      '请求内容有误',
    );
    expect(formatApiErrorMessage({ status: 401 }).userMessage).toBe(
      '登录状态已失效，请重新登录',
    );
    expect(formatApiErrorMessage({ status: 403 }).userMessage).toBe(
      '当前账号没有权限执行此操作',
    );
    expect(formatApiErrorMessage({ status: 429 }).userMessage).toBe(
      '请求太频繁，请稍后再试',
    );
    expect(
      formatApiErrorMessage({ code: 'UNKNOWN_SERVER_CODE', status: 503 })
        .userMessage,
    ).toBe('服务暂时不可用，请稍后重试');
    expect(
      formatApiErrorMessage({
        code: 'ACCOUNT_LOCKED',
        lockedUntil: '2026-12-14T19:15:00.000Z',
      }).userMessage,
    ).toMatch(/账号暂时锁定.*2026/);
    expect(
      formatApiErrorMessage({
        code: 'UNKNOWN_PREP_CODE',
        fallback: '备课失败，可重试',
      }).userMessage,
    ).toBe('备课失败，可重试');
    expect(
      formatApiErrorMessage({
        code: 'SUBMISSION_CONFLICT',
        status: 409,
        rawMessage: 'The 5-second undo window has expired.',
      }).userMessage,
    ).toBe('5 秒撤销窗口已过期，无法撤销删除');
  });

  it('preserves structured chapter conflict messages and uses the busy fallback for generic conflicts', () => {
    expect(
      formatApiErrorMessage({
        code: 'SUBMISSION_CONFLICT',
        reason: 'needs_clear_prep',
        status: 409,
        rawMessage: '本书已有备课数据，请确认清理旧备课后再重新识别章节。',
      }).userMessage,
    ).toContain('清理旧备课');
    expect(
      formatApiErrorMessage({
        code: 'SUBMISSION_CONFLICT',
        reason: 'chapter_operation_in_progress',
        status: 409,
        rawMessage: '本书正在重新识别章节，请稍候。',
      }).userMessage,
    ).toBe('本书正在重新识别章节，请稍候。');
    expect(
      formatApiErrorMessage({ code: 'SUBMISSION_CONFLICT', status: 409 })
        .userMessage,
    ).toBe('这项操作正在处理中，请稍后再试');
  });

  it('prefers localized reason copy and never returns raw enum or English details', () => {
    expect(errorReasonMessage('ai_off')).toBe('全局 AI 已关闭');
    expect(errorReasonMessage('unknown_reason')).toBeNull();
    expect(
      localizedErrorText({
        reason: 'book_not_authorized',
        code: 'FORBIDDEN',
        fallback: '回退文案',
      }),
    ).toBe('本书未授权原文外发');
    expect(
      localizedErrorText({
        reason: 'provider_not_configured',
        code: 'MODEL_UNAVAILABLE',
      }),
    ).toBe('尚未配置模型接入点');
    expect(localizedErrorText({ code: 'NOT_FOUND' })).toBe(
      '没有找到请求的内容',
    );
    expect(localizedErrorText({ status: 503, fallback: '请稍后重试' })).toBe(
      '服务暂时不可用，请稍后重试',
    );
    expect(localizedErrorText({ fallback: '请稍后重试' })).toBe('请稍后重试');
    expect(localizedErrorText({})).toBe('请求失败，请稍后重试');
  });

  it('uses server-provided redetect and merge conflict messages', () => {
    expect(
      formatApiErrorMessage({
        code: 'SUBMISSION_CONFLICT',
        reason: 'needs_clear_prep',
        status: 409,
        rawMessage: '本书已有备课数据，请确认清理旧备课后再重新识别章节。',
      }).userMessage,
    ).toBe('本书已有备课数据，请确认清理旧备课后再重新识别章节。');
    expect(
      formatApiErrorMessage({
        code: 'SUBMISSION_CONFLICT',
        reason: 'needs_clear_prep',
        status: 409,
        rawMessage: '所选章节已有备课数据，请确认清理所选章节旧备课后再合并。',
      }).userMessage,
    ).toBe('所选章节已有备课数据，请确认清理所选章节旧备课后再合并。');
  });
});
