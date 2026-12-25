import { createRoot } from 'react-dom/client';
import type { WebSearchProviderRecord } from '@qiandu/shared';
import { EmbeddingSettingsPanel } from '../src/components/EmbeddingSettingsPanel.tsx';
import { WebSearchSettingsPanel } from '../src/components/WebSearchSettingsPanel.tsx';
import { retrievalClient } from '../src/lib/retrieval-client.ts';
import '../src/styles/index.css';

const base: Omit<
  WebSearchProviderRecord,
  'id' | 'displayName' | 'preset' | 'enabled' | 'isDefault' | 'enableFetch'
> = {
  baseUrl: 'https://example.org',
  hasApiKey: true,
  apiKeyMasked: '****1234',
  authHeader: 'Authorization',
  authPrefix: 'Bearer',
  httpMethod: 'POST',
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const providers: WebSearchProviderRecord[] = [
  {
    ...base,
    id: 'enabled-exa',
    displayName: 'Exa Enabled',
    preset: 'exa',
    enabled: true,
    isDefault: true,
    enableFetch: false,
  },
  {
    ...base,
    id: 'disabled-deepseek',
    displayName: 'DeepSeek Disabled',
    preset: 'deepseek-search',
    enabled: false,
    isDefault: false,
    enableFetch: true,
  },
];

retrievalClient.searches = async () => ({ providers });
retrievalClient.embedding = async () => ({
  preset: 'custom',
  baseUrl: 'http://localhost',
  modelId: 'v1',
  dimensions: 64,
  hasApiKey: false,
  apiKeyMasked: null,
  isLocal: true,
  enabled: true,
  updatedAt: '2026-01-01T00:00:00.000Z',
});
retrievalClient.status = async () => ({
  status: 'idle',
  canReindex: false,
  configFingerprint: 'test',
  indexedChunks: 0,
  totalChunks: 0,
  indexedNotes: 0,
  totalNotes: 0,
  lastError: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
});

createRoot(document.querySelector('main')!).render(
  <div>
    <WebSearchSettingsPanel />
    <EmbeddingSettingsPanel />
  </div>,
);
