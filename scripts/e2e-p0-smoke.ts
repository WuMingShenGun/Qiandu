import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  startCapabilityCatalogRegistryStub,
  type CapabilityCatalogRegistryStub,
} from './lib/capability-catalog-stub.ts';
import { CdpBrowser, detectChromiumBinary } from './lib/cdp-browser.ts';
import {
  expandProvider,
  openProviderForm,
} from './lib/model-settings-smoke.ts';
import { runP0ThemeSmoke } from './lib/theme-smoke.ts';
import {
  buildE2eNativePdf,
  buildE2eScannedPdf,
  startE2ePaddleOcrStub,
  startLlmUpstreamStub,
  type E2ePaddleOcrStub,
  type LlmUpstreamStub,
} from './lib/e2e-stubs.ts';

interface CompiledQianduServer {
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  getDatabase(): { db: DatabaseSync } | null;
}

interface CompiledServerModule {
  createQianduServer(options: {
    host: string;
    port: number;
    dataDir: string;
    webDistDir: string;
    authMode: 'password' | 'none';
    purgeSweepIntervalMs?: number;
    acpUsageRefreshIntervalMs?: number;
    acp?: {
      idleSweepIntervalMs?: number;
      resolveLoginInvocation?: () => { command: string; args: string[] };
      resolveUsageInvocation?: () => { command: string; args: string[] };
    };
    capabilityCatalog?: {
      registryUrl?: string;
      autoCheck?: boolean;
      checkIntervalMs?: number;
    };
  }): CompiledQianduServer;
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const COMPILED_SERVER_PATH = resolve(
  REPO_ROOT,
  'apps/server/dist/http/server.js',
);
const WEB_DIST_DIR = resolve(REPO_ROOT, 'apps/web/dist');
const MOCK_ACP_CLI_PATH = resolve(
  REPO_ROOT,
  'apps/server/test/mock-acp-cli.mjs',
);

const OWNER_PASSWORD = 'QianduE2ePass#2026';
const HTTP_API_KEY = 'sk-e2e-loopback-key-1234';
const OCR_API_KEY = 'ocr-e2e-loopback-key-5678';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`E2E Assertion Failed: ${message}`);
  }
}

/**
 * Helper snippet injected inside evaluate() to set React controlled inputs/selects/textareas cleanly.
 */
const DOM_HELPERS_JS = `
function setReactValue(el, value) {
  if (!el) throw new Error('Target form element not found');
  const proto = el.tagName === 'TEXTAREA'
    ? HTMLTextAreaElement.prototype
    : el.tagName === 'SELECT'
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function findInputByLabelText(labelSubstr, scope = document) {
  const labels = Array.from(scope.querySelectorAll('label'));
  for (const label of labels) {
    if ((label.textContent || '').includes(labelSubstr)) {
      const ctrl = label.querySelector('input, select, textarea');
      if (ctrl) return ctrl;
    }
  }
  return null;
}

function findSectionByHeading(headingSubstr) {
  const headings = Array.from(document.querySelectorAll('h2, h3'));
  const heading = headings.find((h) => (h.textContent || '').includes(headingSubstr));
  if (!heading) return null;
  return heading.closest('section') || heading.closest('div.space-y-5') || heading.parentElement;
}

function clickButtonByText(text, scope = document) {
  const buttons = Array.from(scope.querySelectorAll('button'));
  const target = buttons.find((b) => !b.disabled && (b.textContent || '').includes(text));
  if (!target) {
    throw new Error('Button not found or disabled: ' + text);
  }
  target.click();
  return true;
}

async function clickEnabledButtonByText(text, scope = document, timeoutMs = 5000) {
  if (!scope) {
    throw new Error('Button scope is null or undefined: ' + text);
  }
  const deadline = Date.now() + timeoutMs;
  let lastState = 'missing';
  do {
    if (scope !== document && !scope.isConnected) {
      throw new Error('Button scope detached while waiting for enabled button: ' + text);
    }
    const buttons = Array.from(scope.querySelectorAll('button'));
    const matching = buttons.filter((b) => (b.textContent || '').includes(text));
    const enabled = matching.find((b) => !b.disabled);
    if (enabled) {
      enabled.click();
      return true;
    }
    lastState = matching.length > 0 ? 'still disabled' : 'missing';
    if (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for enabled button "' + text + '" (' + lastState + ')');
}
`;

