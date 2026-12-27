import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../lib/auth-client.ts';
import { describeDialogueError } from './useDialogue.ts';

describe('describeDialogueError', () => {
  it('matches Reasoning level against rawMessage rather than localized message', () => {
    const error = new ApiClientError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Reasoning level high is not supported by this model',
    });
    expect(error.message).not.toContain('Reasoning level');
    expect(describeDialogueError(error)).toBe(
      '所选模型不支持该思考档，请更换后重试。',
    );
  });

  it('preserves capability reason messages when present', () => {
    const error = new ApiClientError({
      status: 403,
      reason: 'book_not_authorized',
      message: 'Book is not authorized',
    });
    expect(describeDialogueError(error)).toBe('本书未授权原文外发');
  });
});
