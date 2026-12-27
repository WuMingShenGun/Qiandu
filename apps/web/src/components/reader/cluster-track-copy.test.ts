import { describe, expect, it } from 'vitest';
import {
  clusterTrackAriaLabel,
  clusterTrackTitle,
} from './cluster-track-copy.ts';

describe('cluster track copy', () => {
  it('uses 论点 instead of the avoided single-character 论点', () => {
    const title = clusterTrackTitle(2);
    const ariaLabel = clusterTrackAriaLabel(2);
    expect(title).toBe('论点 2 范围 · 点击查看本部分伴读');
    expect(ariaLabel).toBe('查看论点 2 对应部分伴读');
    expect(title).not.toContain('簇');
    expect(ariaLabel).not.toContain('簇');
  });
});