async function uploadPdfViaWizard(
  browser: CdpBrowser,
  baseUrl: string,
  pdfBytes: Uint8Array,
  filename: string,
  title: string,
): Promise<string> {
  await browser.evaluate(`window.location.hash = '#/import';`);
  await browser.waitFor(
    'import wizard select_file step',
    `document.body.innerText.includes('选择或拖入 PDF / EPUB 书籍') && !!document.querySelector('input[type="file"]')`,
    15_000,
  );

  const byteArray = Array.from(pdfBytes);
  await browser.evaluate(`(() => {
    ${DOM_HELPERS_JS}
    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error('File input missing');
    const bytes = new Uint8Array(${JSON.stringify(byteArray)});
    const file = new File([bytes], ${JSON.stringify(filename)}, { type: 'application/pdf' });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  await browser.waitFor(
    `selected file ${filename} shown`,
    `document.body.innerText.includes(${JSON.stringify(filename)})`,
    10_000,
  );

  // Set custom title and advance: select_file -> select_mode -> outbound_auth -> upload.
  await browser.evaluate(`(() => {
    ${DOM_HELPERS_JS}
    const titleInput = findInputByLabelText('书名');
    if (titleInput) setReactValue(titleInput, ${JSON.stringify(title)});
    clickButtonByText('下一步：选择模式');
  })()`);

  await browser.waitFor(
    'import select_mode step',
    `document.body.innerText.includes('选择这本书的阅读模式')`,
    10_000,
  );

  await browser.evaluate(`(() => {
    ${DOM_HELPERS_JS}
    clickButtonByText('下一步：原文外发授权');
  })()`);

  await browser.waitFor(
    'import outbound_auth step',
    `document.body.innerText.includes('确认这本书的原文外发授权')`,
    10_000,
  );

  await browser.evaluate(`(() => {
    ${DOM_HELPERS_JS}
    clickButtonByText('上传并开始解析');
  })()`);

  // Wait for SSE parse job to finish and advance to reading_goal step!
  await browser.waitFor(
    `SSE parse completion for ${title}`,
    `document.body.innerText.includes('设定你的阅读目标') || document.body.innerText.includes('完成导入')`,
    25_000,
  );

  // Finish import step so active import session clears cleanly.
  await browser.evaluate(`(() => {
    ${DOM_HELPERS_JS}
    clickButtonByText('完成导入');
  })()`);

  await browser.waitFor(
    `import completed for ${title}`,
    `document.body.innerText.includes('已就绪，可以开始阅读') || document.body.innerText.includes('进入阅读工作台')`,
    10_000,
  );

  // Fetch the newly uploaded bookId from the authenticated browser session.
  const bookId = await browser.evaluate<string>(`(async () => {
    const res = await fetch(${JSON.stringify(`${baseUrl}/v1/books`)});
    if (!res.ok) throw new Error('GET /v1/books failed: ' + res.status);
    const data = await res.json();
    const match = data.books.find((b) => b.title === ${JSON.stringify(title)});
    if (!match) throw new Error('Uploaded book not found in /v1/books');
    return match.id;
  })()`);

  return bookId;
}

async function run(): Promise<void> {
  const chromiumBin = detectChromiumBinary();
  console.info(`[e2e] Using Chromium binary: ${chromiumBin}`);

  const tempDir = mkdtempSync(join(tmpdir(), 'qiandu-e2e-p0-'));
  const dataDir = join(tempDir, 'data');
  const usageLogPath = join(tempDir, 'acp-usage-spawns.log');
  interface UsageSpawnEntry {
    readonly args: readonly string[];
    readonly home: string | null;
  }
  const readUsageSpawns = (): UsageSpawnEntry[] => {
    if (!existsSync(usageLogPath)) {
      return [];
    }
    return readFileSync(usageLogPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as UsageSpawnEntry);
  };
  const waitForNodeCondition = async (
    predicate: () => boolean,
    timeoutMs = 15_000,
    label = 'condition',
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  let llmStub: LlmUpstreamStub | null = null;
  let ocrStub: E2ePaddleOcrStub | null = null;
  let catalogRegistryStub: CapabilityCatalogRegistryStub | null = null;
  let server: CompiledQianduServer | null = null;
  let browser: CdpBrowser | null = null;

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (browser) {
          await browser.close().catch(() => undefined);
          browser = null;
        }
        if (server) {
          await server.stop().catch(() => undefined);
          server = null;
        }
        if (ocrStub) {
          await ocrStub.close().catch(() => undefined);
          ocrStub = null;
        }
        if (llmStub) {
          await llmStub.close().catch(() => undefined);
          llmStub = null;
        }
        if (catalogRegistryStub) {
          await catalogRegistryStub.close().catch(() => undefined);
          catalogRegistryStub = null;
        }
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore temp dir cleanup race on abrupt termination.
        }
      })();
    }
    return cleanupPromise;
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    console.error(`[e2e] Received ${signal}, running idempotent cleanup...`);
    void cleanup().finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    // Start loopback stubs
    llmStub = await startLlmUpstreamStub(HTTP_API_KEY);
    ocrStub = await startE2ePaddleOcrStub(OCR_API_KEY);
    catalogRegistryStub = await startCapabilityCatalogRegistryStub();

    // Import and start compiled single-port server serving real Vite-built apps/web/dist
    const serverMod = (await import(
      pathToFileURL(COMPILED_SERVER_PATH).href
    )) as CompiledServerModule;
    server = serverMod.createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: WEB_DIST_DIR,
      authMode: 'password',
      purgeSweepIntervalMs: 0,
      acpUsageRefreshIntervalMs: 0,
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_ACP_CLI_PATH, 'login', '--mode=callback'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_ACP_CLI_PATH, 'usage', '--json'],
        }),
      },
      capabilityCatalog: {
        registryUrl: catalogRegistryStub.url,
        autoCheck: false,
      },
    });
    const addr = await server.start();
    const baseUrl = addr.url;
    console.info(`[e2e] Compiled single-port server listening at ${baseUrl}`);

    // Verify bundled PDF.js WASM decoder asset is served with strict application/wasm MIME type.
    const wasmRes = await fetch(`${baseUrl}/pdfjs/wasm/jbig2.wasm`);
    assert(
      wasmRes.status === 200 &&
        wasmRes.headers.get('content-type') === 'application/wasm',
      `Expected /pdfjs/wasm/jbig2.wasm to serve 200 application/wasm, got ${wasmRes.status} (${wasmRes.headers.get('content-type')})`,
    );

    browser = await CdpBrowser.launch({ width: 1440, height: 900 });

    // =========================================================================
    // SCENARIO 1: First-Boot Setup, Login & Logout
    // =========================================================================
    await browser.navigate(`${baseUrl}/`);
    await browser.waitFor(
      'first-boot setup form',
      `document.body.innerText.includes('首次启动：设置单人访问密码')`,
    );

    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      setReactValue(findInputByLabelText('设置密码'), ${JSON.stringify(OWNER_PASSWORD)});
      setReactValue(findInputByLabelText('确认密码'), ${JSON.stringify(OWNER_PASSWORD)});
      clickButtonByText('完成初始化并进入');
    })()`);

    await browser.waitFor(
      'Warm Paper Bookshelf after first-boot setup',
      `!document.body.innerText.includes('首次启动') && document.body.innerText.includes('书架')`,
    );

    // Navigate to #/settings/access -> logout -> verify auth gate blocks access -> log back in!
    await browser.evaluate(`window.location.hash = '#/settings/access';`);
    await browser.waitFor(
      'Access & Privacy settings panel',
      `document.body.innerText.includes('访问与隐私') && document.body.innerText.includes('退出登录')`,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('退出登录');
    })()`);

    await browser.waitFor(
      'Auth login gate after logout',
      `document.body.innerText.includes('登录你的个人书房')`,
    );

    const unauthStatus = await browser.evaluate<number>(
      `fetch('/v1/books').then((r) => r.status)`,
    );
    assert(
      unauthStatus === 401,
      `Expected unauthenticated /v1/books to return 401 after logout, got ${unauthStatus}`,
    );

    // Log back in via UI
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      setReactValue(findInputByLabelText('访问密码'), ${JSON.stringify(OWNER_PASSWORD)});
      clickButtonByText('登录');
    })()`);

    await browser.waitFor(
      'authenticated view restored after re-login',
      `!document.body.innerText.includes('登录你的个人书房') && document.body.innerText.includes('访问与隐私')`,
    );
    browser.assertZeroErrors('Scenario 1');
    console.info('[STEP 1/9] First-Boot Setup, Login & Logout — PASS');

    // =========================================================================
    // THEME SMOKE (Ticket 02): System follow, pre-paint dark boot, manual overrides & dark ACP polish
    // =========================================================================
    await runP0ThemeSmoke(browser, baseUrl);
    browser.assertZeroErrors('Theme smoke');
    console.info(
      '[THEME] Three-state adaptive theme, no-flash dark boot & dark ACP polish — PASS',
    );

    // =========================================================================
    // SCENARIO 2: HTTP Provider + Protocol Probe + Model Confirm
    // =========================================================================
    await browser.evaluate(`window.location.hash = '#/settings/models';`);
    await browser.waitFor(
      'empty supplier list',
      "document.body.innerText.includes('尚未配置模型接入点')",
    );

    // Capability catalog status reads bundled Pi baseline offline, then hot-updates from the loopback npm registry stub.
    await browser.waitFor(
      'capability catalog bundled baseline status',
      `document.body.innerText.includes('模型能力库') &&
        document.body.innerText.includes('v1.8.0') &&
        document.body.innerText.includes('内置 Pi 基线')`,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const section = document.querySelector('section[aria-label="模型能力库"]');
      if (!section) throw new Error('Capability catalog section missing');
      clickButtonByText('更新模型能力库', section);
    })()`);
    await browser.waitFor(
      'capability catalog manual hot-update applied',
      `(() => {
        const section = document.querySelector('section[aria-label="模型能力库"]');
        return !!section &&
          section.innerText.includes('v1.9.0') &&
          section.innerText.includes('运行期热更新缓存') &&
          document.body.innerText.includes('模型能力库已更新：v1.8.0 → v1.9.0') &&
          document.body.innerText.includes('模型能力库') &&
          section.innerText.includes('共 1 个模型');
      })()`,
      15_000,
    );
    assert(
      catalogRegistryStub.getManifestHits() >= 1 &&
        catalogRegistryStub.getTarballHits() >= 1,
      'manual capability catalog refresh reached loopback npm registry stub',
    );
    const catalogStatus = await browser.evaluate<{
      version: string;
      source: string;
      modelCount: number;
    }>(`fetch('/v1/models/capability-catalog').then((r) => r.json())`);
    assert(
      catalogStatus.version === '1.9.0' &&
        catalogStatus.source === 'cached' &&
        catalogStatus.modelCount === 1,
      `Unexpected capability catalog status: ${JSON.stringify(catalogStatus)}`,
    );

    await openProviderForm(browser, 'ACP');
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('取消', findSectionByHeading('ACP 本地子进程托管接入点'));
    })()`);
    await openProviderForm(browser, 'HTTP');

    // Create HTTP provider pointing to loopback stub
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const formSection = findSectionByHeading('新增 HTTP 模型接入点');
      if (!formSection) throw new Error('HTTP provider form section missing');
      setReactValue(findInputByLabelText('显示名称', formSection), 'Loopback OpenAI Stub');
      setReactValue(findInputByLabelText('Base URL', formSection), ${JSON.stringify(llmStub.baseUrl)});
      setReactValue(findInputByLabelText('API Key', formSection), ${JSON.stringify(HTTP_API_KEY)});
      await clickEnabledButtonByText('保存接入点', formSection);
    })()`);

    await expandProvider(browser, 'Loopback OpenAI Stub');
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('拉取并同步能力');
    })()`);
    const search = `document.querySelector('[aria-label="筛选 Loopback OpenAI Stub 的模型"]')`;
    await browser.waitFor('upstream search', `!!${search}`);
    const filterModels = (query: string) =>
      browser!.evaluate(`(() => {
        ${DOM_HELPERS_JS}
        setReactValue(${search}, ${JSON.stringify(query)});
      })()`);
    await filterModels('missing');
    await browser.waitFor(
      'empty results',
      "document.body.innerText.includes('没有匹配的模型')",
    );
    await filterModels(' AUTO/  example ');
    await browser.waitFor(
      'filter by route and name',
      `document.body.innerText.includes('+ auto/minimax-m4') && !document.body.innerText.includes('+ e2e-chat-model')`,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('+ auto/minimax-m4');
    })()`);
    await browser.waitFor(
      'routed model capabilities',
      `(() => {
      const form = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      const values = Array.from(form.querySelectorAll('input'), el => el.value);
      const checked = Array.from(form.querySelectorAll('input:checked'), el => el.parentElement.innerText.trim());
      return values.includes('auto/minimax-m4') && values.includes('262144') && checked.includes('image') && checked.includes('max');
    })()`,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('清空', ${search}.parentElement);
    })()`);
    await browser.waitFor(
      'clear model filter',
      "document.body.innerText.includes('+ e2e-chat-model')",
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('+ e2e-chat-model');
    })()`);
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      clickButtonByText('添加模型', cat);
    })()`);

    await browser.waitFor(
      'e2e-chat-model added with D9 confirmation gate',
      `(() => {
        const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
        return !!cat && cat.innerText.includes('e2e-chat-model') && cat.innerText.includes('确认参数');
      })()`,
    );

    const protocol = () =>
      browser!.evaluate<string | null>(
        `fetch('/v1/models').then(r=>r.json()).then(d=>d.models[0].protocol)`,
      );
    const beforeProbe = await protocol();
    const beforeProbeHits = llmStub.getChatRequestCount();
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      const li = Array.from(cat.querySelectorAll('li')).find((el) => (el.textContent || '').includes('e2e-chat-model'));
      if (!li) throw new Error('Model list item not found');
      clickButtonByText('探测协议', li);
    })()`);

    await browser.waitFor(
      'four read-only results on the model row',
      `(() => {
      const row = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"] li');
      return ['OpenAI Chat','OpenAI Responses','Anthropic Messages','Google Gemini','OK ·','FAIL ·'].every(label=>row.innerText.includes(label));
    })()`,
      5000,
    );
    assert(
      llmStub.getChatRequestCount() > beforeProbeHits,
      'probe reached loopback',
    );
    assert(
      (await protocol()) === beforeProbe,
      'probe preserved the protocol override',
    );

    // Confirm D9 parameters via inline card form and verify model becomes enabled
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      const li = Array.from(cat.querySelectorAll('li')).find((el) => (el.textContent || '').includes('e2e-chat-model'));
      if (!li) throw new Error('Model row missing before confirm');
      clickButtonByText('确认参数', li);
    })()`);

    await browser.waitFor(
      'inline confirm form opened inside e2e-chat-model row',
      `(() => {
        const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
        const li = Array.from(cat?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('e2e-chat-model'));
        return !!li && !!li.querySelector('form') && li.innerText.includes('确认并启用');
      })()`,
    );

    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      const li = Array.from(cat.querySelectorAll('li')).find((el) => (el.textContent || '').includes('e2e-chat-model'));
      if (!li) throw new Error('Model row missing during confirm');
      clickButtonByText('确认并启用', li);
    })()`);

    await browser.waitFor(
      'e2e-chat-model confirmed and enabled',
      `(() => {
        const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
        const li = Array.from(cat?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('e2e-chat-model'));
        return !!li && li.innerText.includes('manual') && li.innerText.includes('已启用');
      })()`,
    );

    const beforeTrial = llmStub.getChatRequestCount();
    const modelRow = `document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"] li')`;
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      clickButtonByText('试调用', ${modelRow});
    })()`);
    await browser.waitFor(
      'inline trial response',
      `${modelRow}.innerText.includes('pong')`,
    );
    assert(
      llmStub.getChatRequestCount() === beforeTrial + 1,
      'one upstream call per trial',
    );

    // Execute a real post-confirm POST /v1/models/invoke HTTP pure-chat call against the loopback stub.
    const chatCountBeforeInvoke = llmStub.getChatRequestCount();
    const invokeResult = await browser.evaluate<{
      status: number;
      text?: string;
      modelId?: string;
      providerKind?: string;
    }>(`(async () => {
      const res = await fetch('/v1/models/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'e2e-chat-model',
          taskType: 'chat',
          requestId: 'e2e-post-confirm-http-chat-1',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      const data = await res.json();
      return {
        status: res.status,
        text: data.text,
        modelId: data.execution?.modelId,
        providerKind: data.execution?.providerKind,
      };
    })()`);
    assert(
      invokeResult.status === 200 &&
        invokeResult.text === 'pong' &&
        invokeResult.modelId === 'e2e-chat-model' &&
        invokeResult.providerKind === 'http',
      `Post-confirm POST /v1/models/invoke failed: ${JSON.stringify(invokeResult)}`,
    );
    assert(
      llmStub.getChatRequestCount() === chatCountBeforeInvoke + 1,
      `Expected loopback LLM stub chat request count to increment by 1 (before=${chatCountBeforeInvoke}, after=${llmStub.getChatRequestCount()})`,
    );

    browser.assertZeroErrors('Scenario 2');
    console.info(
      '[STEP 2/9] HTTP Provider + 4-Protocol Probe + D9 Model Confirm + Live Invoke — PASS',
    );

    // =========================================================================
    // SCENARIO 3: ACP Provider + Login + Pure-Chat Guardrail (tool_call = 0)
    // =========================================================================
    await openProviderForm(browser, 'ACP');
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const acpSection = findSectionByHeading('ACP 本地子进程托管接入点');
      if (!acpSection) throw new Error('AcpProviderSection missing');
      setReactValue(findInputByLabelText('名称', acpSection), 'Mock Agy ACP');
      setReactValue(findInputByLabelText('CLI 命令', acpSection), ${JSON.stringify(process.execPath)});
      setReactValue(findInputByLabelText('启动参数', acpSection), ${JSON.stringify(`${MOCK_ACP_CLI_PATH} acp`)});
      setReactValue(findInputByLabelText('acp.env', acpSection), ${JSON.stringify(`MOCK_ACP_TRIGGER_GUARDRAILS=1\nMOCK_ACP_USAGE_LOG="${usageLogPath}"`)});
      await clickEnabledButtonByText('新增 ACP 接入点', acpSection);
    })()`);

    await browser.waitFor(
      'ACP provider card rendered',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        return !!sec?.querySelector('[aria-label="管理模型 Mock Agy ACP"]:enabled') && sec.innerText.includes('未登录');
      })()`,
    );

    const moveAcp = `document.querySelector('[aria-label="上移接入点 Mock Agy ACP"]')`;
    await browser.evaluate(`${moveAcp}.click()`);
    await browser.waitFor(
      'ACP ahead of HTTP',
      `${moveAcp}.disabled && document.querySelector('[aria-label="下移接入点 Mock Agy ACP"]:enabled')`,
    );
    // Click OAuth 登录 on the ACP card and complete loopback callback in UI
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const sec = findSectionByHeading('AI 供应商管理');
      const card = Array.from(sec.querySelectorAll('li')).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
      if (!card) throw new Error('ACP card missing');
      clickButtonByText('OAuth 登录', card);
    })()`);

    await browser.waitFor(
      'ACP Channel A authUrl rendered',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        return !!sec && !!sec.querySelector('a[href*="accounts.example.test"]');
      })()`,
      15_000,
    );

    // Extract redirect_uri from authUrl link and submit callbackUrl via UI
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const sec = findSectionByHeading('AI 供应商管理');
      const link = sec.querySelector('a[href*="accounts.example.test"]');
      const authUrl = new URL(link.getAttribute('href'));
      const redirectUri = authUrl.searchParams.get('redirect_uri');
      if (!redirectUri) throw new Error('redirect_uri missing in authUrl');
      const callbackUrl = redirectUri + '?code=e2e-code-1&state=state-123';
      const input = sec.querySelector('input[placeholder*="回调 URL"]');
      setReactValue(input, callbackUrl);
      window.__qianduUsageFetchUrls = [];
      const originalFetch = window.fetch.bind(window);
      window.__qianduUsageOriginalFetch = originalFetch;
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (url.includes('/usage')) window.__qianduUsageFetchUrls.push(url);
        return originalFetch(input, init);
      };
      await clickEnabledButtonByText('完成登录', sec);
    })()`);

    await browser.waitFor(
      'ACP provider logged_in state',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        return !!card && card.innerText.includes('已登录');
      })()`,
      15_000,
    );

    const acpProviderId = await browser.evaluate<string>(
      `fetch('/v1/acp/providers').then((r) => r.json()).then((d) => d.providers[0].id)`,
    );
    const acpAccountsEndpoint = `/v1/acp/providers/${encodeURIComponent(acpProviderId)}/accounts`;
    const getAcpAccounts = () =>
      browser!.evaluate<{
        accounts: Array<{
          id: string;
          nickname: string | null;
          accountLabel: string | null;
          authHome: string;
          authStatus: string;
          isActive: boolean;
          usageUpdatedAt: string | null;
          usageSnapshot: unknown;
        }>;
      }>(`fetch(${JSON.stringify(acpAccountsEndpoint)}).then((r) => r.json())`);

    // Login completion auto-refreshes and persists usage in SQLite; settings mounts read persisted cache only.
    await browser.waitFor(
      'persisted account quota loaded after login with grouped remaining percentages',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        if (!card) return false;
        const text = card.innerText;
        const accountRows = Array.from(card.querySelectorAll('section[aria-label^="账号额度 "]'));
        return text.includes('账号额度') &&
          text.includes('Gemini Models') &&
          text.includes('Claude and GPT models') &&
          text.includes('5 小时剩余') &&
          text.includes('每周剩余') &&
          text.includes('82%') &&
          text.includes('45%') &&
          text.includes('60%') &&
          text.includes('100%') &&
          text.includes('满额') &&
          text.includes('刷新额度') &&
          text.includes('刷新时间：') &&
          text.includes('上次刷新时间：') &&
          !card.querySelector('section[aria-label="账号额度"]') &&
          accountRows.length === 1 &&
          Array.isArray(window.__qianduUsageFetchUrls) &&
          window.__qianduUsageFetchUrls.length === 0;
      })()`,
      15_000,
    );
    const accountsAfterLogin = await getAcpAccounts();
    const firstAccount = accountsAfterLogin.accounts[0]!;
    const firstAccountHome = join(dataDir, firstAccount.authHome);
    const spawnsAfterLogin = readUsageSpawns();
    assert(
      spawnsAfterLogin.length === 1 &&
        spawnsAfterLogin[0]?.home === firstAccountHome,
      `Expected login completion to persist exactly one usage spawn for ${firstAccountHome}, got ${JSON.stringify(spawnsAfterLogin)}`,
    );
    assert(
      firstAccount.usageSnapshot !== null &&
        firstAccount.usageUpdatedAt !== null,
      `Expected persisted usage snapshot after login completion, got ${JSON.stringify(firstAccount)}`,
    );
    const spawnCountAfterLogin = spawnsAfterLogin.length;

    // Navigating away and re-entering Settings must not spawn agy usage; persisted snapshot remains.
    await browser.evaluate(`window.location.hash = '#/';`);
    await browser.waitFor(
      'settings left for bookshelf',
      `!document.body.innerText.includes('AI 供应商管理')`,
      10_000,
    );
    await browser.evaluate(`window.location.hash = '#/settings/models';`);
    await browser.waitFor(
      're-entered settings shows persisted quotas without live refresh',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        if (!card) return false;
        const text = card.innerText;
        return text.includes('82%') &&
          text.includes('45%') &&
          text.includes('上次刷新时间：') &&
          !card.querySelector('section[aria-label="账号额度"]') &&
          !!card.querySelector('section[aria-label^="账号额度 "] button[aria-label^="刷新额度 "]') &&
          Array.isArray(window.__qianduUsageFetchUrls) &&
          !window.__qianduUsageFetchUrls.some((url) => url.includes('refresh=1'));
      })()`,
      15_000,
    );
    assert(
      readUsageSpawns().length === spawnCountAfterLogin,
      `Re-entering settings must not spawn agy usage, got ${JSON.stringify(readUsageSpawns())}`,
    );

    // Full browser reload preserves persisted quota and refresh time with zero CLI spawns.
    await browser.reload();
    await browser.waitFor(
      'settings reloaded with persisted quota and refresh time',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        if (!card) return false;
        const text = card.innerText;
        return text.includes('账号额度') &&
          text.includes('82%') &&
          text.includes('45%') &&
          text.includes('60%') &&
          text.includes('100%') &&
          text.includes('满额') &&
          text.includes('刷新时间：') &&
          text.includes('上次刷新时间：') &&
          !card.querySelector('section[aria-label="账号额度"]') &&
          !!card.querySelector('section[aria-label^="账号额度 "] button[aria-label^="刷新额度 "]');
      })()`,
      20_000,
    );
    assert(
      readUsageSpawns().length === spawnCountAfterLogin,
      `Reloading settings must not spawn agy usage, got ${JSON.stringify(readUsageSpawns())}`,
    );

    // Manual 「刷新额度」 runs exactly one live CLI query and keeps quotas rendered.
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const sec = findSectionByHeading('AI 供应商管理');
      const card = Array.from(sec.querySelectorAll('li')).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
      const quotaSection = card.querySelector('section[aria-label^="账号额度 "]');
      if (!quotaSection) throw new Error('Account quota section missing');
      clickButtonByText('刷新额度', quotaSection);
    })()`);
    await waitForNodeCondition(
      () => readUsageSpawns().length > spawnCountAfterLogin,
      15_000,
      'manual refresh usage spawn',
    );
    const spawnsAfterManualRefresh = readUsageSpawns();
    assert(
      spawnsAfterManualRefresh.length === spawnCountAfterLogin + 1 &&
        spawnsAfterManualRefresh[spawnsAfterManualRefresh.length - 1]?.home ===
          firstAccountHome,
      `Expected manual refresh to spawn once for ${firstAccountHome}, got ${JSON.stringify(spawnsAfterManualRefresh)}`,
    );
    await browser.waitFor(
      'manual refresh quota re-rendered and button re-enabled',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        const quotaSection = card?.querySelector('section[aria-label^="账号额度 "]');
        if (!quotaSection) return false;
        const refreshButton = Array.from(quotaSection.querySelectorAll('button')).find((b) => (b.textContent || '').includes('刷新额度'));
        const testButton = Array.from(card?.querySelectorAll('button') || []).find((b) => (b.textContent || '').includes('测试连接'));
        return !!refreshButton && !refreshButton.disabled &&
          !!testButton && !testButton.disabled &&
          quotaSection.innerText.includes('82%') &&
          quotaSection.innerText.includes('满额') &&
          quotaSection.innerText.includes('上次刷新时间：');
      })()`,
      15_000,
    );
    const spawnCountBeforeConnectivity = readUsageSpawns().length;

    // Click 测试连通 and verify ok + tool_call=0 + permission rejection + blocked methods
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const sec = findSectionByHeading('AI 供应商管理');
      const card = Array.from(sec.querySelectorAll('li')).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
      clickButtonByText('测试连接', card);
    })()`);

    await browser.waitFor(
      'ACP connectivity test passed with tool_call=0 and guardrail counts',
      `(() => {
        ${DOM_HELPERS_JS}
        const sec = findSectionByHeading('AI 供应商管理');
        const card = Array.from(sec?.querySelectorAll('li') || []).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
        const refreshModelsButton = card
          ? Array.from(card.querySelectorAll('button')).find((b) => (b.textContent || '').includes('刷新模型'))
          : null;
        return !!sec &&
          !!refreshModelsButton &&
          !refreshModelsButton.disabled &&
          sec.innerText.includes('ACP 连通成功') &&
          sec.innerText.includes('tool_call=0') &&
          sec.innerText.includes('已拒绝权限请求 1') &&
          sec.innerText.includes('已拦截方法 2');
      })()`,
      15_000,
    );
    assert(
      readUsageSpawns().length === spawnCountBeforeConnectivity,
      `Connectivity test must not spawn agy usage, got ${JSON.stringify(readUsageSpawns())}`,
    );

    // Click 刷新模型 and verify decoupled reasoningLevels in synced catalog models!
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const sec = findSectionByHeading('AI 供应商管理');
      const card = Array.from(sec.querySelectorAll('li')).find((el) => (el.textContent || '').includes('Mock Agy ACP'));
      clickButtonByText('刷新模型', card);
    })()`);

    await browser.waitFor(
      'ACP models refreshed with configOptions decoupling',
      `document.body.innerText.includes('configOptions 解耦')`,
      15_000,
    );

    const acpModels = await browser.evaluate<
      Array<{
        modelId: string;
        providerKind: string;
        capabilitySource: string;
        enabled: boolean;
        tier: string;
        contextWindow: number;
        maxOutput: number;
        inputModalities: string[];
        reasoningLevels: string[];
      }>
    >(
      `fetch('/v1/models').then((r) => r.json()).then((d) => d.models.filter((m) => m.providerKind === 'acp'))`,
    );
    assert(
      acpModels.length >= 8,
      `Expected >= 8 synced ACP models, got ${acpModels.length}`,
    );
    const acpByModelId = (modelId: string) =>
      acpModels.find((m) => m.modelId === modelId);
    const matchedAcpModels = acpModels.filter(
      (m) => m.modelId !== 'agy-unknown-experimental-model',
    );
    assert(
      matchedAcpModels.every(
        (m) =>
          m.capabilitySource === 'synced' &&
          m.enabled === true &&
          m.contextWindow > 0 &&
          m.maxOutput > 0 &&
          m.inputModalities.includes('image') &&
          m.reasoningLevels.includes('high'),
      ),
      `Expected matched AGY models to be synced, enabled, multimodal, and keep decoupled reasoningLevels, got ${JSON.stringify(acpModels)}`,
    );
    const neon = acpByModelId('gemini-4-neon');
    assert(
      neon &&
        neon.tier === 'deep' &&
        neon.contextWindow === 2_097_152 &&
        neon.maxOutput === 131_072,
      `Expected gemini-4-neon to be deep with hot-updated capability dimensions, got ${JSON.stringify(neon)}`,
    );
    const helium = acpByModelId('gemini-helium');
    assert(
      helium && helium.tier === 'fast',
      `Expected gemini-helium to be inferred as fast tier, got ${JSON.stringify(helium)}`,
    );
    const carbon = acpByModelId('gemini-4-carbon');
    assert(
      carbon && carbon.tier === 'standard' && carbon.maxOutput === 32_768,
      `Expected gemini-4-carbon to be inferred as standard with matched maxOutput, got ${JSON.stringify(carbon)}`,
    );
    const unknownAcpModel = acpByModelId('agy-unknown-experimental-model');
    assert(
      unknownAcpModel &&
        unknownAcpModel.capabilitySource === 'default' &&
        unknownAcpModel.enabled === false &&
        unknownAcpModel.inputModalities.length === 1 &&
        unknownAcpModel.inputModalities[0] === 'text',
      `Expected unknown AGY model to stay conservative 'default' and disabled, got ${JSON.stringify(unknownAcpModel)}`,
    );
    browser.assertZeroErrors('Scenario 3');
    console.info(
      '[STEP 3/9] ACP Provider + Login + Pure-Chat Guardrail (tool_call=0) + Decoupled Models — PASS',
    );

    const originalAcp = await browser.evaluate<{
      id: string;
      displayName: string;
    }>(`fetch('/v1/acp/providers').then(r=>r.json()).then(d=>d.providers[0])`);
    await openProviderForm(browser, 'ACP');
    await browser.waitFor(
      'single AGY guidance directs to account pool',
      `(() => {
        ${DOM_HELPERS_JS}
        const section = findSectionByHeading('ACP 本地子进程托管接入点');
        return !!section &&
          section.innerText.includes('系统仅支持一个逻辑 AGY 接入点') &&
          section.innerText.includes('AGY 账号池') &&
          !section.innerText.includes('保存 ACP 配置');
      })()`,
      5000,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const section = findSectionByHeading('ACP 本地子进程托管接入点');
      clickButtonByText('知道了', section);
    })()`);
    await browser.waitFor(
      'single AGY guidance dismissed',
      `!document.body.innerText.includes('系统仅支持一个逻辑 AGY 接入点')`,
    );

    // Add, OAuth-login, and switch a second account inside the AGY card account pool.
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const card = Array.from(document.querySelectorAll('li')).find((el) =>
        el.querySelector('[aria-label="管理模型 Mock Agy ACP"]'),
      );
      const pool = card?.querySelector('section[aria-label="AGY 账号池"]');
      if (!pool) throw new Error('AGY account pool missing');
      clickButtonByText('添加 AGY 账号', pool);
    })()`);
    await browser.waitFor(
      'add AGY account form',
      `!!document.querySelector('form[aria-label="添加 AGY 账号表单"]')`,
    );
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const form = document.querySelector('form[aria-label="添加 AGY 账号表单"]');
      if (!form) throw new Error('AGY account form missing');
      setReactValue(findInputByLabelText('备注名（可选）', form), 'Second Mock Account');
      await clickEnabledButtonByText('添加账号', form);
    })()`);
    await browser.waitFor(
      'second AGY account added',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        return !!pool && Array.from(pool.querySelectorAll('li')).some((li) =>
          (li.innerText || '').includes('Second Mock Account'),
        );
      })()`,
      5000,
    );
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const pool = document.querySelector('section[aria-label="AGY 账号池"]');
      const row = Array.from(pool.querySelectorAll('li')).find((li) =>
        (li.innerText || '').includes('Second Mock Account'),
      );
      if (!row) throw new Error('Second account row missing');
      await clickEnabledButtonByText('OAuth 登录', row);
    })()`);
    await browser.waitFor(
      'second account authUrl rendered',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        return !!pool && !!pool.querySelector('a[href*="accounts.example.test"]');
      })()`,
      15_000,
    );
    await browser.evaluate(`(async () => {
      ${DOM_HELPERS_JS}
      const pool = document.querySelector('section[aria-label="AGY 账号池"]');
      const row = Array.from(pool.querySelectorAll('li')).find((li) =>
        (li.innerText || '').includes('Second Mock Account'),
      );
      if (!row) throw new Error('Second account row missing');
      const link = row.querySelector('a[href*="accounts.example.test"]');
      const authUrl = new URL(link.getAttribute('href'));
      const redirectUri = authUrl.searchParams.get('redirect_uri');
      if (!redirectUri) throw new Error('redirect_uri missing in account authUrl');
      const callbackUrl = redirectUri + '?code=e2e-account-2&state=state-123';
      const input = row.querySelector('input[placeholder*="回调 URL"]');
      setReactValue(input, callbackUrl);
      await clickEnabledButtonByText('完成登录', row);
    })()`);
    await browser.waitFor(
      'second AGY account logged in',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        const row = Array.from(pool?.querySelectorAll('li') || []).find((li) =>
          (li.innerText || '').includes('Second Mock Account'),
        );
        return !!row && row.innerText.includes('已登录');
      })()`,
      15_000,
    );
    await browser.waitFor(
      'second AGY account persisted quota rendered',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        const row = Array.from(pool?.querySelectorAll('li') || []).find((li) =>
          (li.innerText || '').includes('Second Mock Account'),
        );
        if (!row) return false;
        const quota = row.querySelector('section[aria-label^="账号额度 "]');
        return !!quota &&
          quota.innerText.includes('5 小时剩余') &&
          quota.innerText.includes('每周剩余') &&
          quota.innerText.includes('上次刷新时间：') &&
          !!row.querySelector('button[aria-label="刷新额度 Second Mock Account"]');
      })()`,
      15_000,
    );
    const secondAccount = (await getAcpAccounts()).accounts.find(
      (account) => account.nickname === 'Second Mock Account',
    )!;
    assert(secondAccount, 'Expected second AGY account in account list');
    const secondAccountHome = join(dataDir, secondAccount.authHome);
    const firstUpdatedBeforeBackupRefresh = (
      await getAcpAccounts()
    ).accounts.find(
      (account) => account.id === firstAccount.id,
    )!.usageUpdatedAt;

    // Manual refresh on the inactive logged-in backup spawns only its own HOME and preserves other accounts.
    const spawnCountBeforeBackupRefresh = readUsageSpawns().length;
    await browser.evaluate(`(() => {
      const pool = document.querySelector('section[aria-label="AGY 账号池"]');
      const row = Array.from(pool.querySelectorAll('li')).find((li) =>
        (li.innerText || '').includes('Second Mock Account'),
      );
      const button = row.querySelector('button[aria-label="刷新额度 Second Mock Account"]');
      if (!button) throw new Error('Backup usage refresh button missing');
      button.click();
    })()`);
    await waitForNodeCondition(
      () => readUsageSpawns().length > spawnCountBeforeBackupRefresh,
      15_000,
      'backup manual refresh usage spawn',
    );
    const spawnsAfterBackupRefresh = readUsageSpawns();
    assert(
      spawnsAfterBackupRefresh.length === spawnCountBeforeBackupRefresh + 1 &&
        spawnsAfterBackupRefresh[spawnsAfterBackupRefresh.length - 1]?.home ===
          secondAccountHome,
      `Expected backup manual refresh to spawn once for ${secondAccountHome}, got ${JSON.stringify(spawnsAfterBackupRefresh)}`,
    );
    const accountsAfterBackupRefresh = (await getAcpAccounts()).accounts;
    const refreshedBackup = accountsAfterBackupRefresh.find(
      (account) => account.id === secondAccount.id,
    )!;
    assert(
      refreshedBackup.usageSnapshot !== null &&
        refreshedBackup.usageUpdatedAt !== null,
      `Expected backup manual refresh to persist snapshot, got ${JSON.stringify(refreshedBackup)}`,
    );
    assert(
      accountsAfterBackupRefresh.find(
        (account) => account.id === firstAccount.id,
      )!.usageUpdatedAt === firstUpdatedBeforeBackupRefresh,
      'Backup manual refresh must not alter the other account persisted timestamp',
    );
    await browser.waitFor(
      'backup manual refresh re-rendered quota and re-enabled button',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        const row = Array.from(pool?.querySelectorAll('li') || []).find((li) =>
          (li.innerText || '').includes('Second Mock Account'),
        );
        const quota = row?.querySelector('section[aria-label^="账号额度 "]');
        const button = row?.querySelector('button[aria-label="刷新额度 Second Mock Account"]');
        return !!quota && !!button && !button.disabled &&
          quota.innerText.includes('5 小时剩余') &&
          quota.innerText.includes('上次刷新时间：') &&
          quota.innerText.includes('刷新时间：');
      })()`,
      15_000,
    );

    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const pool = document.querySelector('section[aria-label="AGY 账号池"]');
      const row = Array.from(pool.querySelectorAll('li')).find((li) =>
        (li.innerText || '').includes('Second Mock Account'),
      );
      if (!row) throw new Error('Second account row missing');
      clickButtonByText('设为当前使用', row);
    })()`);
    await browser.waitFor(
      'second AGY account switched active',
      `(() => {
        const pool = document.querySelector('section[aria-label="AGY 账号池"]');
        const row = Array.from(pool?.querySelectorAll('li') || []).find((li) =>
          (li.innerText || '').includes('Second Mock Account'),
        );
        return !!row && Array.from(row.querySelectorAll('span')).some((span) =>
          (span.textContent || '').trim() === '当前使用',
        );
      })()`,
      15_000,
    );
    const acpAccountState = await browser.evaluate<{
      providers: Array<{ id: string; displayName: string; authStatus: string }>;
      accounts: Array<{
        id: string;
        nickname: string | null;
        accountLabel: string | null;
        authStatus: string;
        isActive: boolean;
        isManagedAuthHome: boolean;
      }>;
    }>(`(async () => {
      const providers = await fetch('/v1/acp/providers').then((r) => r.json());
      const accounts = await fetch('/v1/acp/providers/${originalAcp.id}/accounts').then((r) => r.json());
      return { providers: providers.providers, accounts: accounts.accounts };
    })()`);
    assert(
      acpAccountState.providers.length === 1 &&
        acpAccountState.providers[0]?.id === originalAcp.id &&
        acpAccountState.providers[0]?.displayName === originalAcp.displayName &&
        acpAccountState.providers[0]?.authStatus === 'logged_in',
      `single AGY provider preserved while accounts switch, got ${JSON.stringify(acpAccountState.providers)}`,
    );
    assert(
      acpAccountState.accounts.length === 2,
      `expected two AGY accounts, got ${JSON.stringify(acpAccountState.accounts)}`,
    );
    const activePoolAccount = acpAccountState.accounts.find((a) => a.isActive);
    assert(
      activePoolAccount?.nickname === 'Second Mock Account' &&
        activePoolAccount.isManagedAuthHome === true &&
        activePoolAccount.authStatus === 'logged_in' &&
        /^oauth-user\+[0-9a-f]{6}@example\.test$/.test(
          activePoolAccount.accountLabel ?? '',
        ),
      `expected switched active isolated account with CLI label, got ${JSON.stringify(activePoolAccount)}`,
    );
    assert(
      acpAccountState.accounts
        .filter((a) => !a.isActive)
        .every((a) => a.authStatus === 'logged_in'),
      'original account remains logged_in while inactive',
    );

    // Delete the active second account through the Radix confirmation dialog and fall back.
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const pool = document.querySelector('section[aria-label="AGY 账号池"]');
      const row = Array.from(pool.querySelectorAll('li')).find((li) =>
        (li.innerText || '').includes('Second Mock Account'),
      );
      if (!row) throw new Error('Second account row missing');
      clickButtonByText('删除', row);
    })()`);
    await browser.waitFor(
      'Radix delete AGY account dialog',
      `!!document.querySelector('[role="dialog"]') && document.body.innerText.includes('删除 AGY 账号')`,
      5000,
    );
    await browser.evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const confirm = Array.from(dialog.querySelectorAll('button')).find((button) =>
        (button.innerText || '').includes('确认删除'),
      );
      if (!confirm) throw new Error('Confirm delete button missing');
      confirm.click();
    })()`);
    await browser.waitFor(
      'second AGY account deleted and original active again',
      `fetch('/v1/acp/providers/${originalAcp.id}/accounts').then((r) => r.json()).then((d) =>
        d.accounts.length === 1 && d.accounts[0].isActive && d.accounts[0].authStatus === 'logged_in',
      )`,
      10_000,
    );

    await expandProvider(browser, 'Mock Agy ACP');
    await browser.waitFor(
      'ACP models displayed inside their provider',
      `document.querySelector('[aria-label="Mock Agy ACP 的模型"] li')`,
    );
    await expandProvider(browser, 'Loopback OpenAI Stub');
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="Loopback OpenAI Stub 的模型"]');
      clickButtonByText('+ 添加模型', cat);
    })()`);
    await browser.waitFor(
      'top add-model form expanded',
      `!!document.querySelector('[aria-label="添加模型 Loopback OpenAI Stub"]')`,
    );
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const cat = document.querySelector('[aria-label="添加模型 Loopback OpenAI Stub"]');
      setReactValue(findInputByLabelText('Model ID',cat),'second-test-model');
      clickButtonByText('添加模型',cat);
    })()`);
    await browser.waitFor(
      'second HTTP model added',
      `document.querySelector('[aria-label="上移 second-test-model"]:enabled')`,
    );
    const idsBefore = await browser.evaluate<string[]>(
      `fetch('/v1/models').then(r=>r.json()).then(d=>d.models.map(m=>m.id))`,
    );
    await browser.evaluate(
      `document.querySelector('[aria-label="上移 second-test-model"]').click()`,
    );
    await browser.waitFor(
      'model order persisted',
      `fetch('/v1/models').then(r=>r.json()).then(d=>d.models.filter(m=>m.providerDisplayName==='Loopback OpenAI Stub')[0]?.modelId==='second-test-model')`,
    );
    const idsAfter = await browser.evaluate<string[]>(
      `fetch('/v1/models').then(r=>r.json()).then(d=>d.models.map(m=>m.id))`,
    );
    const first = idsBefore.findIndex((id) => id.endsWith('/e2e-chat-model'));
    const second = idsBefore.findIndex((id) =>
      id.endsWith('/second-test-model'),
    );
    const expectedOrder = [...idsBefore];
    [expectedOrder[first], expectedOrder[second]] = [
      expectedOrder[second]!,
      expectedOrder[first]!,
    ];
    assert(
      JSON.stringify(idsAfter) === JSON.stringify(expectedOrder),
      'only the two HTTP models change position',
    );
    await browser.evaluate(
      `document.querySelector('[aria-label="删除模型 second-test-model"]').click()`,
    );
    await browser.waitFor(
      'temporary model deleted',
      `!document.querySelector('[aria-label="删除模型 second-test-model"]')`,
    );

    // =========================================================================
    // SCENARIO 4: Native PDF Upload, SSE Parse & Printed-Page Reading
    // =========================================================================
    const nativePdfBytes = buildE2eNativePdf();
    const nativeBookId = await uploadPdfViaWizard(
      browser,
      baseUrl,
      nativePdfBytes,
      'deep-reading-guide.pdf',
      'Deep Reading Field Guide',
    );

    // Open Zen Reader and measure open latency < 3000ms
    const openStart = Date.now();
    await browser.evaluate(
      `window.location.hash = ${JSON.stringify(`#/books/${nativeBookId}/read`)};`,
    );
    await browser.waitFor(
      'Zen Reader rendered page 1 with printed label i and textLayer spans',
      `(() => {
        const p1 = document.querySelector('article[data-physical-page="1"]');
        const p2 = document.querySelector('article[data-physical-page="2"]');
        return !!p1 && p1.getAttribute('data-printed-page') === 'i' &&
          (p1.querySelectorAll('.textLayer span').length > 0) &&
          !!p2 && p2.getAttribute('data-printed-page') === '1' &&
          (p2.querySelectorAll('.textLayer span').length > 0);
      })()`,
      15_000,
    );
    const openElapsedMs = Date.now() - openStart;
    assert(
      openElapsedMs < 3_000,
      `Zen Reader open took ${openElapsedMs}ms (must be < 3000ms)`,
    );

    // Verify printed page jump: input '1' -> lands on physical page 2!
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const input = document.querySelector('input[aria-label="输入印刷页码跳转"]');
      if (!input) throw new Error('Printed page jump input missing');
      setReactValue(input, '1');
      input.form.requestSubmit();
    })()`);

    await browser.waitFor(
      'printed page jump to printed page 1 (physical page 2)',
      `(() => {
        const form = document.querySelector('input[aria-label="输入印刷页码跳转"]')?.form;
        return !!form && (form.getAttribute('title') || '').includes('印刷页 1 · 物理页 2');
      })()`,
      10_000,
    );
    browser.assertZeroErrors('Scenario 4');
    console.info(
      `[STEP 4/9] Native PDF Upload, SSE Parse & Printed-Page Navigation (open ${openElapsedMs}ms < 3000ms) — PASS`,
    );

    // =========================================================================
    // SCENARIO 5: Scanned PDF Upload + PaddleOCR Word-Box OCR Layer
    // =========================================================================
    // First verify AI Assistant tab shows only compact OCR summary card (not full form).
    await browser.evaluate(`window.location.hash = '#/settings/models';`);
    await browser.waitFor(
      'ModelSettingsPanel shows compact OCR summary card linking to #/settings/ocr',
      `document.body.innerText.includes('前往 OCR 设置') && !document.body.innerText.includes('OCR 扫描识别配置')`,
    );

    await browser.evaluate(`window.location.hash = '#/settings/ocr';`);
    await browser.waitFor(
      'OcrSettingsPanel rendered',
      `document.body.innerText.includes('OCR 扫描识别配置')`,
    );

    // Configure OCR in OcrSettingsPanel pointing to loopback PaddleOCR stub
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const ocrHeader = Array.from(document.querySelectorAll('h2')).find((h) => (h.textContent || '').includes('OCR 扫描识别配置'));
      const ocrRoot = ocrHeader?.closest('div.space-y-5');
      if (!ocrRoot) throw new Error('OcrSettingsPanel root not found');
      if (!ocrRoot.querySelector('a[href="https://aistudio.baidu.com/paddleocr"]')) throw new Error('Missing OCR key link');
      if (!ocrRoot.querySelector('option[value="PaddleOCR-VL-1.8"]') || ocrRoot.querySelector('option[value="PaddleOCR-VL-1.6"]')) throw new Error('Unexpected OCR model options');
      setReactValue(findInputByLabelText('PaddleOCR 服务地址', ocrRoot), ${JSON.stringify(ocrStub.baseUrl)});
      const keyInput = ocrRoot.querySelector('input[type="password"]');
      setReactValue(keyInput, ${JSON.stringify(OCR_API_KEY)});
      clickButtonByText('保存设置', ocrRoot);
    })()`);

    await browser.waitFor(
      'OCR settings saved',
      `document.body.innerText.includes('OCR 配置已保存并立即生效')`,
      10_000,
    );

    // Also verify OCR connectivity test button succeeds
    await browser.evaluate(`(() => {
      ${DOM_HELPERS_JS}
      const ocrHeader = Array.from(document.querySelectorAll('h2')).find((h) => (h.textContent || '').includes('OCR 扫描识别配置'));
      const ocrRoot = ocrHeader?.closest('div.space-y-5');
      clickButtonByText('连通性测试', ocrRoot);
    })()`);

    await browser.waitFor(
      'OCR connection test passed',
      `document.body.innerText.includes('连通性测试通过')`,
      15_000,
    );

    // Upload 1-page scanned PDF via wizard
    const scannedPdfBytes = buildE2eScannedPdf();
    const scannedBookId = await uploadPdfViaWizard(
      browser,
      baseUrl,
      scannedPdfBytes,
      'scanned-archive.pdf',
      'Scanned Archive Folio',
    );

    // Wait for automatic (or trigger if needed) OCR word-box layer to populate
    await browser.waitFor(
      'OCR word-box layer populated with isolated clean native layer',
      `(async () => {
        const [ocrRes, nativeRes] = await Promise.all([
          fetch(${JSON.stringify(`/v1/books/${encodeURIComponent(scannedBookId)}/pages?layer=ocr`)}),
          fetch(${JSON.stringify(`/v1/books/${encodeURIComponent(scannedBookId)}/pages?layer=native`)}),
        ]);
        if (!ocrRes.ok || !nativeRes.ok) return false;
        const ocrData = await ocrRes.json();
        const nativeData = await nativeRes.json();
        const p1Ocr = ocrData.pages[0];
        const p1Native = nativeData.pages[0];
        return !!p1Ocr && Array.isArray(p1Ocr.wordBoxes) && p1Ocr.wordBoxes.length >= 4 &&
          !!p1Native && p1Native.hasNativeText === false && p1Native.canonicalText.trim().length === 0;
      })()`,
      25_000,
    );

    // Open scanned book in Zen Reader and confirm [data-ocr-text-layer="true"] renders selectable word boxes!
    await browser.evaluate(
      `window.location.hash = ${JSON.stringify(`#/books/${scannedBookId}/read`)};`,
    );
    await browser.waitFor(
      'Zen Reader renders [data-ocr-text-layer="true"] with selectable word boxes',
      `(() => {
        const layer = document.querySelector('[data-ocr-text-layer="true"]');
        return !!layer && layer.querySelectorAll('span[data-ocr-start]').length >= 4 &&
          (layer.textContent || '').includes('Scanned') && (layer.textContent || '').includes('manuscript');
      })()`,
      15_000,
    );
    assert(
      ocrStub.getAssertionErrors().length === 0,
      `PaddleOCR stub payload assertions failed: ${ocrStub.getAssertionErrors().join('; ')}`,
    );
    assert(
      ocrStub.getVerifiedWordBoxJobCount() >= 2,
      `Expected >= 2 verified PP-OCRv6 returnWordBox=true jobs on PaddleOCR stub, got ${ocrStub.getVerifiedWordBoxJobCount()}`,
    );
    browser.assertZeroErrors('Scenario 5');
    console.info(
      '[STEP 5/9] Scanned PDF + PaddleOCR Word-Box Layer Isolation & Render — PASS',
    );

    // =========================================================================
    // SCENARIO 6: Highlight (0 LLM calls), Annotation, Dual Tracks, Cross-Page Split & 5s Undo
    // =========================================================================
    await browser.evaluate(
      `window.location.hash = ${JSON.stringify(`#/books/${nativeBookId}/read`)};`,
    );
    await browser.waitFor(
      'Native book reader ready on page 2 with printed labels and textLayer spans',
      `(() => {
        const p2 = document.querySelector('article[data-physical-page="2"][data-printed-page="1"] .textLayer');
        const p3 = document.querySelector('article[data-physical-page="3"][data-printed-page="2"] .textLayer');
        return !!p2 && p2.querySelectorAll('span').length > 0 && !!p3 && p3.querySelectorAll('span').length > 0;
      })()`,
      15_000,
    );

    const llmCallsBeforeHighlight = llmStub.getChatRequestCount();

    // Scroll page 2 into view first so scroll events settle before selection capture.
    await browser.evaluate(`(async () => {
      const p2 = document.querySelector('article[data-physical-page="2"]');
      const spans = Array.from(p2.querySelectorAll('.textLayer span')).filter((s) => (s.textContent || '').includes('Careful readers'));
      if (spans.length === 0) throw new Error('Target span on page 2 not found');
      const span = spans[0];
      span.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 120));
      const textNode = span.firstChild;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(textNode.textContent.length, 32));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      span.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    })()`);

    await browser.waitFor(
      'floating selection toolbar visible',
      `!!document.querySelector('[data-reader-toolbar="true"] [data-toolbar-action="highlight"]')`,
      10_000,
    );

    // Click 「划线」
    await browser.evaluate(
      `document.querySelector('[data-reader-toolbar="true"] [data-toolbar-action="highlight"]').click()`,
    );

    await browser.waitFor(
      'monochrome highlight rendered on page 2',
      `document.querySelectorAll('article[data-physical-page="2"] [data-highlight-note-id]').length >= 1`,
      10_000,
    );

    // Strictly assert ZERO LLM calls were triggered by highlighting!
    const llmCallsAfterHighlight = llmStub.getChatRequestCount();
    assert(
      llmCallsAfterHighlight === llmCallsBeforeHighlight,
      `Highlight must trigger 0 LLM calls (before=${llmCallsBeforeHighlight}, after=${llmCallsAfterHighlight})`,
    );

    // Click the highlight to open the sidebar!
    const hlPoint = await browser.evaluate<{ x: number; y: number }>(`(() => {
      const el = document.querySelector('article[data-physical-page="2"] [data-highlight-note-id]');
      if (!el) throw new Error('Highlight rect missing');
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await browser.clickPoint(hlPoint.x, hlPoint.y);

    await browser.waitFor(
      'ReaderSidebar opened with note card editor',
      `!!document.querySelector('aside[aria-label="阅读侧栏"] textarea[data-note-editor]')`,
      10_000,
    );

    // Type inline annotation and wait for auto-save + inner right-margin track tick
    const annotationText =
      'Key structural insight about durable mental models.';
    const firstNoteId = await browser.evaluate<string>(`(() => {
      ${DOM_HELPERS_JS}
      const ta = document.querySelector('aside[aria-label="阅读侧栏"] textarea[data-note-editor]');
      if (!ta) throw new Error('Note textarea missing');
      const noteId = ta.getAttribute('data-note-editor');
      setReactValue(ta, ${JSON.stringify(annotationText)});
      ta.blur();
      return noteId;
    })()`);

    await browser.waitFor(
      'inner right-margin track displays tick while outer track stays separate',
      `(() => {
        const p2 = document.querySelector('article[data-physical-page="2"]');
        const inner = p2?.querySelector('[data-margin-track="inner"]');
        const outer = p2?.querySelector('[data-margin-track="outer"]');
        return !!inner && inner.querySelectorAll('[data-margin-tick]').length >= 1 &&
          !!outer && outer.children.length === 0;
      })()`,
      10_000,
    );

    // Close sidebar before testing cross-page selection (fail explicitly if close button is missing)
    await browser.evaluate(`(() => {
      const closeBtn = document.querySelector('aside[aria-label="阅读侧栏"] button[aria-label="关闭阅读侧栏"]');
      if (!closeBtn) throw new Error('Sidebar close button missing before cross-page selection');
      closeBtn.click();
    })()`);

    // Trigger cross-page selection across pages 2 & 3 -> click 划线 -> verify split creates 2 notes with split toast!
    await browser.evaluate(`(() => {
      const p2Span = Array.from(document.querySelectorAll('article[data-physical-page="2"] .textLayer span'))
        .find((s) => (s.textContent || '').includes('Second paragraph'));
      const p3Span = Array.from(document.querySelectorAll('article[data-physical-page="3"] .textLayer span'))
        .find((s) => (s.textContent || '').includes('Third physical page'));
      if (!p2Span || !p3Span) throw new Error('Cross-page target spans missing');
      const range = document.createRange();
      range.setStart(p2Span.firstChild, 0);
      range.setEnd(p3Span.firstChild, Math.min(p3Span.firstChild.textContent.length, 28));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      p3Span.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    })()`);

    await browser.waitFor(
      'floating toolbar visible for cross-page selection',
      `!!document.querySelector('[data-reader-toolbar="true"] [data-toolbar-action="highlight"]')`,
      10_000,
    );
    await browser.evaluate(
      `document.querySelector('[data-reader-toolbar="true"] [data-toolbar-action="highlight"]').click()`,
    );

    await browser.waitFor(
      'cross-page split toast and 3 total notes persisted',
      `(async () => {
        const toast = document.querySelector('[data-reader-toast="true"]');
        if (!toast || !(toast.textContent || '').includes('拆分为')) return false;
        const res = await fetch(${JSON.stringify(`/v1/books/${encodeURIComponent(nativeBookId)}/notes`)});
        const data = await res.json();
        return data.notes.length === 3;
      })()`,
      10_000,
    );

    // Open sidebar -> delete the annotation -> verify NoteDeleteDialog displays preview -> confirm -> click 撤销 in 5s undo toast!
    await browser.evaluate(`(() => {
      const openBtn = document.querySelector('button[aria-label="展开阅读侧栏"]');
      if (!openBtn) throw new Error('Sidebar open button missing before delete test');
      openBtn.click();
    })()`);
    await browser.waitFor(
      'sidebar reopened with annotation card',
      `!!document.querySelector(${JSON.stringify(`[data-delete-note="${firstNoteId}"]`)})`,
    );
    await browser.evaluate(
      `document.querySelector(${JSON.stringify(`[data-delete-note="${firstNoteId}"]`)}).click()`,
    );

    await browser.waitFor(
      'NoteDeleteDialog displays annotation text preview',
      `(() => {
        const dlg = document.querySelector('[data-note-delete-dialog="true"]');
        const preview = dlg?.querySelector('[data-delete-preview="true"]');
        return !!preview && (preview.textContent || '').includes(${JSON.stringify(annotationText)});
      })()`,
      10_000,
    );

    await browser.evaluate(
      `document.querySelector('[data-confirm-delete-note="true"]').click()`,
    );

    await browser.waitFor(
      '5-second undo toast appeared after annotation delete',
      `!!document.querySelector('[data-reader-toast="true"] [data-undo-delete="true"]')`,
      10_000,
    );

    // Click 「撤销」 to restore the annotation!
    await browser.evaluate(
      `document.querySelector('[data-undo-delete="true"]').click()`,
    );

    await browser.waitFor(
      'annotation restored in sidebar after undo',
      `(() => {
        const ta = document.querySelector(${JSON.stringify(`textarea[data-note-editor="${firstNoteId}"]`)});
        return !!ta && ta.value === ${JSON.stringify(annotationText)};
      })()`,
      10_000,
    );
    browser.assertZeroErrors('Scenario 6');
    console.info(
      '[STEP 6/9] Highlight (0 LLM calls), Inline Annotation, Dual Margin Tracks, Cross-Page Split & 5s Undo — PASS',
    );

    // =========================================================================
    // SCENARIO 7: Text-Layer Rebuild -> needs_reanchor Dashed Placeholder & Manual Rebind
    // =========================================================================
    const db = server.getDatabase()?.db;
    assert(db, 'Expected active SQLite database handle');

    // Mutate book_pages.canonical_text for page 2 so the first note's quote cannot relocate automatically,
    // while keeping "Second paragraph..." intact or replacing only the first line so rebind can pick a valid span!
    const currentP2 = db
      .prepare(
        `SELECT canonical_text FROM book_pages WHERE book_id = ? AND physical_page = 2 AND layer_type = 'native'`,
      )
      .get(nativeBookId) as { canonical_text: string } | undefined;
    assert(currentP2, 'Expected native page 2 row in SQLite');
    const mutatedP2 = currentP2.canonical_text.replace(
      /Careful readers build durable mental models by tracing every argument\./i,
      'Completely rewritten manuscript sentence after text layer rebuild.',
    );
    assert(
      mutatedP2 !== currentP2.canonical_text,
      'Expected page 2 canonical_text replacement to mutate text',
    );
    db.prepare(
      `UPDATE book_pages SET canonical_text = ?, char_count = ? WHERE book_id = ? AND physical_page = 2 AND layer_type = 'native'`,
    ).run(mutatedP2, mutatedP2.length, nativeBookId);

    // Reload Zen Reader -> verify NO solid highlight at stale offset for firstNoteId and dashed placeholder renders!
    await browser.reload();
    await browser.waitFor(
      'dashed placeholder rendered for needs_reanchor note with exact title',
      `(() => {
        const placeholder = document.querySelector(${JSON.stringify(`[data-reanchor-placeholder="${firstNoteId}"]`)});
        const staleHighlight = document.querySelector(${JSON.stringify(`[data-highlight-note-id="${firstNoteId}"]`)});
        return !!placeholder &&
          placeholder.getAttribute('title') === '原文可能已变化，点击查看' &&
          staleHighlight === null;
      })()`,
      15_000,
    );

    // Click dashed placeholder -> sidebar opens -> click 「重新绑定到选区」
    await browser.evaluate(
      `document.querySelector(${JSON.stringify(`[data-reanchor-placeholder="${firstNoteId}"]`)}).click()`,
    );
    await browser.waitFor(
      'rebind button visible in sidebar',
      `!!document.querySelector(${JSON.stringify(`[data-start-rebind="${firstNoteId}"]`)})`,
      10_000,
    );
    await browser.evaluate(
      `document.querySelector(${JSON.stringify(`[data-start-rebind="${firstNoteId}"]`)}).click()`,
    );

    await browser.waitFor(
      'reader entered rebind mode',
      `document.querySelector('.qiandu-zen-workbench')?.getAttribute('data-rebind-mode') === 'true'`,
      10_000,
    );

    // Select valid text on page 2 ("Second paragraph on printed page one" which is still in mutated canonical_text!)
    await browser.evaluate(`(async () => {
      const p2 = document.querySelector('article[data-physical-page="2"]');
      const span = Array.from(p2.querySelectorAll('.textLayer span')).find((s) => (s.textContent || '').includes('Second paragraph'));
      if (!span) throw new Error('Rebind target span on page 2 not found');
      span.scrollIntoView({ block: 'center' });
      await new Promise((r) => setTimeout(r, 120));
      const textNode = span.firstChild;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(textNode.textContent.length, 30));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      span.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    })()`);

    await browser.waitFor(
      'confirm rebind button visible in selection toolbar',
      `!!document.querySelector('[data-confirm-rebind="true"]')`,
      10_000,
    );

    await browser.evaluate(
      `document.querySelector('[data-confirm-rebind="true"]').click()`,
    );

    await browser.waitFor(
      'rebound note returned to anchorStatus=anchored and dashed placeholder disappeared',
      `(async () => {
        const placeholder = document.querySelector(${JSON.stringify(`[data-reanchor-placeholder="${firstNoteId}"]`)});
        if (placeholder !== null) return false;
        const res = await fetch(${JSON.stringify(`/v1/notes/${encodeURIComponent(firstNoteId)}`)});
        if (!res.ok) return false;
        const data = await res.json();
        return data.note.anchorStatus === 'anchored';
      })()`,
      15_000,
    );
    browser.assertZeroErrors('Scenario 7');
    console.info(
      '[STEP 7/9] Text-Layer Rebuild -> needs_reanchor Dashed Placeholder & Manual Rebind — PASS',
    );

    // =========================================================================
    // SCENARIO 8: Offline IndexedDB Text-First Read-Only Viewing
    // =========================================================================
    // Ensure page 2 (current) is cached in IndexedDB while page 3 remains uncached (never visited as currentPage).
    await browser.waitFor(
      'IndexedDB offline cache populated with visited pages and notes',
      `(async () => {
        const req = indexedDB.open('qiandu_offline_readonly_v1');
        const idb = await new Promise((res, rej) => {
          req.onsuccess = () => res(req.result);
          req.onerror = () => rej(req.error);
        });
        if (!idb.objectStoreNames.contains('pages') || !idb.objectStoreNames.contains('notes')) {
          idb.close();
          return false;
        }
        const countStore = (name) => new Promise((res, rej) => {
          const tx = idb.transaction(name, 'readonly');
          const r = tx.objectStore(name).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const pages = await countStore('pages');
        const notes = await countStore('notes');
        idb.close();
        const bookPages = pages.filter((p) => p.bookId === ${JSON.stringify(nativeBookId)});
        const bookNotes = notes.filter((n) => n.bookId === ${JSON.stringify(nativeBookId)});
        return bookPages.some((p) => p.physicalPage === 2) && bookNotes.length >= 1;
      })()`,
      10_000,
    );

    // Emulate offline network via CDP!
    await browser.setOffline(true);

    // Remount the reader route while offline (navigating via SPA hash avoids ERR_INTERNET_DISCONNECTED on document HTML fetch while forcing a fresh offline reader load from IndexedDB!)
    await browser.evaluate(`window.location.hash = '#/';`);
    await browser.waitFor(
      'Bookshelf offline mode detected',
      `document.body.innerText.includes('离线')`,
      10_000,
    );
    await browser.evaluate(
      `window.location.hash = ${JSON.stringify(`#/books/${nativeBookId}/read`)};`,
    );

    await browser.waitFor(
      'Offline text-first page hit rendered with cached text',
      `(() => {
        const hit = document.querySelector('[data-offline-page-hit="true"]');
        const text = hit?.textContent || '';
        return !!hit && (text.includes('Preface to Deep Reading') || text.includes('Second paragraph'));
      })()`,
      15_000,
    );

    // Explicitly switch to cached p.1 (physical page 2) via the offline quick-nav pill
    // so both cached pages work and clicking 下一页 deterministically lands on uncached page 3.
    await browser.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === 'p.1');
      if (btn) btn.click();
    })()`);
    await browser.waitFor(
      'Offline cached page 2 (p.1) text rendered',
      `(() => {
        const hit = document.querySelector('[data-offline-page-hit="true"]');
        return !!hit && (hit.textContent || '').includes('Second paragraph');
      })()`,
      10_000,
    );

    // Verify selection toolbar is completely absent during offline read-only mode.
    const offlineToolbarAbsent = await browser.evaluate<boolean>(`(() => {
      const hit = document.querySelector('[data-offline-page-hit="true"]');
      if (hit) {
        hit.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      }
      return document.querySelector('[data-reader-toolbar="true"]') === null;
    })()`);
    assert(
      offlineToolbarAbsent,
      'Expected [data-reader-toolbar="true"] to be null during offline read-only mode',
    );

    // Open sidebar in offline mode -> verify cached notes render read-only and ZERO edit/create/delete controls exist!
    await browser.evaluate(`(() => {
      const openBtn = document.querySelector('button[aria-label="展开阅读侧栏"]');
      if (!openBtn) throw new Error('Sidebar open button missing in offline mode');
      openBtn.click();
    })()`);
    await browser.waitFor(
      'Offline sidebar renders cached read-only notes with zero write controls',
      `(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        if (!aside) return false;
        const hasCachedBody = (aside.textContent || '').includes(${JSON.stringify(annotationText)});
        const writeControls = aside.querySelectorAll('textarea, [data-delete-note], [data-start-rebind], [data-sidebar-chapter-thought]').length;
        const toolbarAbsent = document.querySelector('[data-reader-toolbar="true"]') === null;
        return hasCachedBody && writeControls === 0 && toolbarAbsent;
      })()`,
      10_000,
    );
    await browser.evaluate(`(() => {
      const closeBtn = document.querySelector('aside[aria-label="阅读侧栏"] button[aria-label="关闭阅读侧栏"]');
      if (!closeBtn) throw new Error('Sidebar close button missing in offline mode');
      closeBtn.click();
    })()`);

    // Navigate to uncached page 3 -> verify explicit 「需要联网」 notice!
    await browser.evaluate(
      `document.querySelector('button[aria-label="下一页"]').click()`,
    );
    await browser.waitFor(
      'Uncached page displays explicit 需要联网 notice',
      `(() => {
        const miss = document.querySelector('[data-offline-needs-online="true"]');
        return !!miss && (miss.textContent || '').includes('需要联网');
      })()`,
      10_000,
    );

    // Restore online network via CDP (window 'online' event triggers automatic reconnect,
    // or click the retry button if still shown).
    await browser.setOffline(false);
    await browser.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(
        (b) => !b.disabled && ((b.textContent || '').includes('重新尝试联网') || (b.textContent || '').includes('重新连线')),
      );
      if (btn) btn.click();
    })()`);
    await browser.waitFor(
      'Online Zen Reader restored after reconnecting',
      `!!document.querySelector('main[aria-label="PDF 阅读画布"]')`,
      15_000,
    );
    browser.assertZeroErrors('Scenario 8');
    console.info(
      '[STEP 8/9] Offline IndexedDB Text-First Read-Only Viewing & Uncached Notice — PASS',
    );

    // =========================================================================
    // SCENARIO 9: Viewport & Console Hygiene (1440x900, 1024x768, 720x900)
    // =========================================================================
    const viewports: ReadonlyArray<{ width: number; height: number }> = [
      { width: 1440, height: 900 },
      { width: 1024, height: 768 },
      { width: 720, height: 900 },
    ];

    for (const vp of viewports) {
      await browser.setViewport(vp.width, vp.height);

      // Check Bookshelf
      await browser.evaluate(`window.location.hash = '#/';`);
      await browser.waitFor(
        `Bookshelf rendered at ${vp.width}x${vp.height}`,
        `document.body.innerText.includes('Deep Reading Field Guide')`,
        10_000,
      );
      await new Promise((r) => setTimeout(r, 120));
      const shelfOverflow = await browser.evaluate<{
        docScroll: number;
        docClient: number;
        rootScroll: number;
        rootClient: number;
      }>(`(() => {
        const root = document.querySelector('.qiandu-scroll-screen') || document.documentElement;
        return {
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
          rootScroll: root.scrollWidth,
          rootClient: root.clientWidth,
        };
      })()`);
      assert(
        shelfOverflow.docScroll <= shelfOverflow.docClient + 1 &&
          shelfOverflow.rootScroll <= shelfOverflow.rootClient + 1,
        `Bookshelf horizontal overflow at ${vp.width}x${vp.height}: ${JSON.stringify(shelfOverflow)}`,
      );

      // Check Zen Reader
      await browser.evaluate(
        `window.location.hash = ${JSON.stringify(`#/books/${nativeBookId}/read`)};`,
      );
      await browser.waitFor(
        `Zen Reader rendered at ${vp.width}x${vp.height}`,
        `!!document.querySelector('main[aria-label="PDF 阅读画布"]')`,
        15_000,
      );
      await new Promise((r) => setTimeout(r, 150));
      const readerOverflow = await browser.evaluate<{
        docScroll: number;
        docClient: number;
        rootScroll: number;
        rootClient: number;
      }>(`(() => {
        const root = document.querySelector('.qiandu-zen-workbench') || document.documentElement;
        return {
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
          rootScroll: root.scrollWidth,
          rootClient: root.clientWidth,
        };
      })()`);
      assert(
        readerOverflow.docScroll <= readerOverflow.docClient + 1 &&
          readerOverflow.rootScroll <= readerOverflow.rootClient + 1,
        `Zen Reader horizontal overflow at ${vp.width}x${vp.height}: ${JSON.stringify(readerOverflow)}`,
      );
    }

    const trashBrowser = browser;
    const trashDialog = `Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => dialog.querySelector('h2')?.textContent === "7 天回收站")`;
    const purgeDialog = `Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => dialog.querySelector('h2')?.textContent === "永久删除确认")`;
    const clickDialogButton = (dialog: string, name: string) =>
      trashBrowser.evaluate(`(() => {
      const button = Array.from((${dialog})?.querySelectorAll('button') ?? []).find((item) => item.textContent?.trim() === ${JSON.stringify(name)});
      if (!button || button.disabled) throw new Error('Unavailable dialog button: ' + ${JSON.stringify(name)});
      button.click();
    })()`);
    const trashIds = async () =>
      trashBrowser.evaluate<
        string[]
      >(`fetch('/v1/books/trash').then(async (response) => {
      if (!response.ok) throw new Error('Trash list failed: ' + response.status);
      return (await response.json()).books.map(({ id }) => id);
    })`);
    const moveToTrash = async (title: string) => {
      const selector = JSON.stringify(
        `[aria-label="将《${title}》移入 7 天回收站"]`,
      );
      await trashBrowser.waitFor(
        `bookshelf shows ${title}`,
        `!!document.querySelector(${selector})`,
      );
      await trashBrowser.evaluate(
        `document.querySelector(${selector}).click()`,
      );
      const moveDialog = `Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) => dialog.innerText.includes("移入 7 天回收站？"))`;
      await trashBrowser.waitFor(
        'soft-delete confirmation',
        `!!(${moveDialog})`,
      );
      await clickDialogButton(moveDialog, '确认移入回收站');
      await trashBrowser.waitFor(
        `${title} left the bookshelf`,
        `!document.querySelector(${selector}) && !(${moveDialog})`,
      );
    };
    const openTrash = async (count: number) => {
      const entry = `Array.from(document.querySelectorAll('button')).find((button) => button.getAttribute('aria-label') === ${JSON.stringify(`回收站（${count}）`)})`;
      await trashBrowser.waitFor(
        `bookshelf trash count ${count}`,
        `!!(${entry})`,
      );
      await trashBrowser.evaluate(`(${entry}).click()`);
      await trashBrowser.waitFor('trash dialog opened', `!!(${trashDialog})`);
    };
    const openClear = async (count: number) => {
      await clickDialogButton(trashDialog, '清空回收站');
      await trashBrowser.waitFor(
        'clear confirmation shows selected count',
        `(${purgeDialog})?.innerText.includes(${JSON.stringify(`${count} 本书`)})`,
      );
    };

    await browser.evaluate(`window.location.hash = '#/';`);
    await moveToTrash('Deep Reading Field Guide');
    await openTrash(1);
    await browser.evaluate(
      `document.querySelector('[aria-label="永久删除《Deep Reading Field Guide》"]').click()`,
    );
    await browser.waitFor(
      'individual purge confirmation',
      `!!(${purgeDialog})`,
    );
    await clickDialogButton(purgeDialog, '永久删除');
    await browser.waitFor(
      'individual purge emptied trash',
      `(${trashDialog})?.innerText.includes('回收站为空。')`,
    );
    assert(
      (await trashIds()).length === 0,
      'individual purge emptied API trash',
    );
    await clickDialogButton(trashDialog, '关闭');

    const reimportedBookId = await uploadPdfViaWizard(
      browser,
      baseUrl,
      nativePdfBytes,
      'deep-reading-guide.pdf',
      'Deep Reading Field Guide',
    );
    assert(
      reimportedBookId !== nativeBookId,
      'same file imported as a new book after purge',
    );
    await browser.evaluate(`window.location.hash = '#/';`);
    await moveToTrash('Deep Reading Field Guide');
    await moveToTrash('Scanned Archive Folio');
    await openTrash(2);
    await openClear(2);
    await clickDialogButton(purgeDialog, '取消');
    await browser.waitFor(
      'cancel returns to trash with both books',
      `!(${purgeDialog}) && ['Deep Reading Field Guide', 'Scanned Archive Folio'].every((title) => (${trashDialog})?.innerText.includes(title))`,
    );
    const afterCancel = await trashIds();
    assert(
      afterCancel.length === 2 &&
        afterCancel.includes(reimportedBookId) &&
        afterCancel.includes(scannedBookId),
      'cancel preserved both books in API trash',
    );

    db.exec(`CREATE TEMP TRIGGER e2e_trash_failure BEFORE DELETE ON books
      WHEN OLD.id = '${scannedBookId}' BEGIN SELECT RAISE(ABORT, 'synthetic purge failure'); END`);
    try {
      await openClear(2);
      await clickDialogButton(purgeDialog, '永久删除');
      await browser.waitFor(
        'partial purge reports counts and refreshes actual rows',
        `(() => {
        const dialog = ${trashDialog};
        return dialog?.innerText.includes('永久删除 1 本书，失败 1 本，跳过 0 本。') && dialog.innerText.includes('Scanned Archive Folio') && !dialog.innerText.includes('Deep Reading Field Guide');
      })()`,
      );
      assert(
        JSON.stringify(await trashIds()) === JSON.stringify([scannedBookId]),
        'API trash agrees with partial purge UI',
      );
    } finally {
      db.exec('DROP TRIGGER e2e_trash_failure');
    }
    await openClear(1);
    await clickDialogButton(purgeDialog, '永久删除');
    await browser.waitFor(
      'retry reports success and empties trash',
      `(${trashDialog})?.innerText.includes('回收站为空。') && (${trashDialog})?.innerText.includes('永久删除 1 本书，失败 0 本，跳过 0 本。')`,
    );
    assert((await trashIds()).length === 0, 'retry emptied API trash');
    console.info(
      '[TRASH] Individual purge, same-file reimport, batch cancellation and partial failure retry passed',
    );

    browser.assertZeroErrors('Scenario 9 (Final Console & Page Error Hygiene)');
    console.info(
      '[STEP 9/9] Viewport Overflow (1440/1024/720) & Zero Console/Page Errors — PASS',
    );
    console.info(
      '\n[e2e] ALL 9 P0 END-TO-END EXIT-GATE SCENARIOS PASSED 100%!',
    );
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

run().catch((error) => {
  console.error('\n[e2e] FAILED:', error);
  process.exit(1);
});
