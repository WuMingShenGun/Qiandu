import { describe, expect, it } from 'vitest';
import {
  reviewRatingLabels,
  reviewResultStatement,
} from './review-ui-state.ts';

describe('review settlement display state', () => {
  it('uses the statement returned by the server first', () => {
    expect(
      reviewResultStatement({ objectId: 'object-1', statement: '服务端陈述' }, [
        { objectId: 'object-1', statement: '会话陈述' },
      ]),
    ).toBe('服务端陈述');
  });

  it('falls back to the saved session judgment and then to a generic label', () => {
    expect(
      reviewResultStatement({ objectId: 'object-1' }, [
        { objectId: 'other', statement: '其他陈述' },
        { objectId: 'object-1', statement: '会话陈述' },
      ]),
    ).toBe('会话陈述');
    expect(
      reviewResultStatement({ objectId: 'object-1', statement: '   ' }, []),
    ).toBe('知识点');
    expect(reviewResultStatement({ objectId: 'object-1' })).toBe('知识点');
    expect(reviewRatingLabels).toEqual({
      again: '重来',
      hard: '吃力',
      good: '良好',
      easy: '轻松',
    });
  });
});
