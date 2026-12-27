import { API_ERROR_CODES, CAPABILITY_REASON_CODES } from '@qiandu/shared';
import { describe, expect, it } from 'vitest';
import { formatApiErrorMessage } from './error-messages.ts';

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
});
