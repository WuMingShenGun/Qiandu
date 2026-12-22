import type { CdpBrowser } from './cdp-browser.ts';

const THEME_STORAGE_KEY = 'qiandu:theme:v1';
const DARK_PDF_DIM_STORAGE_KEY = 'qiandu:dark-pdf-dim:v1';
const THEME_SMOKE_ACP_NAME = 'Theme Smoke Temp ACP';
const HARSH_LIGHT_LUMINANCE = 225;

const THEME_BOOT_PROBE_SCRIPT = `
(() => {
  const probe = { events: [], rootRenderedAt: null };
  window.__qianduThemeBootProbe = probe;
  const snapshot = (kind) => {
    const root = document.getElementById('root');
    const html = document.documentElement;
    const entry = {
      kind,
      theme: html ? html.dataset.theme || null : null,
      dim: html ? html.dataset.dim || null : null,
      rootPresent: !!root,
      rootChildren: root ? root.childElementCount : 0,
      at: performance.now(),
    };
    probe.events.push(entry);
    if (kind === 'root-rendered' && probe.rootRenderedAt === null) {
      probe.rootRenderedAt = entry.at;
    }
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.attributeName === 'data-theme') snapshot('theme');
        else if (record.attributeName === 'data-dim') snapshot('dim');
        continue;
      }
      const root = document.getElementById('root');
      if (!root) continue;
      if (root.childElementCount > 0) {
        if (probe.rootRenderedAt === null) snapshot('root-rendered');
      } else if (!probe.events.some((event) => event.kind === 'root-added')) {
        snapshot('root-added');
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-theme', 'data-dim'],
  });
})();
`;

const THEME_DOM_HELPERS = `
const collectBackgrounds = (root) => {
  const entries = [];
  const skipped = new Set([
    'INPUT', 'OPTION', 'SELECT', 'TEXTAREA', 'SVG', 'PATH', 'RECT',
    'CIRCLE', 'LINE', 'POLYLINE', 'POLYGON', 'G', 'DEFS', 'CLIPPATH',
    'USE', 'TITLE',
  ]);
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (skipped.has(el.tagName)) continue;
    const background = getComputedStyle(el).backgroundColor;
    if (
      !background ||
      background === 'transparent' ||
      background === 'rgba(0, 0, 0, 0)'
    ) {
      continue;
    }
    entries.push({
      tag: el.tagName,
      className: typeof el.className === 'string' ? el.className : '',
      backgroundColor: background,
    });
  }
  return entries;
};
const readThemeSnapshot = () => {
  const choice = (value) =>
    document
      .querySelector('[data-theme-preference-choice="' + value + '"]')
      ?.getAttribute('aria-checked') ?? null;
  const toggle = document.querySelector('header [data-theme-toggle]');
  const dimToggle = document.querySelector('[data-theme-dim-toggle]');
  return {
    theme: document.documentElement.dataset.theme ?? null,
    dim: document.documentElement.dataset.dim ?? null,
    storedTheme: localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}),
    storedDim: localStorage.getItem(${JSON.stringify(DARK_PDF_DIM_STORAGE_KEY)}),
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    preferenceChecks: {
      system: choice('system'),
      light: choice('light'),
      dark: choice('dark'),
    },
    statusText:
      document.querySelector('[data-theme-status]')?.textContent ?? '',
    dimChecked: dimToggle ? dimToggle.checked : null,
    topBarPreference: toggle?.getAttribute('data-theme-preference') ?? null,
    topBarResolved: toggle?.getAttribute('data-theme-resolved') ?? null,
    topBarTitle: toggle?.getAttribute('title') ?? '',
  };
};
`;

interface ThemeBootEvent {
  readonly kind: string;
  readonly theme: string | null;
  readonly dim: string | null;
  readonly rootPresent: boolean;
  readonly rootChildren: number;
  readonly at: number;
}

interface ThemeBootProbe {
  readonly events: readonly ThemeBootEvent[];
  readonly rootRenderedAt: number | null;
}

interface ThemeSnapshot {
  readonly theme: string | null;
  readonly dim: string | null;
  readonly storedTheme: string | null;
  readonly storedDim: string | null;
  readonly bodyBackground: string;
  readonly preferenceChecks: {
    readonly system: string | null;
    readonly light: string | null;
    readonly dark: string | null;
  };
  readonly statusText: string;
  readonly dimChecked: boolean | null;
  readonly topBarPreference: string | null;
  readonly topBarResolved: string | null;
  readonly topBarTitle: string;
}

