import { expect, it } from 'vitest';
import {
  browserAvailable,
  createLifecycleHarness,
  VIEWPORTS,
} from './notes-page-lifecycle-harness.ts';

const harness = createLifecycleHarness();

const SCENARIOS = [
  'reader after visit',
  'reader delayed list',
  'reader undo',
  'reader failures',
  'reader clear edit',
  'reader clear delete',
  'reader snapshot failure',
] as const;

for (const [width, height] of VIEWPORTS) {
  for (const scenario of SCENARIOS) {
    it.skipIf(!browserAvailable())(
      `protects ${scenario} at ${width}x${height}`,
      async () => {
        await harness.runScenario(
          scenario,
          width,
          height,
          async ({
            root,
            clock,
            db,
            service,
            browser,
            note,
            highlight,
            editor,
            bookRoute,
            cachedBody,
            snapshotCount,
            patchCount,
            deleteCount,
            highlightButton,
            openOther,
            destroyInOther,
          }) => {
            await browser.navigate(
              root + `#/books/book_lifecycle/read?page=1&noteId=${note.id}`,
            );
            await browser.waitFor(
              'reader with both notes',
              `document.querySelector('[data-source-pulse="${note.id}"] span') && cachedNotes().then(notes=>notes.length===2)`,
            );
            await browser.evaluate(
              `document.querySelector('[aria-label="展开阅读侧栏"]')?.click()`,
            );
            await browser.waitFor(
              'reader notes tab',
              `document.querySelector('[aria-label="阅读侧栏"]')`,
            );
            await browser.evaluate(
              `[...document.querySelectorAll('aside button')].find(button=>button.innerText.includes('笔记'))?.click()`,
            );
            await browser.waitFor(
              'reader cards',
              `document.querySelector('${editor}') && ${highlightButton}`,
            );
            const undo = `document.querySelector('[data-undo-delete]:not([disabled])')`;
            const sequence = await browser.evaluate<number>('snapshotSequence');
            expect(sequence).toBeGreaterThan(0);
            const delayed = scenario === 'reader delayed list';
            const reads = await browser.evaluate<number>(snapshotCount);
            if (scenario.startsWith('reader clear')) {
              const editing = scenario.endsWith('edit');
              await browser.evaluate(
                editing
                  ? `window.holdPatch=true;edit('${editor}','reader before clear')`
                  : `window.holdMutation='DELETE';${highlightButton}.click()`,
              );
              await browser.waitFor(
                'reader mutation held',
                editing ? 'window.releasePatch' : 'window.releaseMutation',
              );
              expect(service.getNote(note.id)?.body).toBe(
                editing ? 'reader before clear' : 'initial confirmed',
              );
              await destroyInOther(false);
              const opens = await browser.evaluate<number>('cacheOpens');
              await browser.evaluate(
                editing
                  ? 'window.holdPatch=false;releasePatch()'
                  : 'releaseMutation()',
              );
              if (editing) {
                await browser.evaluate(
                  `edit('${editor}','reader after clear')`,
                );
                await browser.waitFor(
                  'new reader edit online',
                  `${patchCount}===2 && document.querySelector('${editor}').value==='reader after clear'`,
                );
                expect(service.getNote(note.id)?.body).toBe(
                  'reader after clear',
                );
              } else {
                await browser.waitFor('reader clear keeps undo', undo, 1000);
                await browser.evaluate(`${undo}.click()`);
                await browser.waitFor(
                  'reader clear undo restored',
                  `window.undoResponseStatus===200 && ${highlightButton}`,
                  1000,
                );
                expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
              }
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
              expect(await browser.evaluate(snapshotCount)).toBe(reads);
              expect(await browser.evaluate('cacheOpens')).toBe(opens);
              await browser.evaluate('other.close()');
              await browser.navigate(root + '?revisit' + bookRoute);
              await browser.waitFor(
                'reader clear active revisit caches',
                `cachedNotes().then(notes=>notes.length===2)`,
              );
              return;
            }

            if (delayed) {
              await openOther('v1/health');
              await browser.waitFor(
                'second document',
                `other.document.readyState==='complete' && other.location.pathname==='/v1/health'`,
              );
              await browser.evaluate(`other.eval(\`const original = window.fetch.bind(window);
              window.fetch = async (...args) => {
                const response = await original(...args);
                if (response.url.endsWith('/book_lifecycle/notes')) {
                  window.held = await response.clone().json();
                  await new Promise(resolve => window.release = resolve);
                }
                return response;
              };
              void import('/src/lib/notes-client.ts').then(module=>module.notesClient.listBookNotes('book_lifecycle')).then(()=>window.finished=true)\`)`);
              await browser.waitFor(
                'B holds two actual notes',
                `other.release && other.held.notes.length===2`,
              );
            } else {
              await openOther(bookRoute);
              await browser.waitFor(
                'newer standalone snapshot',
                `other.document.querySelector('${editor}') && cachedNotes().then(notes=>notes.length===2 && snapshotSequence>${sequence})`,
              );
              await browser.evaluate('other.close()');
              await browser.waitFor('visitor closed', 'other.closed');
            }
            if (scenario === 'reader after visit') {
              await browser.evaluate(
                `performance.clearResourceTimings();edit('${editor}','reader confirmed')`,
              );
              // The recorded event precedes the request; wait for the PATCH response itself.
              await browser.waitFor(
                'reader PATCH completed',
                `${patchCount}===1 && performance.getEntriesByType('resource').some(entry=>entry.name.endsWith('/v1/notes/${note.id}') && entry.responseStatus===200)`,
              );
              expect(service.getNote(note.id)?.body).toBe('reader confirmed');
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect
                .soft(await browser.evaluate(cachedBody))
                .toBe('reader confirmed');
            }
            if (scenario === 'reader snapshot failure') {
              await browser.evaluate(
                `window.rejectSnapshot=true;edit('${editor}','reader snapshot retry')`,
              );
              await browser.waitFor(
                'snapshot failed after confirmed PATCH',
                `${snapshotCount}===${reads + 1} && performance.getEntriesByType('resource').some(entry=>entry.name.endsWith('/v1/notes/${note.id}') && entry.responseStatus===200)`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                'reader snapshot retry',
              );
              expect(await browser.evaluate(cachedBody)).toBe(
                'initial confirmed',
              );
              expect(
                await browser.evaluate(
                  `document.querySelector('[data-reader-toast]')`,
                ),
              ).toBeNull();
              await browser.evaluate('window.rejectSnapshot=false');
            }
            if (scenario === 'reader failures') {
              await browser.evaluate(
                `window.rejectPatch=true;edit('${editor}','failed edit')`,
              );
              await browser.waitFor(
                'reader patch error',
                `document.querySelector('[data-reader-toast]')?.innerText.includes('服务暂时不可用')`,
              );
              await browser.evaluate(
                `document.querySelector('[aria-label="关闭提示"]').click();window.rejectDelete=true;${highlightButton}.click()`,
              );
              await browser.waitFor(
                'reader delete error',
                `document.querySelector('[data-reader-toast]')?.innerText.includes('服务暂时不可用') && ${highlightButton}`,
              );
              expect(await browser.evaluate(snapshotCount)).toBe(reads);
              expect(await browser.evaluate(cachedBody)).toBe(
                'initial confirmed',
              );
              expect(service.getNote(note.id)?.body).toBe('initial confirmed');
              await browser.evaluate('window.rejectDelete=false');
            }
            if (scenario === 'reader undo') {
              await browser.evaluate('window.holdSnapshots=1');
            }
            await browser.evaluate(`${highlightButton}.click()`);
            await browser.waitFor(
              'immediate reader undo',
              `!${highlightButton} && ${undo}`,
              1500,
            );
            expect(await browser.evaluate(deleteCount)).toBe(
              scenario === 'reader failures' ? 2 : 1,
            );
            expect(
              db
                .prepare('SELECT deleted_at FROM notes WHERE id=?')
                .get(highlight.id)?.deleted_at,
            ).toBeTruthy();
            if (scenario === 'reader undo') {
              await browser.waitFor(
                'held reader snapshot',
                'snapshotReleases.length===1',
                1500,
              );
              await browser.evaluate(`${undo}.click()`);
              await browser.waitFor(
                'undo before snapshot release',
                `window.undoResponseStatus===200 && ${highlightButton}`,
                1000,
              );
              expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
              await browser.waitFor(
                'restored snapshot',
                `cachedNotes().then(notes=>snapshotSequence>${sequence + 1} && notes.length===2)`,
              );
              await browser.evaluate('snapshotReleases[0]()');
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect(await browser.evaluate('cachedNotes()')).toHaveLength(2);
              expect(await browser.evaluate(snapshotCount)).toBe(reads + 2);
              expect(
                await browser.evaluate(
                  `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                ),
              ).toBe(1);
            } else {
              await browser
                .waitFor(
                  'reader deletion cached',
                  `cachedNotes().then(notes=>notes.length===1)`,
                  1500,
                )
                .catch(() => undefined);
              expect
                .soft(await browser.evaluate('cachedNotes()'))
                .toHaveLength(1);
              clock.advanceBy(6100);
              if (scenario === 'reader failures') {
                await browser.evaluate(`${undo}.click()`);
                await browser.waitFor(
                  'reader undo expired',
                  `window.undoResponseStatus===409 && document.body.innerText.includes('5 秒撤销窗口已过期')`,
                );
              }
              service.listNotes({ bookId: 'book_lifecycle' });
              expect(
                db.prepare('SELECT id FROM notes WHERE id=?').get(highlight.id),
              ).toBeUndefined();
              if (delayed) {
                await browser.evaluate('other.release()');
                await browser.waitFor(
                  'old snapshot processed',
                  'other.finished',
                );
                await browser.evaluate('other.close()');
              }
              const body = service.getNote(note.id)!.body;
              expect
                .soft(await browser.evaluate('cachedNotes()'))
                .toMatchObject([{ id: note.id, body }]);
              expect
                .soft(await browser.evaluate(snapshotCount))
                .toBe(
                  reads +
                    (scenario === 'reader after visit' ||
                    scenario === 'reader snapshot failure'
                      ? 2
                      : 1),
                );
              await browser.evaluate(
                `window.failure='network';location.hash='${bookRoute}'`,
              );
              await browser.waitFor(
                'offline after reader',
                `document.body.innerText.includes('不会自动补传') && document.querySelector('[data-notes-page] article')`,
              );
              expect
                .soft(
                  await browser.evaluate(
                    `document.body.innerText.includes('${body}') && !document.body.innerText.includes('source')`,
                  ),
                )
                .toBe(true);
            }
          },
        );
      },
      90_000,
    );
  }
}
