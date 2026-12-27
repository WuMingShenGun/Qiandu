import { useEffect, useState } from 'react';
import type { TtsReaderController } from './TtsReaderController.ts';
export function TtsControlPill({
  controller,
}: {
  controller: TtsReaderController;
}) {
  const [state, setState] = useState(controller.state);
  useEffect(() => {
    const unsubscribe = controller.subscribe(setState);
    return () => unsubscribe();
  }, [controller]);
  if (!state.supported) return null;
  return (
    <div
      role="group"
      aria-label="朗读控制"
      className="inline-flex items-center gap-1 rounded-full border border-[var(--qiandu-border)] px-2 py-1 text-xs"
    >
      <button aria-label="上一句" onClick={() => controller.move(-1)}>
        上一句
      </button>
      <button
        aria-label={state.playing && !state.paused ? '暂停' : '播放'}
        onClick={() =>
          state.playing && !state.paused
            ? controller.pause()
            : controller.play()
        }
      >
        {state.playing && !state.paused ? '暂停' : '播放'}
      </button>
      <button aria-label="下一句" onClick={() => controller.move(1)}>
        下一句
      </button>
      <label>
        {state.rate.toFixed(1)}x
        <input
          aria-label="朗读速度"
          type="range"
          min="0.8"
          max="2"
          step="0.1"
          value={state.rate}
          onChange={(e) => controller.setRate(Number(e.currentTarget.value))}
        />
      </label>
    </div>
  );
}
