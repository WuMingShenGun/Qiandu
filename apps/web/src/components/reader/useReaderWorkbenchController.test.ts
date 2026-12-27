import { describe, expect, it } from 'vitest';
import { shouldUseReflowMode } from './useReaderWorkbenchController.ts';

describe('shouldUseReflowMode', () => {
  it('enables offline reflow whenever a cached portable pack exists and falls back otherwise', () => {
    expect(
      shouldUseReflowMode({
        offlineMode: true,
        hasOfflinePack: true,
        preferredRenderMode: 'canvas',
        fileFormat: 'pdf',
      }),
    ).toBe(true);

    expect(
      shouldUseReflowMode({
        offlineMode: true,
        hasOfflinePack: false,
        preferredRenderMode: 'reflow',
        fileFormat: 'epub',
      }),
    ).toBe(false);
  });

  it('follows preferredRenderMode and EPUB format while online', () => {
    expect(
      shouldUseReflowMode({
        offlineMode: false,
        hasOfflinePack: false,
        preferredRenderMode: 'reflow',
        fileFormat: 'pdf',
      }),
    ).toBe(true);

    expect(
      shouldUseReflowMode({
        offlineMode: false,
        hasOfflinePack: false,
        preferredRenderMode: 'canvas',
        fileFormat: 'epub',
      }),
    ).toBe(true);

    expect(
      shouldUseReflowMode({
        offlineMode: false,
        hasOfflinePack: false,
        preferredRenderMode: 'canvas',
        fileFormat: 'pdf',
      }),
    ).toBe(false);
  });
});
