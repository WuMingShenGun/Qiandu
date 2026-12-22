import assert from 'node:assert/strict';
import { buildValidPdfFixture } from '../apps/server/test/pdf-fixture.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';

interface GapGeometry {
  bottom: number;
  ratio: number;
  end: number;
}

await withSmokeServer('acp', async (server, url, resources) => {
  const db = server.getDatabase()!.db;
  const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
  resources.defer(() => browser.close());
  await browser.onNewDocument(`
    window.dismissals = 0;
    window.savedPage = null;
    window.progressWrites = [];
    window.gapGeometry = () => {
      const reader = document.querySelector('.qiandu-zen-workbench');
      const stage = page => reader?.querySelector('[data-physical-page="' + page + '"] .qiandu-pdf-stage')?.getBoundingClientRect();
      const third = stage(3);
      const fourth = stage(4);
      const first = [...document.querySelectorAll('[data-physical-page="4"] .textLayer span')]
        .find(line => line.textContent.includes('First page 4.'))?.getBoundingClientRect();
      if (!third || !fourth || !first) return null;
      const bottom = reader.getBoundingClientRect().top + reader.clientHeight;
      return { bottom, top: first.top, lineBottom: first.bottom, ratio: (56 - third.top) / third.height, end: (bottom - fourth.top) / fourth.height };
    };
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith('/entry-card/dismiss')) window.dismissals++;
      if (String(args[0]).endsWith('/progress') && args[1]?.method === 'PUT')
        window.progressWrites.push({ ...JSON.parse(args[1].body), geometry: window.gapGeometry() });
      const response = await originalFetch(...args);
      if (String(args[0]).endsWith('/progress') && args[1]?.method === 'PUT' && response.ok)
        window.savedPage = JSON.parse(args[1].body).currentPhysicalPage;
      return response;
    };
  `);
  async function upload(label: string, scanned = false) {
    const bytes = buildValidPdfFixture({
      title: label,
      pages: Array.from({ length: 6 }, (_, index) =>
        scanned
          ? { lines: [], scannedImage: {} }
          : {
              height: 850,
              lines: [
                { text: `First page ${index + 1}.`, y: 700 },
                { text: `Middle page ${index + 1}.`, y: 470 },
                { text: `Last page ${index + 1}.`, y: 175 },
              ],
            },
      ),
    });
    const response = await fetch(
      `${url}/v1/books?readingMode=reflective&subGenre=literature&allowOutboundContent=true`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': `${label}.pdf`,
        },
        body: Uint8Array.from(bytes),
      },
    );
    assert.equal(response.status, 201);
    const { book, job } = (await response.json()) as {
      book: { id: string };
      job: { id: string };
    };
    const events = await fetch(`${url}/v1/jobs/${job.id}/events`);
    assert.match(await events.text(), /succeeded/);
    assert.equal(
      db.prepare('SELECT 1 FROM reading_progress WHERE book_id=?').get(book.id),
      undefined,
    );
    return book.id;
  }
  const card = `document.querySelector('[aria-label="阅读进入卡"]')`;
  const workbench = `document.querySelector('.qiandu-zen-workbench')`;
  const page = (index: number) =>
    `document.querySelector('[data-physical-page="${index}"]')`;
  async function open(id: string, target: number, query = '') {
    await browser.navigate('about:blank');
    await browser.navigate(`${url}/#/books/${id}/read${query}`);
    await browser.waitFor(
      'PDF text, canvas and current page',
      `
      ${page(target)}?.querySelector('canvas')?.width > 300 &&
      ${page(target)}.textContent.includes('page ${target}') &&
      document.querySelector('[title*="物理页 ${target} / 6"]')`,
    );
    await browser.waitFor('saved page', `window.savedPage === ${target}`);
    assert.deepEqual(
      await browser.evaluate(
        'window.progressWrites.map(write => write.currentPhysicalPage)',
      ),
      [target],
    );
    await browser.evaluate(
      'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))',
    );
  }
  async function check(id: string, target: number, dismissed: boolean) {
    await browser.waitFor(
      'persisted progress',
      `(async () => (await (await fetch('/v1/books/${id}/progress')).json()).progress.currentPhysicalPage === ${target})()`,
    );
    const progress = await browser.evaluate<{
      pausePoint: {
        physicalPage: number;
        firstSentence: string;
        paragraphIndex: number | null;
      } | null;
    }>(
      `(async () => (await (await fetch('/v1/books/${id}/progress')).json()).progress)()`,
    );
    assert.equal(progress.pausePoint?.physicalPage, target);
    assert.equal(progress.pausePoint?.firstSentence, `First page ${target}.`);
    assert.equal(progress.pausePoint?.paragraphIndex, 0);
    assert(
      progress.pausePoint.firstSentence.length > 0 &&
        progress.pausePoint.firstSentence.length <= 40,
    );
    assert.equal(
      progress.pausePoint && 'dwellDuration' in progress.pausePoint,
      false,
    );
    assert.equal(
      progress.pausePoint && 'rereadCount' in progress.pausePoint,
      false,
    );
    assert.equal(
      await browser.evaluate('window.dismissals'),
      Number(dismissed),
    );
    assert.equal(
      db.prepare('SELECT entry_card_dismissed FROM books WHERE id=?').get(id)
        ?.entry_card_dismissed,
      Number(dismissed),
    );
    assert.equal(
      db
        .prepare(
          'SELECT current_physical_page FROM reading_progress WHERE book_id=?',
        )
        .get(id)?.current_physical_page,
      target,
    );
    const response = await fetch(`${url}/v1/books/${id}/reflective/entry-card`);
    assert.equal(
      ((await response.json()) as { entryCard: { dismissed: boolean } })
        .entryCard.dismissed,
      dismissed,
    );
    browser.assertZeroErrors('reflective reader');
  }
  for (const [width, height] of [
    [1280, 800],
    [720, 900],
  ] as const) {
    await browser.setViewport(width, height);
    const restored = await upload(`${width}-restore-first`);
    await open(restored, 1);
    await check(restored, 1, false);
    await open(restored, 1);
    await check(restored, 1, false);
    await browser.waitFor(
      'restored first page card and PDF in viewport',
      `[${card}, ${card}?.querySelector('button'), ${page(1)}?.querySelector('canvas')].every(element=>{
      const rect=element?.getBoundingClientRect();
      return rect && rect.width>0 && rect.height>0 && rect.left<innerWidth && rect.right>0 && rect.top<innerHeight && rect.bottom>56;
    })`,
    );
    for (const action of ['skip', 'wheel'] as const) {
      const id = await upload(`${width}-${action}`);
      await open(id, 1);
      await browser.waitFor(
        'visible skip control',
        `${card}?.querySelector('button')`,
      );
      await check(id, 1, false);
      const metrics = await browser.evaluate<{
        top: number;
        bottom: number;
        buttonTop: number;
        buttonBottom: number;
        buttonX: number;
        pdfTop: number;
        scrollTop: number;
      }>(`(() => {
        const rect = ${card}.getBoundingClientRect();
        const button = ${card}.querySelector('button').getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, buttonTop: button.top, buttonBottom: button.bottom, buttonX: button.left + button.width / 2, pdfTop: ${page(1)}.getBoundingClientRect().top, scrollTop: ${workbench}.scrollTop };
      })()`);
      console.info(width, action, metrics);
      assert.equal(metrics.scrollTop, 0);
      assert(metrics.buttonX > 0 && metrics.buttonX < width);
      assert(metrics.top >= 48 && metrics.bottom <= height);
      assert(
        metrics.buttonTop >= metrics.top &&
          metrics.buttonBottom <= metrics.bottom,
      );
      assert(metrics.pdfTop > metrics.bottom && metrics.pdfTop < height);
      if (action === 'skip')
        await browser.clickPoint(
          metrics.buttonX,
          (metrics.buttonTop + metrics.buttonBottom) / 2,
        );
      else {
        await browser.wheel(100);
        await browser.waitFor('same page scroll', `${workbench}.scrollTop > 0`);
        assert.equal(await browser.evaluate('window.dismissals'), 0);
        await browser.wheel(
          await browser.evaluate<number>(
            `${page(2)}.getBoundingClientRect().top`,
          ),
        );
      }
      await browser.waitFor(
        'dismissed once',
        `!${card} && window.dismissals === 1`,
      );
      await check(id, action === 'skip' ? 1 : 2, true);
    }
    for (const target of [3, 4]) {
      const id = await upload(`${width}-deep-${target}`);
      if (target === 4) {
        await open(id, 1);
        await check(id, 1, false);
      }
      await open(id, target, `?page=${target}`);
      await check(id, target, false);
      const top = await browser.evaluate<number>(
        `${page(target)}.getBoundingClientRect().top`,
      );
      console.info(width, target, top);
      assert(Math.abs(top - 56) < 2);
      assert(await browser.evaluate(`${workbench}.scrollTop > 0`));
      await open(id, target);
      await check(id, target, false);
      if (target === 3) {
        const scrollToGap = async (
          ratio: number,
          next: string,
          previous: string,
          nextPage = target,
        ) => {
          const distance = await browser.evaluate<number>(`(() => {
            const rect = ${page(target)}.querySelector('.qiandu-pdf-stage').getBoundingClientRect();
            return rect.top + rect.height * ${ratio} - 56;
          })()`);
          await browser.wheel(distance);
          await browser.waitFor(
            'previous paragraph above viewport and next paragraph visible',
            `(() => {
            const lines = [...${page(target)}.querySelectorAll('.textLayer span')];
            const before = lines.find(line=>line.textContent.includes(${JSON.stringify(previous)}))?.getBoundingClientRect();
            const after = [...${page(nextPage)}.querySelectorAll('.textLayer span')].find(line=>line.textContent.includes(${JSON.stringify(next)}))?.getBoundingClientRect();
            return before?.bottom < 56 && after?.top > 56 && after.bottom < innerHeight;
          })()`,
          );
        };
        const persisted = (
          ratio: number,
          pageNumber: number,
          index: number | null,
          sentence: string,
        ) => `(async () => {
          const {progress} = await (await fetch('/v1/books/${id}/progress')).json();
          return progress.currentPhysicalPage === ${target} && Math.abs(progress.scrollRatio - ${ratio}) < 0.003 && progress.pausePoint?.physicalPage === ${pageNumber} && progress.pausePoint?.paragraphIndex === ${index} && progress.pausePoint.firstSentence === ${JSON.stringify(sentence)};
        })()`;
        const last = persisted(0.6, target, 2, 'Last page 3.');
        const next = persisted(0.87, target + 1, 0, 'First page 4.');
        const exit = async () => {
          await browser.evaluate(
            `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{ location.hash='#/books/${id}'; resolve(true); })))`,
          );
          await browser.waitFor('reader unmounted', `!${workbench}`);
        };
        await scrollToGap(0.3, 'Middle', 'First');
        await browser.waitFor(
          'settled visible second paragraph',
          persisted(0.3, target, 1, 'Middle page 3.'),
        );
        await scrollToGap(0.6, 'Last', 'Middle');
        await browser.waitFor('settled visible last paragraph', last);
        await scrollToGap(0.87, 'First page 4.', 'Last', target + 1);
        await browser.waitFor('visible next-page paragraph settled', next);
        await scrollToGap(0.6, 'Last', 'Middle');
        assert(await browser.evaluate(next));
        await exit();
        await browser.waitFor(
          'last visible paragraph saved on reader exit',
          last,
        );
        await open(id, target);
        await browser.waitFor('restored last paragraph', last);
        await scrollToGap(0.87, 'First page 4.', 'Last', target + 1);
        assert(await browser.evaluate(last));
        await exit();
        await browser.waitFor('next-page paragraph saved on reader exit', next);
        await open(id, target);
        await browser.waitFor('restored page 3 with page 4 pause', next);
        const short = width === 1280 ? 380 : 320;
        const hidden = persisted(0.87, target, null, '');
        const checkGap = async (viewportHeight: number) => {
          await browser.waitFor(
            'actual page 4 visibility after resize',
            `(() => {
            const gap = window.gapGeometry();
            return innerWidth === ${width} && gap?.bottom === ${viewportHeight} &&
              Math.abs(gap.ratio - 0.87) < 0.003 &&
              ${viewportHeight === short ? 'gap.top > gap.bottom' : 'gap.top > 56 && gap.lineBottom < gap.bottom'};
          })()`,
          );
        };
        let recoveryRatio: number | undefined;
        const checkWrite = async (
          viewportHeight: number,
          exitGap?: GapGeometry,
        ) => {
          await browser.waitFor(
            'resized pause persisted',
            viewportHeight === short ? hidden : next,
          );
          const writes = await browser.evaluate<
            {
              currentPhysicalPage: number;
              scrollRatio: number;
              visiblePageRanges: {
                physicalPage: number;
                topRatio: number;
                bottomRatio: number;
              }[];
              geometry: GapGeometry | null;
            }[]
          >('window.progressWrites');
          assert.equal(writes.length, 1);
          const write = writes[0]!;
          const gap = exitGap ?? write.geometry;
          assert(gap && gap.bottom === viewportHeight);
          assert.equal(write.currentPhysicalPage, 3);
          recoveryRatio ??= write.scrollRatio;
          assert.equal(write.scrollRatio, recoveryRatio);
          assert(Math.abs(write.scrollRatio - gap.ratio) < 0.003);
          assert.deepEqual(
            write.visiblePageRanges.map((range) => range.physicalPage),
            [3, 4],
          );
          assert.equal(write.visiblePageRanges[0]!.topRatio, write.scrollRatio);
          const end = write.visiblePageRanges[1]!.bottomRatio;
          assert(Math.abs(end - gap.end) < 0.003, `${end} vs DOM ${gap.end}`);
          console.info(
            width,
            viewportHeight,
            exitGap ? 'exit' : 'settled',
            write.scrollRatio,
            end,
          );
          await browser.evaluate('window.progressWrites.length = 0');
        };
        await scrollToGap(0.6, 'Last', 'Middle');
        await browser.waitFor('last paragraph before resize', last);
        await browser.evaluate('window.progressWrites.length = 0');
        await scrollToGap(0.87, 'First page 4.', 'Last', target + 1);
        await browser.setViewport(width, short);
        await checkGap(short);
        assert(await browser.evaluate(last));
        await checkWrite(short);
        await exit();
        assert(await browser.evaluate(hidden));
        assert.equal(await browser.evaluate('window.progressWrites.length'), 0);
        await open(id, target);
        await checkGap(short);
        await checkWrite(short);
        for (const resized of [height, short, height]) {
          await browser.setViewport(width, resized);
          await checkGap(resized);
          await checkWrite(resized);
        }
        await browser.setViewport(width, short);
        await checkGap(short);
        assert(await browser.evaluate(next));
        const exitGeometry = await browser.evaluate<GapGeometry>(
          'window.gapGeometry()',
        );
        await exit();
        await checkWrite(short, exitGeometry);
        await open(id, target);
        await checkGap(short);
        await checkWrite(short);
        await browser.setViewport(width, height);
        await checkGap(height);
        await checkWrite(height);
        await browser.evaluate(`${workbench}.style.height = '${short}px'`);
        await browser.evaluate(`${workbench}.style.flex = 'none'`);
        await checkGap(short);
        await checkWrite(short);
        const expanded = await browser.evaluate<GapGeometry>(`(() => {
          ${workbench}.style.height = '';
          ${workbench}.style.flex = '';
          const gap = window.gapGeometry();
          window.dispatchEvent(new PageTransitionEvent('pagehide'));
          return gap;
        })()`);
        await checkWrite(height, expanded);
        await exit();
        assert(await browser.evaluate(next));
        assert.equal(await browser.evaluate('window.progressWrites.length'), 0);
        console.info(
          width,
          'settle, exit and restore: 0.60 Last page 3. / 0.87 First page 4.',
        );
        browser.assertZeroErrors('multi-paragraph pause');
      }
    }
  }
  const scanned = await upload('scan', true);
  await browser.navigate('about:blank');
  await browser.navigate(`${url}/#/books/${scanned}`);
  await browser.waitFor(
    'OCR guidance',
    `document.body.innerText.includes('请先完成 OCR')`,
  );
  assert.equal(
    await browser.evaluate(
      `[...document.querySelectorAll('button')].some(button => /断点重试|生成全书结构/.test(button.innerText))`,
    ),
    false,
  );
  browser.assertZeroErrors('OCR guidance');
});
