import { resolve } from 'node:path';
import { createServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

function hasBrowser() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

const fixture = `
import { createRoot } from 'react-dom/client';
import { DialogueButton, DialogueDrawerProvider } from '/src/components/dialogue/DialogueDrawerProvider.tsx';
import { BookshelfView } from '/src/components/bookshelf/BookshelfView.tsx';
import { ImportSetupSteps } from '/src/components/import-wizard/ImportSetupSteps.tsx';
import { ReaderNotesTabContent } from '/src/components/reader/ReaderNotesTabContent.tsx';
import { ChapterEndActions } from '/src/components/reader/ChapterEndActions.tsx';
import { ReaderSelectionToolbar } from '/src/components/reader/ReaderSelectionToolbar.tsx';
import { CompanionTabPanel } from '/src/components/reader/CompanionTabPanel.tsx';
import { BookPrepProgressSection } from '/src/components/book-detail/BookPrepProgressSection.tsx';
import { ReflectiveStructureSection } from '/src/components/book-detail/ReflectiveStructureSection.tsx';
import { prepClient } from '/src/lib/prep-client.ts';
import { libraryClient } from '/src/lib/library-client.ts';
import { chatClient } from '/src/lib/chat-client.ts';
import { capabilitiesClient } from '/src/lib/capabilities-client.ts';
import { modelsClient } from '/src/lib/models-client.ts';

libraryClient.listBooks = libraryClient.listTrash = async () => ({ books: [] });
chatClient.listThreads = async () => ({ threads: [] });
modelsClient.listModels = async () => ({ models: [] });
modelsClient.getTierRoutingDefaults = async () => ({ slots: [] });
const unavailable = { available: false, reason: 'provider_not_configured' };
capabilitiesClient.getCapabilities = async () => ({
  aiEnabled: true,
  models: [],
  features: {
    prep: unavailable,
    freeChat: { ...unavailable, sub: { noteSearch: unavailable, webSearch: unavailable, semanticSearch: unavailable } },
  },
});
const root = createRoot(document.querySelector('main'));
window.openImport = () => root.render(<ImportSetupSteps step="select_mode" readingMode="reflective" />);
const chapter = { id: 'chapter', title: '第一章' };
prepClient.getBookPrep = async () => ({
  prepStatus: 'not_started', qaLanguage: 'zh', latestPrepJob: null,
  chapters: [{chapterId: chapter.id, structureState: 'missing', chapterPrepState: {status: 'not_started'}}],
});
prepClient.getBookLearningRecords = async () => ({summary: {totalSessions: 0, totalEvents: 0, evaluatedCount: 0, orphanedCount: 0}});
const details = (reason = 'provider_not_configured') => ({
  book: {id: 'book', importStatus: 'readable', allowOutboundContent: true},
  capabilities: {aiEnabled: true, features: {prep: { available: false, reason }}},
});
window.openDetails = (reason) => {
  const props = details(reason);
  root.render(
    <>
      <BookPrepProgressSection {...props} chapters={[]} />
      <ReflectiveStructureSection {...props} />
    </>
  );
};
const reflective = {bookId: 'book', capability: unavailable, onOpenReflectiveDialogue: () => {}};
window.openReader = (reason, review = false) => root.render(
  <DialogueDrawerProvider offline={false}>
    <ReaderSelectionToolbar bookId="book" capability={{ available: false, reason }}
      selection={{copyText: '这是选中的一段原文', anchors: [{physicalPage: 1}], toolbarPosition: {left: 10, top: 10}}}
      isOffline={false} isRebinding={false} />
    <aside>
      <CompanionTabPanel learning={{chapter}}
        controller={{reason, items: [], postView: review ? {chapterId: chapter.id, stage: 'post_reading'} : undefined}}
        post={{gated: true, aiDisabled: true, state: review ? {
          mode: 'full', currentStep: 'apply', freeRecall: {}, explain: {}, apply: {}, statuses: {},
        } : null}} />
    </aside>
  </DialogueDrawerProvider>
);
window.openNotes = () => root.render(
  <>
    <aside>
      <ReaderNotesTabContent {...reflective} readingMode="reflective" chapters={[chapter]}
        notes={[]} cachedNotes={[]} bookTitle="读书" currentPhysicalPage={1} currentPrintedPage="1"
        totalPages={1} allowOutboundContent isOffline={false} onCreateChapterThought={() => {}} />
    </aside>
    <footer>
      <ChapterEndActions {...reflective} endingChapter={chapter} onOpenChapterThought={() => {}} />
    </footer>
  </>
);
root.render(
  <DialogueDrawerProvider offline={false}>
    <DialogueButton offline={false} />
    <BookshelfView searchQuery="" isOffline={false} onClearSearch={() => {}} />
  </DialogueDrawerProvider>
);
`;

describe.skipIf(!hasBrowser())('AI setup guidance', () => {
  let browser: CdpBrowser;
  let server: Awaited<ReturnType<typeof createServer>>;
  const wait = (predicate: string) =>
    browser.waitFor(predicate, predicate, 5000);
  const textIn = (selector = 'body') =>
    browser.evaluate(`document.querySelector('${selector}').innerText`);

  beforeAll(async () => {
    const root = resolve(import.meta.dirname, '..');
    server = await createServer({
      root,
      configFile: false,
      cacheDir: resolve(root, 'node_modules/.vite-ai-unavailable'),
      optimizeDeps: {
        include: [
          'react',
          'react-dom/client',
          'lucide-react',
          '@radix-ui/react-dialog',
        ],
      },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'ai-unavailable-test',
          configureServer(instance) {
            instance.middlewares.use('/panel-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                '<main></main><script type="module" src="/fixture.tsx"></script>',
              );
            });
          },
          resolveId(id) {
            if (id === '/fixture.tsx') return resolve(root, 'fixture.tsx');
          },
          load(id) {
            if (id === resolve(root, 'fixture.tsx')) return fixture;
          },
        },
      ],
    });
    await server.listen();
    browser = await CdpBrowser.launch();
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  beforeEach(async () => {
    await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
    await browser.waitFor(
      'bookshelf ready',
      `document.body.innerText.includes('导入第一本 PDF')`,
    );
  }, 30000);

  it('leaves the bookshelf and import mode selection free of AI prompts', async () => {
    expect(await textIn()).not.toContain('连接 AI 后可用');
    await browser.evaluate('openImport()');
    await wait(`document.body.innerText.includes('选择这本书的阅读模式')`);
    expect(await textIn()).not.toContain('连接 AI 后可用');
  });

  it('replaces unavailable chat input with the model settings link', async () => {
    await browser.evaluate(
      `document.querySelector('[aria-label="自由对话"]').click()`,
    );
    await wait(`document.body.innerText.includes('想聊聊什么？')`);
    expect(await textIn('[role="dialog"]')).toContain('连接 AI 后可用');
    expect(
      await browser.evaluate(
        `document.querySelector('a[href="#/settings/models"]')?.innerText`,
      ),
    ).toBe('去设置');
    expect(
      await browser.evaluate(
        `!!document.querySelector('textarea,[role="alert"]')`,
      ),
    ).toBe(false);
  });

  it('preserves manual notes while replacing reflective dialogue actions', async () => {
    await browser.evaluate('openNotes()');
    await wait(`document.body.innerText.includes('页边记录')`);
    for (const area of ['aside', 'footer']) {
      const text = await textIn(area);
      expect(text).toContain('连接 AI 后可用');
      expect(text).toContain('去设置');
      expect(text).toContain('记录本章想法');
      expect(text).not.toContain('开启体悟对话');
    }
  });

  it('keeps annotation and distinguishes an unavailable model from denied book access', async () => {
    await browser.evaluate(`openReader('model_unavailable')`);
    await wait(`document.body.innerText.includes('批注')`);
    expect(await textIn('[role="toolbar"]')).toContain('连接 AI 后可用');
    expect(await textIn('aside')).toContain('连接 AI 后可用');
    expect(await textIn()).not.toContain('查询');
    await browser.evaluate(`openReader('book_not_authorized')`);
    await wait(`document.body.innerText.includes('本书未授权原文外发')`);
    expect(await textIn()).not.toContain('连接 AI 后可用');
  });

  it('replaces post-reading generation while preserving the skip action', async () => {
    await browser.evaluate(`openReader('model_unavailable', true)`);
    await wait(`document.body.innerText.includes('跳过这一步')`);
    const review = await textIn('aside');
    expect(review).toContain('连接 AI 后可用');
    expect(review).not.toContain('生成运用情境');
  });

  it('replaces book preparation and structure generation actions with reason-specific guidance', async () => {
    await browser.evaluate(`openDetails('provider_not_configured')`);
    await wait(`document.body.innerText.includes('问答输出语言')`);
    const providerMissing = await textIn();
    expect(providerMissing).not.toContain('开始备课');
    expect(providerMissing).not.toContain('生成全书结构');
    expect(providerMissing).toContain('尚未配置模型接入点');
    expect(
      await browser.evaluate(
        `document.querySelectorAll('a[href="#/settings/models"]').length`,
      ),
    ).toBe(2);

    await browser.evaluate(`openDetails('acp_auth_required')`);
    await wait(
      `document.body.innerText.includes('ACP 接入点尚未登录或验证')`,
    );
    expect(await textIn()).toContain('去设置');

    await browser.evaluate(`openDetails('model_unavailable')`);
    await wait(`document.body.innerText.includes('暂无已启用的可用模型')`);
    expect(await textIn()).toContain('去设置');
  });
});
