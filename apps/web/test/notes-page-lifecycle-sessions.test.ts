import { expect, it } from 'vitest';
import {
  browserAvailable,
  createLifecycleHarness,
  VIEWPORTS,
} from './notes-page-lifecycle-harness.ts';

const harness = createLifecycleHarness();

const SCENARIOS = [
  'cross-window clear',
  'cross-window logout',
  'online clear edit',
  'online clear error',
  'online clear delete',
  'departing cross-window edit',
  'departing edit',
  'departing undo',
  'departing delete',
  'cleared sessions',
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
            openNotes,
            clearInSettings,
            openOther,
            destroyInOther,
            setupOwnerPassword,
          }) => {
            if (scenario.startsWith('online clear')) {
              await openNotes();
              const editing = scenario !== 'online clear delete';
              const reject = scenario === 'online clear error';
              if (editing) {
                await browser.evaluate(
                  `window.holdPatch=true;edit('${editor}','first submitted')`,
                );
                await browser.waitFor(
                  'first PATCH held',
                  'window.releasePatch',
                );
                expect(service.getNote(note.id)?.body).toBe('first submitted');
                await browser.evaluate(`edit('${editor}','later online edit')`);
                await new Promise((resolve) => setTimeout(resolve, 1200));
                expect(await browser.evaluate(patchCount)).toBe(1);
              } else {
                await browser.evaluate(
                  `window.holdMutation='DELETE';${highlightButton}.click()`,
                );
                await browser.waitFor('DELETE held', 'window.releaseMutation');
                expect(await browser.evaluate(deleteCount)).toBe(1);
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeTruthy();
              }
              const reads = await browser.evaluate(snapshotCount);
              const opens = await browser.evaluate('cacheOpens');
              await destroyInOther(false);
              await browser.evaluate('other.close()');
              expect(
                await browser.evaluate(
                  `navigator.onLine && offlineEvents===0 && location.hash==='${bookRoute}' && versionChanges===1`,
                ),
              ).toBe(true);
              await browser.evaluate(
                editing
                  ? `window.holdPatch=false;window.rejectPatch=${reject};releasePatch()`
                  : 'releaseMutation()',
              );
              await new Promise((resolve) => setTimeout(resolve, 700));
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
              expect(await browser.evaluate(snapshotCount)).toBe(reads);
              expect(await browser.evaluate('cacheOpens')).toBe(opens);
              if (reject) {
                expect(await browser.evaluate(patchCount)).toBe(2);
                expect(service.getNote(note.id)?.body).toBe('first submitted');
                expect(
                  await browser.evaluate(
                    `document.querySelector('[role="alert"]')?.innerText.includes('服务暂时不可用') && !document.body.innerText.includes('离线只读')`,
                  ),
                ).toBe(true);
              } else if (editing) {
                expect.soft(await browser.evaluate(patchCount)).toBe(2);
                expect
                  .soft(service.getNote(note.id)?.body)
                  .toBe('later online edit');
                await browser.evaluate(`location.hash='#/notes'`);
                await browser.waitFor(
                  'all notes reopened',
                  `document.querySelector('[data-notes-page] h2')?.innerText==='Lifecycle book' && document.querySelector('${editor}')`,
                );
                expect(
                  await browser.evaluate(
                    `document.querySelector('${editor}').value`,
                  ),
                ).toBe('later online edit');
                await browser.waitFor(
                  'active revisit cached the latest body',
                  `${cachedBody}.then(body=>body==='later online edit')`,
                );
              } else {
                expect
                  .soft(await browser.evaluate(`!${highlightButton}`))
                  .toBe(true);
                const undo = `document.querySelector('[data-undo-delete]:not([disabled])')`;
                expect(await browser.evaluate(`Boolean(${undo})`)).toBe(true);
                await browser.evaluate(`${undo}.click()`);
                await browser.waitFor(
                  'undo restored online highlight',
                  `window.undoResponseStatus===200 && ${highlightButton}`,
                );
                expect(
                  await browser.evaluate(
                    `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                  ),
                ).toBe(1);
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeNull();
              }
            }

            if (scenario.startsWith('cross-window')) {
              const logout = scenario.includes('logout');
              const password = `synthetic-${crypto.randomUUID()}`;
              if (logout) {
                await setupOwnerPassword(password);
              }
              for (const operation of [
                'unopened snapshot',
                'patch',
                'snapshot',
              ]) {
                if (operation === 'unopened snapshot') {
                  await browser.navigate(root + 'v1/health');
                  expect(await browser.evaluate('cacheOpens')).toBe(0);
                  await browser.evaluate(
                    `window.holdSnapshots=1;void import('/src/lib/notes-client.ts').then(module=>module.notesClient.listBookNotes('book_lifecycle'))`,
                  );
                  await browser.waitFor(
                    'GET before any cache connection',
                    'snapshotReleases.length===1',
                  );
                  expect(await browser.evaluate('cacheOpens')).toBe(0);
                } else {
                  await openNotes();
                  await browser.evaluate(
                    operation === 'patch'
                      ? `window.holdPatch=true;edit('${editor}','old patch ${width}')`
                      : `window.holdSnapshots=1;edit('${editor}','old snapshot ${width}')`,
                  );
                  await browser.waitFor(
                    'old response confirmed and held',
                    operation === 'patch'
                      ? 'window.releasePatch'
                      : 'snapshotReleases.length===1',
                  );
                  expect(service.getNote(note.id)?.body).toBe(
                    `old ${operation} ${width}`,
                  );
                  if (logout && operation === 'patch') {
                    await browser.evaluate(
                      `edit('${editor}','must not cross logout')`,
                    );
                    await new Promise((resolve) => setTimeout(resolve, 600));
                    expect(await browser.evaluate(patchCount)).toBe(1);
                  }
                  await browser.evaluate(`location.hash='#/settings/access'`);
                  await browser.waitFor(
                    'A left notes',
                    `document.body.innerText.includes('清理本地离线缓存')`,
                  );
                }
                await destroyInOther(logout);
                expect(await browser.evaluate('versionChanges')).toBe(
                  operation === 'unopened snapshot' ? 0 : 1,
                );
                if (logout) {
                  expect(
                    await browser.evaluate(
                      `fetch('/v1/auth/status').then(response=>response.json()).then(status=>status.authenticated)`,
                    ),
                  ).toBe(false);
                }
                const reads = await browser.evaluate<number>(snapshotCount);
                const opens = await browser.evaluate<number>('cacheOpens');
                await browser.evaluate(
                  operation === 'patch'
                    ? 'window.holdPatch=false;releasePatch()'
                    : 'snapshotReleases.splice(0).forEach(release=>release())',
                );
                await new Promise((resolve) => setTimeout(resolve, 800));
                expect
                  .soft(await browser.evaluate('cachedNotes()'), operation)
                  .toEqual([]);
                expect
                  .soft(await browser.evaluate(snapshotCount), operation)
                  .toBe(reads);
                expect
                  .soft(await browser.evaluate('cacheOpens'), operation)
                  .toBe(opens);
                if (logout && operation === 'patch') {
                  expect(await browser.evaluate(patchCount)).toBe(1);
                  expect(service.getNote(note.id)?.body).toBe(
                    `old patch ${width}`,
                  );
                }
                await browser.evaluate('other.close()');
                if (logout) {
                  await browser.navigate(root);
                  await browser.waitFor(
                    'login after logout',
                    `document.querySelector('input[type="password"]')`,
                  );
                  await browser.evaluate(
                    `edit('input[type="password"]',${JSON.stringify(password)})`,
                  );
                  await browser.evaluate(
                    `document.querySelector('button[type="submit"]').click()`,
                  );
                  await browser.waitFor(
                    'authenticated again and committed shelf',
                    `document.body.innerText.includes('Lifecycle book') && shelfCommitted`,
                  );
                }
                await openNotes();
                expect(await browser.evaluate(cachedBody)).toBe(
                  service.getNote(note.id)?.body,
                );
              }
            }

            if (scenario.startsWith('departing')) {
              const editing = scenario.endsWith('edit');
              const otherDeletes = scenario === 'departing cross-window edit';
              const keepHighlight =
                scenario !== 'departing delete' && !otherDeletes;
              await openNotes();
              if (scenario === 'departing undo') {
                await browser.evaluate(`${highlightButton}.click()`);
                await browser.waitFor(
                  'deletion committed before undo',
                  `document.querySelector('[data-undo-delete]:not([disabled])') && cachedNotes().then(notes=>notes.length===1)`,
                );
              }
              const before = await browser.evaluate<number>(snapshotCount);
              await browser.evaluate(
                `window.holdSnapshots=2;` +
                  (editing
                    ? `edit('${editor}','online write ${width}')`
                    : scenario === 'departing undo'
                      ? `document.querySelector('[data-undo-delete]').click()`
                      : `${highlightButton}.click()`),
              );
              await browser.waitFor(
                'independent snapshot A and refresh B held',
                'snapshotReleases.length===2',
              );
              expect(await browser.evaluate(snapshotCount)).toBe(before + 2);
              await browser.waitFor(
                'write visible online',
                editing
                  ? `document.querySelector('${editor}')?.value==='online write ${width}'`
                  : scenario === 'departing undo'
                    ? highlightButton
                    : `!${highlightButton}`,
              );
              expect(service.getNote(note.id)?.body).toBe(
                editing ? `online write ${width}` : 'initial confirmed',
              );
              if (scenario === 'departing delete') {
                clock.advanceBy(6100);
                service.listNotes({ bookId: 'book_lifecycle' });
                expect(
                  db
                    .prepare('SELECT id FROM notes WHERE id=?')
                    .get(highlight.id),
                ).toBeUndefined();
              } else {
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeNull();
              }
              await browser.evaluate(`location.hash='#/settings/access'`);
              await browser.waitFor(
                'page refresh B cancelled',
                'window.cancelledRefresh',
              );
              if (otherDeletes) {
                expect(await browser.evaluate(patchCount)).toBe(1);
                await openOther(bookRoute);
                await browser.waitFor(
                  'C established full snapshot',
                  `other.${highlightButton} && cachedNotes().then(notes=>notes.length===2 && notes.some(note=>note.body==='online write ${width}'))`,
                );
                await browser.evaluate(`other.${highlightButton}.click()`);
                await browser.waitFor(
                  'C committed deletion',
                  `other.document.querySelector('[data-undo-delete]') && cachedNotes().then(notes=>notes.length===1 && notes[0].id==='${note.id}')`,
                );
                expect(
                  await browser.evaluate(
                    `other.performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes/${highlight.id}').length`,
                  ),
                ).toBe(1);
                expect(
                  await browser.evaluate(
                    `other.performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/books/book_lifecycle/notes').length`,
                  ),
                ).toBeGreaterThanOrEqual(2);
                clock.advanceBy(6100);
                service.listNotes({ bookId: 'book_lifecycle' });
                expect(
                  db
                    .prepare('SELECT id FROM notes WHERE id=?')
                    .get(highlight.id),
                ).toBeUndefined();
                await browser.evaluate('other.close()');
                await browser.waitFor('C closed', 'other.closed');
              }
              await browser.evaluate(
                'snapshotReleases.splice(0).forEach(release=>release())',
              );
              await new Promise((resolve) => setTimeout(resolve, 750));
              expect
                .soft(await browser.evaluate(cachedBody))
                .toBe(service.getNote(note.id)?.body);
              expect
                .soft(
                  await browser.evaluate(
                    `cachedNotes().then(notes=>notes.some(note=>note.id==='${highlight.id}'))`,
                  ),
                )
                .toBe(keepHighlight);
              await browser.evaluate(
                `window.failure='network';location.hash='${bookRoute}'`,
              );
              await browser.waitFor(
                'offline list',
                `document.body.innerText.includes('不会自动补传') && document.querySelector('[data-notes-page] article')`,
              );
              expect
                .soft(
                  await browser.evaluate(
                    `document.body.innerText.includes('online write ${width}')`,
                  ),
                )
                .toBe(editing);
              expect
                .soft(
                  await browser.evaluate(
                    `document.body.innerText.includes('source')`,
                  ),
                )
                .toBe(keepHighlight);
            }

            for (const operation of scenario === 'cleared sessions'
              ? [
                  'patch',
                  'snapshot',
                  'logout',
                  'snapshot logout',
                  'delete',
                  'undo',
                ]
              : []) {
              await openNotes();
              if (operation.startsWith('snapshot')) {
                await browser.evaluate(
                  `window.holdSnapshots=1;edit('${editor}','snapshot before clear ${width}')`,
                );
                await browser.waitFor(
                  'old full-book GET held',
                  'snapshotReleases.length===1',
                );
              } else if (operation === 'delete' || operation === 'undo') {
                if (operation === 'undo') {
                  await browser.evaluate(
                    `document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
                  );
                  await browser.waitFor(
                    'delete before delayed undo',
                    `document.querySelector('[data-undo-delete]:not([disabled])')`,
                  );
                }
                await browser.evaluate(
                  operation === 'delete'
                    ? `window.holdMutation='DELETE';document.querySelector('[data-delete-note="${highlight.id}"]').click()`
                    : `window.holdMutation='POST';document.querySelector('[data-undo-delete]').click()`,
                );
                await browser.waitFor(
                  'mutation succeeded but response held',
                  'window.releaseMutation',
                );
              } else {
                await browser.evaluate(
                  `window.holdPatch=true;edit('${editor}','pending before ${operation} ${width}')`,
                );
                await browser.waitFor(
                  'old PATCH held before destroying cache',
                  'window.releasePatch',
                );
                expect(service.getNote(note.id)?.body).toBe(
                  `pending before ${operation} ${width}`,
                );
              }
              if (operation.endsWith('logout')) {
                await browser.evaluate(`location.hash='#/settings/access'`);
                await browser.waitFor(
                  'settings before logout',
                  `document.body.innerText.includes('本地离线只读缓存')`,
                );
                await browser.evaluate(
                  `import('/src/lib/auth-client.ts').then(module=>module.authClient.logout())`,
                );
                expect(await browser.evaluate('cachedNotes()')).toEqual([]);
              } else await clearInSettings();
              const count = await browser.evaluate<number>(
                `events.filter(event=>event.path==='/v1/books/book_lifecycle/notes').length`,
              );
              await browser.evaluate(
                operation.startsWith('snapshot')
                  ? 'snapshotReleases.splice(0).forEach(release=>release())'
                  : operation === 'delete' || operation === 'undo'
                    ? 'window.releaseMutation()'
                    : 'window.holdPatch=false;window.releasePatch()',
              );
              await new Promise((resolve) => setTimeout(resolve, 600));
              expect
                .soft(await browser.evaluate('cachedNotes()'), operation)
                .toEqual([]);
              expect
                .soft(
                  await browser.evaluate(
                    `events.filter(event=>event.path==='/v1/books/book_lifecycle/notes').length`,
                  ),
                  operation,
                )
                .toBe(count);
              if (operation === 'delete') {
                const token = await browser.evaluate<string>(
                  'heldMutationPayload.undoToken',
                );
                service.undoDeleteNote(highlight.id, token);
              }
            }
          },
        );
      },
      90_000,
    );
  }
}
