import { expect, it } from 'vitest';
import {
  browserAvailable,
  createLifecycleHarness,
  VIEWPORTS,
} from './notes-page-lifecycle-harness.ts';

const harness = createLifecycleHarness();

const SCENARIOS = [
  'queued writes',
  'shelf reconnect',
  'cancelled deletion',
  'timely undo',
  'online ordering',
  'queued verification error',
  'queued verification offline',
  'online restricted storage',
  'online restricted storage no broadcast',
  'online restricted quota',
  'storage changes',
  'unavailable signals',
  'immediate undo no broadcast',
  'immediate undo password no broadcast',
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
            makeNote,
            editor,
            bookRoute,
            cachedBody,
            patchCount,
            deleteCount,
            highlightButton,
            undoButton,
            denyStorage,
            unreadable,
            openNotes,
            setupOwnerPassword,
          }) => {
            if (scenario === 'unavailable signals') {
              await browser.onNewDocument(
                `window.BroadcastChannel=undefined;${denyStorage}Object.defineProperty(window,'indexedDB',{get(){throw new DOMException('blocked','SecurityError')}})`,
              );
              await browser.navigate(root + bookRoute);
              await browser.waitFor(
                'notes loaded without storage',
                `document.querySelector('${editor}')`,
              );
              expect(
                await browser.evaluate(
                  `typeof BroadcastChannel==='undefined' && ${unreadable} && (()=>{try{void indexedDB;return false}catch(error){return error.name==='SecurityError'}})()`,
                ),
              ).toBe(true);
              await browser.evaluate(`${highlightButton}.click()`);
              await browser.waitFor(
                'cannot verify ownership',
                `document.querySelector('[role="alert"]')?.innerText.includes('未确认')`,
              );
              expect(await browser.evaluate(deleteCount)).toBe(0);
              expect(service.getNote(highlight.id).id).toBe(highlight.id);
            }

            if (scenario === 'storage changes') {
              await openNotes();
              expect(await browser.evaluate(unreadable)).toBe(false);
              await browser.evaluate(
                `window.originalStorage=Object.getOwnPropertyDescriptor(window,'localStorage');void ${denyStorage}`,
              );
              expect(await browser.evaluate(unreadable)).toBe(true);
              await browser.evaluate(`edit('${editor}','fresh edit')`);
              await new Promise((resolve) => setTimeout(resolve, 900));
              expect.soft(await browser.evaluate(patchCount)).toBe(1);
              expect.soft(service.getNote(note.id)?.body).toBe('fresh edit');
              await browser.evaluate(`${highlightButton}.click()`);
              await new Promise((resolve) => setTimeout(resolve, 850));
              expect.soft(await browser.evaluate(deleteCount)).toBe(1);
              expect
                .soft(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                )
                .toBeTruthy();
              expect(await browser.evaluate(`Boolean(${undoButton})`)).toBe(
                true,
              );
              await browser.evaluate(`${undoButton}.click()`);
              await browser.waitFor(
                'restored',
                `window.undoResponseStatus===200 && ${highlightButton}`,
              );
              await browser.evaluate(
                `void Object.defineProperty(window,'localStorage',originalStorage)`,
              );
              expect(await browser.evaluate(unreadable)).toBe(false);
              await browser.evaluate(`edit('${editor}','storage restored')`);
              await browser.waitFor(
                'saved after recovery',
                `${cachedBody}.then(body=>body==='storage restored')`,
              );
              expect(service.getNote(note.id)?.body).toBe('storage restored');
            }

            if (scenario.startsWith('queued verification')) {
              await openNotes();
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','first submitted')`,
              );
              await browser.waitFor(
                'verification initial mutation',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              await browser.evaluate(`edit('${editor}','second queued')`);
              await new Promise((resolve) => setTimeout(resolve, 650));
              expect(await browser.evaluate(patchCount)).toBe(1);
              const offline = scenario.endsWith('offline');
              await browser.evaluate(
                `${offline ? 'window.holdSession=true' : 'window.rejectSession=true'};window.holdPatch=false;releasePatch()`,
              );
              if (offline) {
                await browser.waitFor(
                  'session verification held',
                  'window.releaseSession',
                );
                await browser.evaluate(
                  `window.dispatchEvent(new Event('offline'))`,
                );
                await browser.waitFor(
                  'verification cancelled while offline',
                  `document.body.innerText.includes('离线只读')`,
                );
                await browser.evaluate(
                  'window.dispatchEvent(new Event("online"));window.holdSession=false;releaseSession()',
                );
                await browser.waitFor(
                  'same page recovered',
                  `document.querySelector('${editor}') && !document.body.innerText.includes('离线只读')`,
                );
              } else {
                await browser.waitFor(
                  'verification error reported',
                  `document.querySelector('[role="alert"]')?.innerText.includes('无法确认登录状态')`,
                );
                await browser.evaluate('window.rejectSession=false');
              }
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect(await browser.evaluate(patchCount)).toBe(1);
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              await browser.evaluate(`edit('${editor}','fresh retry')`);
              await browser.waitFor(
                'fresh retry saved',
                `cachedNotes().then(notes=>notes.some(note=>note.body==='fresh retry'))`,
              );
              expect(await browser.evaluate(patchCount)).toBe(2);
              expect(service.getNote(note.id)?.body).toBe('fresh retry');
            }

            if (scenario.startsWith('immediate undo')) {
              const password = `synthetic-${crypto.randomUUID()}`;
              if (scenario.includes('password')) {
                await setupOwnerPassword(password);
              }
              await browser.onNewDocument('window.BroadcastChannel=undefined');
              await openNotes();
              expect(await browser.evaluate('typeof BroadcastChannel')).toBe(
                'undefined',
              );
              await browser.evaluate(
                `window.rejectSession=true;${highlightButton}.click()`,
              );
              await browser.waitFor(
                'failed preflight',
                `window.sessionRejected && document.querySelector('[role="alert"]')?.innerText.includes('未确认')`,
              );
              expect(await browser.evaluate(deleteCount)).toBe(0);
              expect(service.getNote(highlight.id).id).toBe(highlight.id);
              await browser.evaluate('window.rejectSession=false');
              for (const fault of ['normal', 'slow', 'failed']) {
                await browser.evaluate(
                  `window.holdMutation='DELETE';window.releaseMutation=null;${highlightButton}.click()`,
                );
                await browser.waitFor('soft deleted', 'window.releaseMutation');
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeTruthy();
                expect(
                  await browser.evaluate(
                    `Date.parse(heldMutationPayload.undoExpiresAt)`,
                  ),
                ).toBe(clock.now().getTime() + 5000);
                await browser.evaluate(
                  `window.holdMutation=null;window.holdSession=${fault === 'slow'};window.rejectSession=${fault === 'failed'};releaseMutation()`,
                );
                await new Promise((resolve) => setTimeout(resolve, 650));
                expect(
                  await browser.evaluate(
                    `!${highlightButton} && Boolean(${undoButton})`,
                  ),
                  fault,
                ).toBe(true);
                expect(
                  await browser.evaluate(
                    'cachedNotes().then(notes=>notes.length)',
                  ),
                ).toBe(1);
                await browser.evaluate(`${undoButton}.click()`);
                await browser.waitFor(
                  'immediate undo',
                  `window.undoResponseStatus===200 && ${highlightButton} && cachedNotes().then(notes=>notes.length===2)`,
                  2000,
                );
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeNull();
                await browser.evaluate(
                  `window.holdSession=false;window.rejectSession=false;window.releaseSession?.();window.undoResponseStatus=null`,
                );
              }
              expect(await browser.evaluate(deleteCount)).toBe(3);
              expect(
                await browser.evaluate(
                  `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                ),
              ).toBe(3);
              if (!scenario.includes('password')) {
                await browser.evaluate(
                  `window.holdMutation='DELETE';window.releaseMutation=null;${highlightButton}.click()`,
                );
                await browser.waitFor(
                  'confirmed DELETE delayed',
                  'window.releaseMutation',
                );
                await new Promise((resolve) => setTimeout(resolve, 5100));
                clock.advanceBy(5100);
                await browser.evaluate('releaseMutation()');
                await browser.waitFor(
                  'expired on arrival',
                  `!${highlightButton} && !${undoButton} && document.querySelector('[role="alert"]')?.innerText.includes('撤销时间已过') && cachedNotes().then(notes=>notes.length===1)`,
                );
              }
            }

            if (scenario.startsWith('online restricted')) {
              const restricted = scenario.startsWith(
                'online restricted storage',
              );
              const denyWrites = `Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};`;
              if (scenario.includes('no broadcast')) {
                await browser.onNewDocument(
                  'window.BroadcastChannel=undefined',
                );
              }
              if (restricted) {
                await browser.onNewDocument(denyStorage);
              }
              if (scenario === 'online restricted quota') {
                await browser.onNewDocument(denyWrites);
              }
              await browser.navigate(root + '?initial' + bookRoute);
              await browser.waitFor(
                'editable note',
                `document.querySelector('${editor}')`,
              );
              expect(await browser.evaluate(unreadable)).toBe(restricted);
              expect(await browser.evaluate('typeof BroadcastChannel')).toBe(
                scenario.includes('no broadcast') ? 'undefined' : 'function',
              );
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','first submitted')`,
              );
              await browser.waitFor(
                'submitted first patch',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              await browser.evaluate(`edit('${editor}','later queued')`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              expect(await browser.evaluate(patchCount)).toBe(1);
              await browser.evaluate('window.holdPatch=false;releasePatch()');
              await new Promise((resolve) => setTimeout(resolve, 950));
              expect.soft(await browser.evaluate(patchCount)).toBe(2);
              expect
                .soft(
                  await browser.evaluate(
                    `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes/${note.id}').map(entry=>entry.responseStatus)`,
                  ),
                )
                .toEqual([200, 200]);
              expect.soft(service.getNote(note.id)?.body).toBe('later queued');
              expect
                .soft(
                  await browser.evaluate(
                    `document.querySelector('[role="alert"]')?.innerText || ''`,
                  ),
                )
                .toBe('');
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
            }

            for (const recovery of scenario === 'queued writes'
              ? ['route', 'http', 'event']
              : scenario === 'shelf reconnect'
                ? ['shelf']
                : []) {
              await openNotes();
              const confirmed = `confirmed ${recovery} ${width}`;
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}',${JSON.stringify(confirmed)})`,
              );
              await browser.waitFor(
                'first PATCH response held',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe(confirmed);
              await browser.evaluate(
                `edit('${editor}','must never arrive ${recovery} ${width}')`,
              );
              await new Promise((resolve) => setTimeout(resolve, 500));
              expect(
                await browser.evaluate(
                  `events.filter(event=>event.method==='PATCH').length`,
                ),
              ).toBe(1);
              if (recovery === 'shelf') {
                await browser.evaluate(
                  `window.failShelf=true;location.hash='#/'`,
                );
                await browser.waitFor(
                  'offline shelf',
                  `document.body.innerText.includes('离线只读缓存')`,
                );
                expect(
                  await browser.evaluate(
                    'navigator.onLine && offlineEvents===0',
                  ),
                ).toBe(true);
                await browser.evaluate(
                  `window.failShelf=false;[...document.querySelectorAll('button')].find(button=>button.innerText.includes('重新连线')).click()`,
                );
                await browser.waitFor(
                  'online shelf',
                  `document.body.innerText.includes('Lifecycle book') && !document.body.innerText.includes('离线只读缓存')`,
                );
                await browser.evaluate(`location.hash='${bookRoute}'`);
                await browser.waitFor(
                  'returned before first response',
                  `document.querySelector('[data-notes-page]')`,
                );
              } else if (recovery === 'event') {
                await browser.evaluate(`location.hash='#/settings/access'`);
                await browser.waitFor(
                  'left notes with pending writes',
                  `document.body.innerText.includes('清理本地离线缓存')`,
                );
                await browser.evaluate(
                  `window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))`,
                );
                await browser.waitFor(
                  'app reconnected outside notes route',
                  `document.body.innerText.includes('清理本地离线缓存')`,
                );
                await browser.evaluate(`location.hash='${bookRoute}'`);
                await new Promise((resolve) => setTimeout(resolve, 350));
              } else {
                await browser.evaluate(
                  recovery === 'route'
                    ? `window.failure='network';location.hash='#/notes'`
                    : `window.failure='network';edit('#notes-search','offline trigger')`,
                );
                await browser.waitFor(
                  'network error enters read only',
                  `document.body.innerText.includes('不会自动补传') && !document.querySelector('textarea')`,
                );
                expect(await browser.evaluate('navigator.onLine')).toBe(true);
                if (recovery === 'route') {
                  await browser.evaluate(
                    `window.failure=null;location.hash='${bookRoute}'`,
                  );
                  await new Promise((resolve) => setTimeout(resolve, 350));
                } else {
                  await browser.evaluate(
                    `window.failure='http';edit('#notes-search','HTTP recovery')`,
                  );
                  await browser.waitFor(
                    'HTTP error exits local offline',
                    `document.querySelector('[role="alert"]')?.innerText.includes('服务暂时不可用') && !document.body.innerText.includes('离线只读')`,
                  );
                }
              }
              await browser.evaluate(
                'window.holdPatch=false;window.releasePatch()',
              );
              await new Promise((resolve) => setTimeout(resolve, 600));
              expect
                .soft(
                  await browser.evaluate(
                    `events.filter(event=>event.method==='PATCH').length`,
                  ),
                  recovery,
                )
                .toBe(1);
              expect
                .soft(service.getNote(note.id)?.body, recovery)
                .toBe(confirmed);
              expect
                .soft(await browser.evaluate(cachedBody), recovery)
                .toBe(confirmed);
            }

            for (const recovery of scenario === 'cancelled deletion'
              ? ['online', 'http']
              : []) {
              await openNotes();
              const initial = `before deletion ${recovery}`;
              const fresh = `new online intent ${recovery}`;
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','${initial}')`,
              );
              await browser.waitFor(
                'confirmed PATCH held',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe(initial);
              await browser.evaluate(
                `window.holdList=true;edit('#notes-search','reading')`,
              );
              await browser.waitFor('search pending', 'window.releaseList');
              await browser.evaluate(
                `document.querySelector('[data-delete-note="${note.id}"]').click()`,
              );
              await browser.waitFor(
                'confirm delete',
                `document.querySelector('[data-confirm-delete-note]')`,
              );
              await browser.evaluate(
                `document.querySelector('[data-confirm-delete-note]').click()`,
              );
              await browser.waitFor(
                'delete queued',
                `document.querySelector('[data-confirm-delete-note]:disabled')`,
              );
              expect(await browser.evaluate(deleteCount)).toBe(0);
              await browser.evaluate(
                `window.holdList=false;window.failure='network';releaseList()`,
              );
              await browser.waitFor(
                'offline cancels delete',
                `document.body.innerText.includes('不会自动补传') && !document.querySelector('textarea') && !document.querySelector('[data-confirm-delete-note]')`,
              );
              if (recovery === 'http') {
                await browser.evaluate(
                  `window.failure='http';edit('#notes-search','HTTP recovery')`,
                );
                await browser.waitFor(
                  'same page HTTP recovery',
                  `document.querySelector('[role="alert"]')?.innerText.includes('服务暂时不可用') && !document.body.innerText.includes('离线只读')`,
                );
                await browser.evaluate('window.holdPatch=false;releasePatch()');
              }
              await browser.evaluate(
                `window.failure=null;edit('#notes-search','')`,
              );
              if (recovery === 'online') {
                await new Promise((resolve) => setTimeout(resolve, 350));
                await browser.evaluate('window.holdPatch=false;releasePatch()');
              }
              await browser.waitFor(
                'same editor recovered',
                `document.querySelector('${editor}')?.value==='${initial}'`,
              );
              await browser.evaluate(`edit('${editor}','${fresh}')`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              expect(await browser.evaluate(deleteCount)).toBe(0);
              expect.soft(await browser.evaluate(patchCount), recovery).toBe(2);
              expect.soft(service.getNote(note.id)?.body, recovery).toBe(fresh);
              expect
                .soft(await browser.evaluate(cachedBody), recovery)
                .toBe(fresh);
            }

            if (scenario === 'timely undo') {
              await openNotes();
              await browser.evaluate(
                `window.holdSnapshots=1;document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
              );
              await browser.waitFor(
                'snapshot held after DELETE',
                `snapshotReleases.length===1 && document.querySelector('[data-undo-delete]:not([disabled])')`,
              );
              expect(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              ).not.toBeNull();
              await browser.evaluate(
                `window.undoClickedAt=performance.now();document.querySelector('[data-undo-delete]').click()`,
              );
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect
                .soft(await browser.evaluate('window.undoResponseStatus'))
                .toBe(200);
              expect
                .soft(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                )
                .toBeNull();
              await new Promise((resolve) => setTimeout(resolve, 4850));
              clock.advanceBy(5200);
              await browser.evaluate(
                'snapshotReleases.splice(0).forEach(release=>release())',
              );
              await new Promise((resolve) => setTimeout(resolve, 250));
              expect(await browser.evaluate('window.undoResponseStatus')).toBe(
                200,
              );
              expect(
                await browser.evaluate(
                  `events.find(event=>event.path.endsWith('/undo-delete')).at-undoClickedAt`,
                ),
              ).toBeLessThan(1000);
              expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
              await browser.waitFor(
                'restored note visible online',
                `document.querySelector('[data-delete-note="${highlight.id}"]')`,
              );
              expect(
                await browser.evaluate(
                  `cachedNotes().then(notes=>notes.some(note=>note.id==='${highlight.id}'))`,
                ),
              ).toBe(true);

              await browser.evaluate(
                `edit('${editor}','latest edit ${width}')`,
              );
              await browser.waitFor(
                'edited snapshot agrees',
                `cachedNotes().then(notes=>notes.some(note=>note.id==='${note.id}' && note.body==='latest edit ${width}'))`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                `latest edit ${width}`,
              );

              const expiring = makeNote('source');
              await browser.evaluate(`edit('#notes-search','source')`);
              await browser.waitFor(
                'expiring highlight listed',
                `document.querySelector('[data-delete-note="${expiring.id}"]') && cachedNotes().then(notes=>notes.some(note=>note.id==='${expiring.id}'))`,
              );
              const completedReads = `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/books/book_lifecycle/notes').length`;
              const beforeExpiry =
                await browser.evaluate<number>(completedReads);
              await browser.evaluate(
                `document.querySelector('[data-delete-note="${expiring.id}"]').click()`,
              );
              await browser.waitFor(
                'real undo expiry token',
                `document.querySelector('[data-undo-delete]:not([disabled])') && ${completedReads}>=${beforeExpiry + 2}`,
              );
              clock.advanceBy(5001);
              await browser.evaluate(
                `document.querySelector('[data-undo-delete]').click()`,
              );
              await browser.waitFor(
                'real 409 expiry message',
                `window.undoResponseStatus===409 && document.querySelector('[role="alert"]')?.innerText.includes('5 秒撤销窗口已过期')`,
              );
              expect(
                service
                  .listNotes({ bookId: 'book_lifecycle' })
                  .notes.some((item) => item.id === expiring.id),
              ).toBe(false);
              await browser.evaluate(`edit('#notes-search','')`);
              await browser.waitFor(
                'back to confirmed notes',
                `document.querySelector('${editor}') && document.querySelector('[data-delete-note="${highlight.id}"]')`,
              );
              await browser.evaluate(
                `document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
              );
              await browser.waitFor(
                'delete without undo updates cache',
                `document.querySelector('[data-undo-delete]') && cachedNotes().then(notes=>!notes.some(note=>note.id==='${highlight.id}'))`,
              );
              clock.advanceBy(6000);
              expect(
                service
                  .listNotes({ bookId: 'book_lifecycle' })
                  .notes.some((item) => item.id === highlight.id),
              ).toBe(false);
              expect(
                db.prepare('SELECT id FROM notes WHERE id=?').get(highlight.id),
              ).toBeUndefined();
              await browser.evaluate(
                `window.failure='network';edit('#notes-search','latest edit')`,
              );
              await browser.waitFor(
                'offline cache matches edits and final deletion',
                `document.body.innerText.includes('离线只读') && document.body.innerText.includes('latest edit ${width}') && !document.body.innerText.includes('source')`,
              );
            }

            if (scenario === 'online ordering') {
              await openNotes();
              await browser.evaluate(
                `edit('${editor}','online unload ${width}')`,
              );
              await new Promise((resolve) => setTimeout(resolve, 60));
              await browser.evaluate(`location.hash='#/notes'`);
              await browser.waitFor(
                'online unload saves final edit',
                `document.querySelector('${editor}')?.value==='online unload ${width}'`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                `online unload ${width}`,
              );
              await browser.evaluate(
                `window.holdPatch=true;window.holdBeforeSend=true;edit('${editor}','older held before fetch ${width}')`,
              );
              await browser.waitFor(
                'old PATCH not yet sent to server',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe(
                `online unload ${width}`,
              );
              await browser.evaluate(`location.hash='${bookRoute}'`);
              await new Promise((resolve) => setTimeout(resolve, 350));
              await browser.evaluate(
                'window.holdPatch=false;window.releasePatch()',
              );
              await browser.waitFor(
                'routed reader waits for earlier write',
                `document.querySelector('${editor}')?.value==='older held before fetch ${width}'`,
              );
              await browser.evaluate(
                `edit('${editor}','newest route ${width}')`,
              );
              await browser.waitFor(
                'newest route snapshot',
                `cachedNotes().then(notes=>notes.some(note=>note.body==='newest route ${width}'))`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                `newest route ${width}`,
              );
              await browser.evaluate(
                `window.rejectPatch=true;edit('${editor}','real write failure ${width}')`,
              );
              await browser.waitFor(
                'HTTP write failure is shown',
                `document.querySelector('[role="alert"]')?.innerText.includes('服务暂时不可用') && !document.body.innerText.includes('离线只读')`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                `newest route ${width}`,
              );
            }
          },
        );
      },
      90_000,
    );
  }
}
