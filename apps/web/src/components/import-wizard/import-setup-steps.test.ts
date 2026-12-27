import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ImportSetupSteps } from './ImportSetupSteps.tsx';

function renderModeStep(readingMode: 'cognitive' | 'reflective') {
  return renderToStaticMarkup(
    createElement(ImportSetupSteps, {
      step: 'select_mode',
      selectedFile: null,
      title: '测试书',
      readingMode,
      prepStrategy: 'progressive',
      allowOutboundContent: true,
      busy: false,
      dedupNotice: null,
      book: null,
      onFileChange: () => undefined,
      onTitleChange: () => undefined,
      onReadingModeChange: () => undefined,
      onPrepStrategyChange: () => undefined,
      onAllowOutboundChange: () => undefined,
      onStepChange: () => undefined,
      onConfirmUpload: () => undefined,
      onReset: () => undefined,
    }),
  );
}

describe('ImportSetupSteps prep strategy visibility (Q16A)', () => {
  it('renders prep strategy radios only in cognitive mode', () => {
    const cognitiveHtml = renderModeStep('cognitive');
    expect(cognitiveHtml).toContain('认知备课策略');
    expect(cognitiveHtml).toContain('渐进备课');
    expect(cognitiveHtml).toContain('全书一次性备课');

    const reflectiveHtml = renderModeStep('reflective');
    expect(reflectiveHtml).not.toContain('认知备课策略');
    expect(reflectiveHtml).not.toContain('name="prepStrategy"');
  });
});
