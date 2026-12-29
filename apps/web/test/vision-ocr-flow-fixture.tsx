import { createRoot } from 'react-dom/client';
import {
  DEFAULT_CAPABILITY_LIMITS,
  type BookPageLayer,
  type CapabilitiesResponse,
  type ModelCatalogEntry,
  type ModelProviderSummary,
  type OcrSettingsView,
  type PageBlocksEntry,
  type ParseJobSummary,
  type TestOcrConnectionResponse,
  type TierModelDefaultSlot,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import { OcrSettingsPanel } from '../src/components/OcrSettingsPanel.tsx';
import { ImportProgressStep } from '../src/components/import-wizard/ImportProgressStep.tsx';
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import { PdfPageCanvas } from '../src/components/reader/PdfPageCanvas.tsx';
import { ReflowReaderSurface } from '../src/components/reader/ReflowReaderSurface.tsx';
import { capabilitiesClient } from '../src/lib/capabilities-client.ts';
import { modelsClient } from '../src/lib/models-client.ts';
import { ocrClient } from '../src/lib/ocr-client.ts';

declare global {
  interface Window {
    mountVisionSettings: () => void;
    mountVisionProgress: (
      job: ParseJobSummary,
      overrideModelId: string | null,
    ) => void;
    mountEmptyWordBoxReader: () => Promise<void>;
    __lastSavePayload: UpdateOcrSettingsRequest | null;
    __pageErrors: string[];
  }
}

const providers: ModelProviderSummary[] = [
  {
    id: 'p_local_ollama',
    kind: 'http',
    displayName: 'Local Ollama',
    defaultProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    protocolBaseUrls: {},
    preset: 'ollama',
    hasApiKey: false,
    apiKeyMasked: null,
    allowFallback: false,
    maxConcurrency: 2,
    sortOrder: 0,
    enabled: true,
    createdAt: '2026-12-29T07:00:00.000Z',
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
  {
    id: 'p_cloud_openai',
    kind: 'http',
    displayName: 'Cloud OpenAI',
    defaultProtocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    protocolBaseUrls: {},
    preset: 'openai',
    hasApiKey: true,
    apiKeyMasked: '****9999',
    allowFallback: false,
    maxConcurrency: 2,
    sortOrder: 1,
    enabled: true,
    createdAt: '2026-12-29T07:00:00.000Z',
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
];

const models: ModelCatalogEntry[] = [
  {
    id: 'm_local_llava',
    providerId: 'p_local_ollama',
    providerKind: 'http',
    providerDisplayName: 'Local Ollama',
    providerSortOrder: 0,
    modelId: 'llava',
    displayName: 'LLaVA Local',
    protocol: null,
    effectiveProtocol: 'openai-chat',
    tier: 'vision',
    contextWindow: 8192,
    maxOutput: 2048,
    inputModalities: ['text', 'image'],
    reasoningLevels: [],
    capabilitySource: 'manual',
    unitPrice: null,
    sortOrder: 0,
    enabled: true,
    createdAt: '2026-12-29T07:00:00.000Z',
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
  {
    id: 'm_cloud_vision',
    providerId: 'p_cloud_openai',
    providerKind: 'http',
    providerDisplayName: 'Cloud OpenAI',
    providerSortOrder: 1,
    modelId: 'gpt-4o-vision',
    displayName: 'GPT-4o Vision',
    protocol: null,
    effectiveProtocol: 'openai-chat',
    tier: 'vision',
    contextWindow: 128000,
    maxOutput: 4096,
    inputModalities: ['text', 'image'],
    reasoningLevels: [],
    capabilitySource: 'manual',
    unitPrice: null,
    sortOrder: 1,
    enabled: true,
    createdAt: '2026-12-29T07:00:00.000Z',
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
  {
    id: 'm_text_only',
    providerId: 'p_cloud_openai',
    providerKind: 'http',
    providerDisplayName: 'Cloud OpenAI',
    providerSortOrder: 1,
    modelId: 'gpt-4o-mini',
    displayName: 'Text Only Mini',
    protocol: null,
    effectiveProtocol: 'openai-chat',
    tier: 'fast',
    contextWindow: 128000,
    maxOutput: 4096,
    inputModalities: ['text'],
    reasoningLevels: [],
    capabilitySource: 'manual',
    unitPrice: null,
    sortOrder: 2,
    enabled: true,
    createdAt: '2026-12-29T07:00:00.000Z',
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
];

const tierSlots: TierModelDefaultSlot[] = [
  {
    tier: 'vision',
    catalogModelId: 'm_cloud_vision',
    missingBoundModelId: null,
    reasoningLevel: null,
    updatedAt: '2026-12-29T07:00:00.000Z',
  },
];

let ocrState: OcrSettingsView = {
  enabled: true,
  engine: 'vision',
  primaryEngine: 'vision',
  fallbackEngine: null,
  model: 'PP-OCRv6',
  baseUrl: 'https://paddleocr.aistudio-app.com',
  hasApiKey: false,
  apiKeyMasked: null,
  dpi: 200,
  pollIntervalMs: 1000,
  timeoutMs: 120_000,
  paddleocr: {
    model: 'PP-OCRv6',
    baseUrl: 'https://paddleocr.aistudio-app.com',
    hasApiKey: false,
    apiKeyMasked: null,
    pollIntervalMs: 1000,
    timeoutMs: 120_000,
  },
  mineru: {
    baseUrl: 'https://mineru.net',
    hasApiKey: false,
    apiKeyMasked: null,
    modelVersion: 'vlm',
    batchSize: 10,
    pollIntervalMs: 1000,
    timeoutMs: 120_000,
  },
  localPpocr: {
    tier: 'small',
    modelDir: '',
    mirrorUrl: 'https://www.modelscope.cn/models',
  },
  vision: {
    modelId: null,
    dpi: 150,
    concurrency: 2,
  },
  updatedAt: '2026-12-29T07:00:00.000Z',
};

const caps: CapabilitiesResponse = {
  generatedAt: '2026-12-29T07:00:00.000Z',
  authMode: 'none',
  aiEnabled: true,
  models: [],
  limits: DEFAULT_CAPABILITY_LIMITS,
  features: {
    ocr: { available: true, reason: null },
    prep: { available: false, reason: 'provider_not_configured' },
    checkpoint: { available: false, reason: 'provider_not_configured' },
    annotateClassify: { available: false, reason: 'provider_not_configured' },
    review: { available: false, reason: 'provider_not_configured' },
    freeChat: {
      available: false,
      reason: 'provider_not_configured',
      sub: {
        noteSearch: { available: false, reason: 'provider_not_configured' },
        webSearch: { available: false, reason: 'provider_not_configured' },
        semanticSearch: { available: false, reason: 'provider_not_configured' },
        pageControl: { available: false, reason: 'provider_not_configured' },
      },
    },
  },
};

window.__lastSavePayload = null;
window.__pageErrors = [];
window.addEventListener('error', (event) => {
  window.__pageErrors.push(event.message);
});

ocrClient.getSettings = async () => ({ settings: ocrState });
ocrClient.updateSettings = async (patch) => {
  window.__lastSavePayload = patch;
  ocrState = {
    ...ocrState,
    vision: {
      modelId:
        patch.vision?.modelId !== undefined
          ? patch.vision.modelId
          : ocrState.vision.modelId,
      dpi: patch.vision?.dpi ?? ocrState.vision.dpi,
      concurrency: patch.vision?.concurrency ?? ocrState.vision.concurrency,
    },
  };
  return { settings: ocrState };
};
ocrClient.testConnection = async (): Promise<TestOcrConnectionResponse> => ({
  ok: true,
  engine: 'vision',
  model: 'gpt-4o-vision',
  latencyMs: 320,
  message: '视觉模型连通性测试通过。',
});
capabilitiesClient.get = async () => caps;
capabilitiesClient.invalidate = () => {};
modelsClient.listModels = async () => ({ models });
modelsClient.listProviders = async () => ({ providers });
modelsClient.getTierRoutingDefaults = async () => ({ slots: tierSlots });

const root = createRoot(document.querySelector('main')!);

window.mountVisionSettings = () => {
  root.render(<OcrSettingsPanel />);
};

window.mountVisionProgress = (
  job: ParseJobSummary,
  overrideModelId: string | null,
) => {
  ocrState = {
    ...ocrState,
    vision: { ...ocrState.vision, modelId: overrideModelId },
  };
  root.render(
    <ImportProgressStep
      bookTitle="大部头扫描书"
      job={job}
      busy={false}
      onCancel={() => {}}
      onRetry={() => {}}
      onReset={() => {}}
    />,
  );
};

window.mountEmptyWordBoxReader = async () => {
  GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).toString();
  const res = await fetch('/sample-scan.pdf');
  const bytes = new Uint8Array(await res.arrayBuffer());
  const task = getDocument({ data: bytes });
  const pdfDoc = await task.promise;

  const ocrText =
    '视觉模型转写的扫描页正文：公式 E = mc^2 与表格内容均清晰可读。';
  const nativeLayer: BookPageLayer = {
    bookId: 'book_vocr',
    physicalPage: 1,
    layerType: 'native',
    printedPage: '1',
    canonicalText: '',
    paragraphs: [],
    hasNativeText: false,
    charCount: 0,
    width: 612,
    height: 792,
    extractedAt: '2026-12-29T07:00:00.000Z',
  };
  const ocrLayer: BookPageLayer = {
    bookId: 'book_vocr',
    physicalPage: 1,
    layerType: 'ocr',
    printedPage: '1',
    canonicalText: ocrText,
    paragraphs: [
      {
        index: 0,
        text: ocrText,
        startOffset: 0,
        endOffset: ocrText.length,
        yTop: 0,
        yBottom: 1,
        fontSize: 12,
        lineCount: 1,
      },
    ],
    wordBoxes: [],
    hasNativeText: false,
    charCount: ocrText.length,
    width: 612,
    height: 792,
    extractedAt: '2026-12-29T07:00:00.000Z',
  };
  const reflowPages: PageBlocksEntry[] = [
    {
      physicalPage: 1,
      layerType: 'ocr',
      hasVisualFigures: false,
      hasStitchedNextPrefix: false,
      skippedHeadEndOffset: 0,
      blocks: [
        {
          kind: 'paragraph',
          blockId: 'b_p1_0',
          text: ocrText,
          pieces: [
            {
              renderedStart: 0,
              renderedEnd: ocrText.length,
              physicalPage: 1,
              rawStartOffset: 0,
              rawEndOffset: ocrText.length,
            },
          ],
          sentences: [
            {
              sentenceId: 's_p1_0',
              renderedStart: 0,
              renderedEnd: ocrText.length,
              physicalPage: 1,
            },
          ],
        },
      ],
    },
  ];

  root.render(
    <div style={{ display: 'flex', gap: '24px' }}>
      <section data-testid="original-pdf-pane">
        <PdfPageCanvas
          bookId="book_vocr"
          pdfDocument={pdfDoc}
          physicalPage={1}
          printedPage="1"
          isInWindow
          zoom={100}
          basePageWidth={400}
          aspectRatio={792 / 612}
          nativeLayer={nativeLayer}
          ocrLayer={ocrLayer}
          layersLoaded
          notes={[]}
          regionTool={{
            page: 1,
            start: () => {},
            exit: () => {},
            save: async () => {},
          }}
        />
      </section>
      <section data-testid="reflow-pane">
        <ReflowReaderSurface
          pages={reflowPages}
          fileFormat="pdf"
          zoom={1}
          ocrLayers={new Map([[1, ocrLayer]])}
        />
      </section>
    </div>,
  );
};