interface ElementBackground {
  readonly tag: string;
  readonly className: string;
  readonly backgroundColor: string;
}

interface ParsedColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  readonly luminance: number;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Theme smoke assertion failed: ${message}`);
  }
}

function parseCssRgb(color: string): ParsedColor | null {
  const match =
    /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:\s*[,/]\s*([0-9.]+))?\s*\)$/i.exec(
      color.trim(),
    );
  if (!match) {
    return null;
  }
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const a = match[4] === undefined ? 1 : Number(match[4]);
  return {
    r,
    g,
    b,
    a,
    luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b,
  };
}

function findHarshLightBackgrounds(
  entries: readonly ElementBackground[],
): readonly ElementBackground[] {
  return entries.filter((entry) => {
    const parsed = parseCssRgb(entry.backgroundColor);
    return (
      parsed !== null &&
      parsed.a > 0.05 &&
      parsed.luminance > HARSH_LIGHT_LUMINANCE
    );
  });
}

function setEmulatedScheme(
  browser: CdpBrowser,
  value: 'light' | 'dark',
): Promise<Record<string, unknown>> {
  return browser.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value }],
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readSnapshot(browser: CdpBrowser): Promise<ThemeSnapshot> {
  return browser.evaluate<ThemeSnapshot>(
    `(() => { ${THEME_DOM_HELPERS} return readThemeSnapshot(); })()`,
  );
}

export async function runP0ThemeSmoke(
  browser: CdpBrowser,
  baseUrl: string,
): Promise<void> {
  const pageOrigin = await browser.evaluate<string>('location.origin');
  assert(
    pageOrigin === new URL(baseUrl).origin,
    `expected browser page origin ${baseUrl}, got ${pageOrigin}`,
  );

  const probeRegistration = await browser.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: THEME_BOOT_PROBE_SCRIPT },
  );
  const probeScriptId =
    typeof probeRegistration.identifier === 'string'
      ? probeRegistration.identifier
      : null;
  let tempProviderId: string | null = null;

  try {
    // 1. Cold start under emulated dark system appearance with no stored theme.
    await setEmulatedScheme(browser, 'dark');
    await browser.evaluate(`(() => {
      localStorage.removeItem(${JSON.stringify(THEME_STORAGE_KEY)});
      localStorage.setItem(${JSON.stringify(DARK_PDF_DIM_STORAGE_KEY)}, 'true');
      if (window.location.hash !== '#/settings/access') {
        window.location.hash = '#/settings/access';
      }
    })()`);
    await browser.reload();
    await browser.waitFor(
      'dark settings page with theme controls after reload',
      `document.body.innerText.includes('访问与隐私') &&
       !!document.querySelector('[data-theme-settings]') &&
       !!document.querySelector('header [data-theme-toggle]')`,
      15_000,
    );

    const bootProbe = await browser.evaluate<ThemeBootProbe | null>(
      'window.__qianduThemeBootProbe ?? null',
    );
    assert(
      bootProbe !== null,
      'pre-paint mutation probe was installed for the cold-start document',
    );
    const firstTheme = bootProbe.events.find((event) => event.kind === 'theme');
    const firstDim = bootProbe.events.find((event) => event.kind === 'dim');
    const rootRendered = bootProbe.events.find(
      (event) => event.kind === 'root-rendered',
    );
    assert(
      firstTheme !== undefined,
      'inline boot script set data-theme before first paint',
    );
    assert(
      firstTheme.theme === 'dark',
      `expected dark data-theme before first paint, got ${String(firstTheme.theme)}`,
    );
    assert(
      firstDim !== undefined && firstDim.dim === 'true',
      `expected dark data-dim before first paint, got ${JSON.stringify(firstDim)}`,
    );
    assert(
      !firstTheme.rootPresent || firstTheme.rootChildren === 0,
      `theme attribute was set after React rendered #root: ${JSON.stringify(firstTheme)}`,
    );
    assert(
      rootRendered !== undefined && bootProbe.rootRenderedAt !== null,
      'React root render was observed after the pre-paint script',
    );
    assert(
      firstTheme.at <= bootProbe.rootRenderedAt,
      `pre-paint theme timestamp ${firstTheme.at} exceeded root render ${bootProbe.rootRenderedAt}`,
    );

    const darkSnapshot = await readSnapshot(browser);
    assert(
      darkSnapshot.theme === 'dark' && darkSnapshot.dim === 'true',
      `expected dark theme/dim at boot, got ${JSON.stringify(darkSnapshot)}`,
    );
    assert(
      darkSnapshot.storedTheme === null,
      `default system preference must not write explicit theme storage, got ${String(darkSnapshot.storedTheme)}`,
    );
    assert(
      darkSnapshot.preferenceChecks.system === 'true' &&
        darkSnapshot.preferenceChecks.light === 'false' &&
        darkSnapshot.preferenceChecks.dark === 'false',
      `expected system segmented control selected, got ${JSON.stringify(darkSnapshot.preferenceChecks)}`,
    );
    assert(
      darkSnapshot.statusText.includes('跟随系统') &&
        darkSnapshot.statusText.includes('实际生效：深色'),
      `expected system status to report dark resolution, got ${darkSnapshot.statusText}`,
    );
    assert(
      darkSnapshot.dimChecked === true,
      'stored dark PDF dim preference should render checked',
    );
    assert(
      darkSnapshot.topBarPreference === 'system' &&
        darkSnapshot.topBarResolved === 'dark' &&
        darkSnapshot.topBarTitle.includes('跟随系统') &&
        darkSnapshot.topBarTitle.includes('深色'),
      `top bar theme control must reflect preference and resolved theme, got ${JSON.stringify(
        {
          preference: darkSnapshot.topBarPreference,
          resolved: darkSnapshot.topBarResolved,
          title: darkSnapshot.topBarTitle,
        },
      )}`,
    );
    const bodyColor = parseCssRgb(darkSnapshot.bodyBackground);
    assert(
      bodyColor !== null && bodyColor.luminance < 90,
      `expected dark body background, got ${darkSnapshot.bodyBackground}`,
    );

    const settingsBackgrounds = await browser.evaluate<
      readonly ElementBackground[]
    >(`(() => {
      ${THEME_DOM_HELPERS}
      const section = document.querySelector('[data-theme-settings]');
      return section ? collectBackgrounds(section) : [];
    })()`);
    assert(
      settingsBackgrounds.length > 0,
      'theme settings section rendered computed backgrounds',
    );
    const lightSettingsBackgrounds =
      findHarshLightBackgrounds(settingsBackgrounds);
    assert(
      lightSettingsBackgrounds.length === 0,
      `theme settings section has harsh light backgrounds in dark mode: ${JSON.stringify(lightSettingsBackgrounds)}`,
    );

    // 2. Live OS appearance changes while preference is system (no reload).
    await browser.evaluate(`window.__qianduThemeSmokeMarker = 'alive';`);
    await setEmulatedScheme(browser, 'light');
    await browser.waitFor(
      'live light switch while following system without reload',
      `document.documentElement.dataset.theme === 'light' &&
       document.documentElement.dataset.dim === 'false' &&
       window.__qianduThemeSmokeMarker === 'alive' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('实际生效：浅色') &&
       document.querySelector('[data-theme-preference-choice="system"]')?.getAttribute('aria-checked') === 'true'`,
      5_000,
    );
    const liveLight = await readSnapshot(browser);
    assert(
      liveLight.storedTheme === null && liveLight.dimChecked === true,
      `system live switch must preserve system preference and dim setting, got ${JSON.stringify(liveLight)}`,
    );
    assert(
      liveLight.topBarPreference === 'system' &&
        liveLight.topBarResolved === 'light',
      `top bar should reflect live light resolution, got ${JSON.stringify(liveLight)}`,
    );

    await setEmulatedScheme(browser, 'dark');
    await browser.waitFor(
      'live dark switch while following system without reload',
      `document.documentElement.dataset.theme === 'dark' &&
       document.documentElement.dataset.dim === 'true' &&
       window.__qianduThemeSmokeMarker === 'alive' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('实际生效：深色')`,
      5_000,
    );

    await browser.evaluate(
      `document.querySelector('[data-theme-dim-toggle]').click()`,
    );
    await browser.waitFor(
      'dark PDF dim toggle off persists and clears dataset dim',
      `document.documentElement.dataset.dim === 'false' &&
       localStorage.getItem(${JSON.stringify(DARK_PDF_DIM_STORAGE_KEY)}) === 'false'`,
      3_000,
    );
    await browser.evaluate(
      `document.querySelector('[data-theme-dim-toggle]').click()`,
    );
    await browser.waitFor(
      'dark PDF dim toggle on persists and restores dataset dim',
      `document.documentElement.dataset.dim === 'true' &&
       localStorage.getItem(${JSON.stringify(DARK_PDF_DIM_STORAGE_KEY)}) === 'true'`,
      3_000,
    );

    // 3. Explicit manual overrides stop reacting to OS appearance changes.
    await browser.evaluate(
      `document.querySelector('[data-theme-preference-choice="light"]').click()`,
    );
    await browser.waitFor(
      'manual light preference applied and persisted',
      `document.documentElement.dataset.theme === 'light' &&
       document.documentElement.dataset.dim === 'false' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'light' &&
       document.querySelector('[data-theme-preference-choice="light"]')?.getAttribute('aria-checked') === 'true' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('固定为浅色')`,
      3_000,
    );
    await setEmulatedScheme(browser, 'dark');
    await delay(150);
    const overrideLight = await readSnapshot(browser);
    assert(
      overrideLight.theme === 'light' &&
        overrideLight.storedTheme === 'light' &&
        overrideLight.statusText.includes('固定为浅色'),
      `manual light override must ignore system appearance changes, got ${JSON.stringify(overrideLight)}`,
    );

    await browser.evaluate(
      `document.querySelector('[data-theme-preference-choice="dark"]').click()`,
    );
    await browser.waitFor(
      'manual dark preference applied and persisted',
      `document.documentElement.dataset.theme === 'dark' &&
       document.documentElement.dataset.dim === 'true' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'dark' &&
       document.querySelector('[data-theme-preference-choice="dark"]')?.getAttribute('aria-checked') === 'true' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('固定为深色')`,
      3_000,
    );
    await setEmulatedScheme(browser, 'light');
    await delay(150);
    const overrideDark = await readSnapshot(browser);
    assert(
      overrideDark.theme === 'dark' &&
        overrideDark.storedTheme === 'dark' &&
        overrideDark.statusText.includes('固定为深色'),
      `manual dark override must ignore system appearance changes, got ${JSON.stringify(overrideDark)}`,
    );

    await browser.evaluate(
      `document.querySelector('[data-theme-preference-choice="system"]').click()`,
    );
    await browser.waitFor(
      'returning to system resolves current light appearance immediately',
      `document.documentElement.dataset.theme === 'light' &&
       document.documentElement.dataset.dim === 'false' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'system' &&
       document.querySelector('[data-theme-preference-choice="system"]')?.getAttribute('aria-checked') === 'true' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('跟随系统') &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('实际生效：浅色')`,
      3_000,
    );
    await setEmulatedScheme(browser, 'dark');
    await browser.waitFor(
      'system preference resumes live tracking after manual override',
      `document.documentElement.dataset.theme === 'dark' &&
       document.documentElement.dataset.dim === 'true' &&
       (document.querySelector('[data-theme-status]')?.textContent ?? '').includes('实际生效：深色')`,
      3_000,
    );

    // 4. Top bar button cycles system -> light -> dark -> system.
    await browser.evaluate(`window.location.hash = '#/';`);
    await browser.waitFor(
      'top bar cycle button shows system preference and dark resolution',
      `document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-preference') === 'system' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'dark' &&
       (document.querySelector('header [data-theme-toggle]')?.getAttribute('title') ?? '').includes('跟随系统')`,
      10_000,
    );
    await browser.evaluate(
      `document.querySelector('header [data-theme-toggle]').click()`,
    );
    await browser.waitFor(
      'top bar cycle system -> light',
      `document.documentElement.dataset.theme === 'light' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'light' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-preference') === 'light' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'light' &&
       (document.querySelector('header [data-theme-toggle]')?.getAttribute('title') ?? '').includes('浅色')`,
      3_000,
    );
    await browser.evaluate(
      `document.querySelector('header [data-theme-toggle]').click()`,
    );
    await browser.waitFor(
      'top bar cycle light -> dark',
      `document.documentElement.dataset.theme === 'dark' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'dark' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-preference') === 'dark' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'dark' &&
       (document.querySelector('header [data-theme-toggle]')?.getAttribute('title') ?? '').includes('深色')`,
      3_000,
    );
    await browser.evaluate(
      `document.querySelector('header [data-theme-toggle]').click()`,
    );
    await browser.waitFor(
      'top bar cycle dark -> system',
      `document.documentElement.dataset.theme === 'dark' &&
       localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}) === 'system' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-preference') === 'system' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'dark'`,
      3_000,
    );
    await setEmulatedScheme(browser, 'light');
    await browser.waitFor(
      'system listener active again after top bar cycle',
      `document.documentElement.dataset.theme === 'light' &&
       document.documentElement.dataset.dim === 'false' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'light'`,
      3_000,
    );
    await setEmulatedScheme(browser, 'dark');
    await browser.waitFor(
      'system listener follows dark again after cycle',
      `document.documentElement.dataset.theme === 'dark' &&
       document.documentElement.dataset.dim === 'true' &&
       document.querySelector('header [data-theme-toggle]')?.getAttribute('data-theme-resolved') === 'dark'`,
      3_000,
    );

    // 5. Dark-mode ACP card uses semantic dark tokens, never white cards or light blocks.
    tempProviderId = await browser.evaluate<string>(`(async () => {
      const res = await fetch('/v1/acp/providers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          driver: 'agy',
          displayName: ${JSON.stringify(THEME_SMOKE_ACP_NAME)},
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.provider || typeof data.provider.id !== 'string') {
        throw new Error('Create temp ACP provider failed: ' + res.status + ' ' + JSON.stringify(data));
      }
      return data.provider.id;
    })()`);
    await browser.evaluate(`window.location.hash = '#/settings/models';`);
    await browser.waitFor(
      'theme smoke ACP card rendered in dark mode',
      `(() => {
        const button = document.querySelector('[aria-label="管理模型 ${THEME_SMOKE_ACP_NAME}"]');
        return !!button && !!button.closest('li')?.innerText.includes('未登录');
      })()`,
      15_000,
    );
    const acpCard = await browser.evaluate<{
      readonly cardBackground: string;
      readonly html: string;
      readonly backgrounds: readonly ElementBackground[];
    }>(`(() => {
      ${THEME_DOM_HELPERS}
      const button = document.querySelector('[aria-label="管理模型 ${THEME_SMOKE_ACP_NAME}"]');
      const card = button?.closest('li');
      if (!card) throw new Error('Theme smoke ACP card missing');
      return {
        cardBackground: getComputedStyle(card).backgroundColor,
        html: card.outerHTML,
        backgrounds: collectBackgrounds(card),
      };
    })()`);
    const cardColor = parseCssRgb(acpCard.cardBackground);
    assert(
      cardColor !== null && cardColor.luminance < 90,
      `ACP card background must use dark surface token, got ${acpCard.cardBackground}`,
    );
    const lightAcpBackgrounds = findHarshLightBackgrounds(acpCard.backgrounds);
    assert(
      lightAcpBackgrounds.length === 0,
      `ACP card has harsh light backgrounds in dark mode: ${JSON.stringify(lightAcpBackgrounds)}`,
    );
    for (const forbidden of [
      'bg-white',
      'bg-emerald-',
      'bg-amber-',
      'bg-red-',
      'text-emerald-',
      'text-amber-',
      'text-red-',
      'text-white',
      '#f3ece2',
    ]) {
      assert(
        !acpCard.html.includes(forbidden),
        `ACP card in dark mode still uses hardcoded light class "${forbidden}"`,
      );
    }

    const deleteResult = await browser.evaluate<{
      readonly status: number;
      readonly ok: boolean;
    }>(`(async () => {
      const res = await fetch('/v1/acp/providers/' + encodeURIComponent(${JSON.stringify(tempProviderId)}), {
        method: 'DELETE',
      });
      let ok = false;
      try {
        ok = (await res.json()).ok === true;
      } catch {}
      return { status: res.status, ok };
    })()`);
    assert(
      deleteResult.status === 200 && deleteResult.ok,
      `failed to delete theme smoke ACP provider: ${JSON.stringify(deleteResult)}`,
    );
    tempProviderId = null;
  } finally {
    if (probeScriptId !== null) {
      await browser
        .send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: probeScriptId,
        })
        .catch(() => undefined);
    }
    if (tempProviderId !== null) {
      await browser
        .evaluate(
          `fetch('/v1/acp/providers/' + encodeURIComponent(${JSON.stringify(tempProviderId)}), { method: 'DELETE' }).catch(() => undefined)`,
        )
        .catch(() => undefined);
    }
    try {
      await setEmulatedScheme(browser, 'light');
      await browser.evaluate(`(() => {
        localStorage.removeItem(${JSON.stringify(THEME_STORAGE_KEY)});
        localStorage.removeItem(${JSON.stringify(DARK_PDF_DIM_STORAGE_KEY)});
        delete window.__qianduThemeSmokeMarker;
        if (window.location.hash !== '#/') {
          window.location.hash = '#/';
        }
      })()`);
      await browser.reload();
      await browser.waitFor(
        'restored default light bookshelf after theme smoke',
        `document.documentElement.dataset.theme === 'light' &&
         document.body.innerText.includes('书架')`,
        15_000,
      );
    } catch {
      // Cleanup is best-effort so original assertion failures are not masked.
    }
  }
}
