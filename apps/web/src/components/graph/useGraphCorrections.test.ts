import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../lib/auth-client.ts';
import { resolveGraphCorrectionErrorMessage } from './useGraphCorrections.ts';

describe('resolveGraphCorrectionErrorMessage', () => {
  it('surfaces ApiClientError userMessage instead of swallowing server rejections', () => {
    const error = new ApiClientError({
      status: 409,
      code: 'SUBMISSION_CONFLICT',
      message: 'Cannot merge a hidden or already merged node.',
    });
    expect(resolveGraphCorrectionErrorMessage(error, false, false)).toBe(
      error.userMessage,
    );
    expect(resolveGraphCorrectionErrorMessage(error, false, true)).toContain(
      error.userMessage,
    );
  });

  it('asks the reader to verify the refreshed graph on genuine network errors', () => {
    expect(
      resolveGraphCorrectionErrorMessage(
        new TypeError('Failed to fetch'),
        false,
        false,
      ),
    ).toBe('未能确认操作结果，请核对已刷新的图谱。');
    expect(
      resolveGraphCorrectionErrorMessage(new Error('boom'), true, true),
    ).toBe('修改已保存，图谱刷新失败。');
  });
});
