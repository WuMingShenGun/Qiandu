import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { EmbeddingSettingsPanel } from '../EmbeddingSettingsPanel.tsx';
import { WebSearchSettingsPanel } from '../WebSearchSettingsPanel.tsx';

it('renders Chinese model-service controls with masked password inputs and no premature features', () => {
  const embedding = renderToStaticMarkup(createElement(EmbeddingSettingsPanel));
  const web = renderToStaticMarkup(createElement(WebSearchSettingsPanel));
  expect(embedding).toContain('智谱 embedding-3');
  expect(embedding).toContain('重建索引');
  expect(embedding).toContain('本地或私有服务');
  expect(web).toContain('DeepSeek Search');
  expect(web).toContain('默认搜索源');
  expect(web).toContain('测试已存配置');
  for (const html of [embedding, web]) {
    expect(html).toContain('type="password"');
    expect(html).not.toMatch(/抽屉|体悟卡|静默分类/);
  }
});
