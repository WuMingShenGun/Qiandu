import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { PreSplitSentence } from '@qiandu/shared';
import { TtsControlPill } from './TtsControlPill.tsx';
import { TtsReaderController } from './TtsReaderController.ts';

interface FakeUtterance {
  text: string;
  rate: number;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

function installFakeSpeechSynthesis() {
  const spoken: FakeUtterance[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;

  class FakeSpeechSynthesisUtterance implements FakeUtterance {
    text: string;
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const fakeWindow = {
    speechSynthesis: {
      cancel: () => {
        cancelCount += 1;
      },
      pause: () => {
        pauseCount += 1;
      },
      resume: () => {
        resumeCount += 1;
      },
      speak: (utterance: FakeUtterance) => {
        spoken.push(utterance);
      },
    },
    SpeechSynthesisUtterance: FakeSpeechSynthesisUtterance,
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevUtterance = (globalThis as { SpeechSynthesisUtterance?: unknown })
    .SpeechSynthesisUtterance;
  (globalThis as { window: unknown }).window = fakeWindow;
  (
    globalThis as { SpeechSynthesisUtterance: unknown }
  ).SpeechSynthesisUtterance = FakeSpeechSynthesisUtterance;

  return {
    spoken,
    getCounts: () => ({ cancelCount, pauseCount, resumeCount }),
    restore: () => {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = prevWindow;
      }
      if (prevUtterance === undefined) {
        delete (globalThis as { SpeechSynthesisUtterance?: unknown })
          .SpeechSynthesisUtterance;
      } else {
        (
          globalThis as { SpeechSynthesisUtterance: unknown }
        ).SpeechSynthesisUtterance = prevUtterance;
      }
    },
  };
}

const sentences: PreSplitSentence[] = [
  { sentenceId: 's1', physicalPage: 1, renderedStart: 0, renderedEnd: 4 },
  { sentenceId: 's2', physicalPage: 1, renderedStart: 4, renderedEnd: 8 },
  { sentenceId: 's3', physicalPage: 2, renderedStart: 0, renderedEnd: 4 },
];
const texts = new Map([
  ['s1', '第一句话'],
  ['s2', '第二句话'],
  ['s3', '第三句话'],
]);

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('TtsReaderController and TtsControlPill', () => {
  it('populates sentences on same chapter key when initially empty and ignores stale cancelled onend events', () => {
    const synth = installFakeSpeechSynthesis();
    cleanup = synth.restore;
    const controller = new TtsReaderController();
    const states: Array<{
      playing: boolean;
      paused: boolean;
      activeId: string | null;
    }> = [];
    controller.subscribe((s) =>
      states.push({
        playing: s.playing,
        paused: s.paused,
        activeId: s.activeId,
      }),
    );

    // Initially empty chapter key, then hydrated with sentences for the same key.
    controller.setChapter('book-1:ch-1', [], new Map());
    expect(controller.state.activeId).toBeNull();
    controller.setChapter('book-1:ch-1', sentences, texts);
    expect(controller.state.activeId).toBe('s1');

    controller.play();
    expect(synth.spoken).toHaveLength(1);
    const staleFirst = synth.spoken[0]!;
    expect(staleFirst.text).toBe('第一句话');

    // User skips to next sentence; stale onend from cancelled utterance MUST NOT advance index!
    controller.move(1);
    expect(controller.state.activeId).toBe('s2');
    expect(synth.spoken).toHaveLength(2);
    staleFirst.onend?.();
    expect(controller.state.activeId).toBe('s2');
    expect(synth.spoken).toHaveLength(2);

    // Normal onend from the live utterance advances cleanly.
    synth.spoken[1]!.onend?.();
    expect(controller.state.activeId).toBe('s3');
    expect(synth.spoken).toHaveLength(3);

    // Pause, resume, rate change, stop emit accurately.
    controller.pause();
    expect(controller.state.paused).toBe(true);
    expect(synth.getCounts().pauseCount).toBe(1);

    controller.play();
    expect(controller.state.paused).toBe(false);
    expect(synth.getCounts().resumeCount).toBe(1);

    controller.setRate(1.5);
    expect(controller.state.rate).toBe(1.5);
    expect(synth.spoken.at(-1)?.rate).toBe(1.5);

    const emittedBeforeStop = states.length;
    controller.stop();
    expect(controller.state.playing).toBe(false);
    expect(controller.state.paused).toBe(false);
    expect(states.length).toBeGreaterThan(emittedBeforeStop);

    // Stale utterance error after stop is ignored; active error stops playback.
    synth.spoken.at(-1)?.onerror?.();
    expect(controller.state.playing).toBe(false);

    controller.play();
    const activeBeforeError = synth.spoken.at(-1)!;
    activeBeforeError.onerror?.();
    expect(controller.state.playing).toBe(false);

    // Chapter switch cancels previous synthesis and loads new sentences.
    controller.play();
    const cancelBeforeSwitch = synth.getCounts().cancelCount;
    controller.setChapter('book-1:ch-2', [sentences[2]!], texts);
    expect(synth.getCounts().cancelCount).toBeGreaterThan(cancelBeforeSwitch);
    expect(controller.state.activeId).toBe('s3');
    expect(controller.state.playing).toBe(false);
  });

  it('renders accessible playback controls in TtsControlPill when speechSynthesis is available', () => {
    const synth = installFakeSpeechSynthesis();
    cleanup = synth.restore;
    const controller = new TtsReaderController();
    controller.setChapter('book-1:ch-1', sentences, texts);

    const html = renderToStaticMarkup(
      createElement(TtsControlPill, { controller }),
    );
    expect(html).toContain('aria-label="朗读控制"');
    expect(html).toContain('aria-label="上一句"');
    expect(html).toContain('aria-label="播放"');
    expect(html).toContain('aria-label="下一句"');
    expect(html).toContain('aria-label="朗读速度"');
    expect(html).toContain('1.0x');
  });
});
