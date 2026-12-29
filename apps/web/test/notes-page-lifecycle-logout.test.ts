import { expect, it } from 'vitest';
import {
  browserAvailable,
  createLifecycleHarness,
  VIEWPORTS,
} from './notes-page-lifecycle-harness.ts';

const harness = createLifecycleHarness();

const SCENARIOS = [
  'logout normal reauth',
  'logout unreadable reauth',
  'logout quota reauth',
  'logout unreadable',
  'logout quota',
  'logout unreadable no broadcast reauth',
  'logout unreadable no broadcast',
  'logout idle reauth',
  'logout idle unreadable no broadcast reauth',
  'logout late unreadable no broadcast reauth',
  'logout late unreadable no broadcast',
  'logout late unreadable',
  'logout late sender restricted reauth',
  'logout timer unreadable no broadcast',
  'logout refresh success unreadable no broadcast reauth',
  'logout refresh failure unreadable no broadcast',
  'logout debounce unreadable no broadcast reauth',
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
            service,
            browser,
            note,
            editor,
            bookRoute,
            patchCount,
            listCount,
            denyStorage,
            unreadable,
            destroyInOther,
            setupOwnerPassword,
          }) => {
            const password = `synthetic-${crypto.randomUUID()}`;
            await setupOwnerPassword(password);

            const reauth = scenario.endsWith('reauth');
            const debounce = scenario.includes('debounce');
            const timer = scenario.includes('timer');
            const idle = scenario.includes('idle') || debounce;
            const refresh = scenario.includes('refresh');
            const late = scenario.includes('late');
            const denyWrites = `Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};`;
            if (scenario.includes('no broadcast')) {
              await browser.onNewDocument('window.BroadcastChannel=undefined');
            }
            if (scenario.includes('unreadable')) {
              await browser.onNewDocument(denyStorage);
            }
            await browser.navigate(root + '?initial' + bookRoute);
            await browser.waitFor(
              'editable note',
              `document.querySelector('${editor}')`,
            );
            if (scenario === 'logout quota') {
              await browser.evaluate(denyWrites);
            }
            expect(await browser.evaluate(unreadable)).toBe(
              scenario.includes('unreadable'),
            );
            expect(await browser.evaluate('typeof BroadcastChannel')).toBe(
              scenario.includes('no broadcast') ? 'undefined' : 'function',
            );
            if (!idle) {
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','first submitted')`,
              );
              await browser.waitFor(
                'submitted first patch',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              if (!refresh && !timer) {
                await browser.evaluate(`edit('${editor}','later queued')`);
                await new Promise((resolve) => setTimeout(resolve, 1200));
              }
              expect(await browser.evaluate(patchCount)).toBe(1);
              if (late) {
                await browser.evaluate(
                  `window.holdSession=true;window.holdPatch=false;releasePatch()`,
                );
                await browser.waitFor(
                  'queued check held',
                  'window.releaseSession',
                );
                expect(await browser.evaluate('window.sessionStatus')).toBe(
                  200,
                );
                expect(await browser.evaluate(patchCount)).toBe(1);
                await browser.waitFor(
                  'first automatic list returned',
                  `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes' && entry.responseStatus===200).length>=2`,
                );
              } else if (refresh) {
                await browser.evaluate(
                  `window.delayList=true;window.failDelivery=${scenario.includes('failure')};window.holdPatch=false;releasePatch()`,
                );
                await browser.waitFor(
                  'automatic list held',
                  'window.deliverList',
                );
                expect(await browser.evaluate('window.listStatus')).toBe(200);
              }
            } else {
              expect(await browser.evaluate(patchCount)).toBe(0);
            }
            const listsBeforeLogout = await browser.evaluate(listCount);
            const authenticated = `fetch('/v1/auth/status').then(response=>response.json()).then(status=>status.authenticated)`;
            await destroyInOther(
              true,
              timer
                ? 'window.holdPatch=false;releasePatch()'
                : debounce
                  ? `edit('${editor}','unsaved draft')`
                  : scenario.includes('quota')
                    ? `other.eval(${JSON.stringify(denyWrites)})`
                    : !reauth
                      ? `other.eval(${JSON.stringify(denyStorage)})`
                      : '',
            );
            expect(await browser.evaluate(authenticated)).toBe(false);
            if (reauth) {
              await browser.evaluate(
                `edit(other.document.querySelector('input[type="password"]'),${JSON.stringify(password)})`,
              );
              await browser.evaluate(
                `other.document.querySelector('button[type="submit"]').click()`,
              );
              await browser.waitFor('B signed back in', authenticated);
              expect(await browser.evaluate(authenticated)).toBe(true);
            }
            await browser.evaluate('other.close()');
            await browser.waitFor('settings closed', 'other.closed');
            if (!idle && !timer) {
              await browser.evaluate(
                late
                  ? 'window.holdSession=false;releaseSession()'
                  : refresh
                    ? 'window.delayList=false;deliverList()'
                    : 'window.holdPatch=false;releasePatch()',
              );
            }
            await new Promise((resolve) => setTimeout(resolve, 950));
            expect(await browser.evaluate(listCount)).toBe(listsBeforeLogout);
            const expectedPatches = idle ? 0 : 1;
            const expectedBody = [
              'initial confirmed',
              'first submitted',
              'later queued',
            ][expectedPatches];
            expect
              .soft(await browser.evaluate(patchCount))
              .toBe(expectedPatches);
            expect
              .soft(
                await browser.evaluate(
                  `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes/${note.id}').map(entry=>entry.responseStatus)`,
                ),
              )
              .toEqual(Array(expectedPatches).fill(200));
            expect.soft(service.getNote(note.id)?.body).toBe(expectedBody);
            expect
              .soft(
                await browser.evaluate(
                  `document.querySelector('[role="alert"]')?.innerText || ''`,
                ),
              )
              .toBe('');
            expect(await browser.evaluate('cachedNotes()')).toEqual([]);
            if (reauth) {
              expect(
                await browser.evaluate(
                  `!document.querySelector('${editor}') && !!document.querySelector('[data-reload-notes]')`,
                ),
              ).toBe(true);
              await browser.evaluate(
                `document.querySelector('[data-reload-notes]').click()`,
              );
              await browser.waitFor(
                'new login editor',
                `document.querySelector('${editor}:not(:disabled)')?.value==='${expectedBody}'`,
              );
              await browser.evaluate(`edit('${editor}','new login')`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              expect(service.getNote(note.id)?.body).toBe('new login');
              expect(await browser.evaluate(patchCount)).toBe(
                expectedPatches + 1,
              );
              await browser.evaluate(`location.hash='#/notes'`);
              await browser.waitFor(
                'fresh edit reopened',
                `document.querySelector('[data-notes-page] h2')?.innerText==='Lifecycle book' && document.querySelector('${editor}')?.value==='new login'`,
              );
            }
          },
        );
      },
      90_000,
    );
  }
}
