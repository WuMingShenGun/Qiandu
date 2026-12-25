import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_API_ROUTES, createManualClock } from '@qiandu/shared';
import { createServer } from 'vite';
import { expect, it, onTestFinished } from 'vitest';
import { createQianduServer } from '../../server/src/http/server.ts';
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

it.skipIf(!hasBrowser())(
  'confirms AGY account deletion with scope, cancel, failure recovery, and retry against current server state',
  async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-acp-pool-vite-'));
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const server = await createServer({
      root,
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'acp-account-pool-test',
          configureServer(instance) {
            instance.middlewares.use('/pool-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                `<main></main><script type="module" src="/fixture.js"></script>`,
              );
            });
          },
          resolveId(id) {
            if (id === '/fixture.js') return root + 'fixture.js';
          },
          load(id) {
            if (id !== root + 'fixture.js') return;
            return `
              import { createElement, useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import { AcpAccountPoolSection } from '/src/components/model-settings/AcpAccountPoolSection.tsx';
              import { acpClient } from '/src/lib/acp-client.ts';

              window.calls = [];
              window.serverAccounts = [
                {
                  id: 'acct-main',
                  providerId: 'acp-provider-1',
                  nickname: '主号',
                  accountLabel: 'main@example.test',
                  authHome: 'secrets/acp/acp-provider-1/accounts/acct-main',
                  isManagedAuthHome: true,
                  authStatus: 'logged_in',
                  isActive: true,
                  usageSnapshot: {
                    status: 'ok',
                    message: '已获取账号额度。',
                    fetchedAt: '2026-12-20T09:00:00.000Z',
                    groups: [
                      {
                        name: 'Gemini Models',
                        description: 'Gemini 系列模型配额',
                        buckets: [
                          {
                            window: '5h',
                            remainingFraction: 0.82,
                            resetTime: '2026-12-20T15:00:00.000Z',
                            description: '5 小时滚动窗口',
                          },
                          {
                            window: 'weekly',
                            remainingFraction: 0.45,
                            resetTime: '2026-12-25T00:00:00.000Z',
                            description: '每周配额',
                          },
                        ],
                      },
                    ],
                  },
                  usageUpdatedAt: '2026-12-20T09:00:00.000Z',
                  createdAt: '2026-12-20T09:00:00.000Z',
                  updatedAt: '2026-12-20T09:00:00.000Z',
                },
                {
                  id: 'acct-backup',
                  providerId: 'acp-provider-1',
                  nickname: '备用号',
                  accountLabel: 'backup@example.test',
                  authHome: '/srv/external-agy-backup',
                  isManagedAuthHome: false,
                  authStatus: 'logged_in',
                  isActive: false,
                  usageSnapshot: null,
                  usageUpdatedAt: null,
                  createdAt: '2026-12-20T09:05:00.000Z',
                  updatedAt: '2026-12-20T09:05:00.000Z',
                },
              ];
              window.nextDeleteFailure = null;
              window.usageCalls = [];
              window.nextUsageFailure = null;

              function makeError(status) {
                const error = new Error(
                  status === 409
                    ? '模拟冲突：账号仍被占用（409）'
                    : '模拟服务端故障（500）',
                );
                error.status = status;
                return error;
              }

              acpClient.listAccounts = async function (providerId) {
                window.calls.push('list:' + providerId);
                return {
                  providerId: providerId,
                  accounts: window.serverAccounts.map(function (account) {
                    return Object.assign({}, account);
                  }),
                };
              };

              acpClient.getAccountUsage = async function (providerId, accountId, opts) {
                window.usageCalls.push({
                  providerId: providerId,
                  accountId: accountId,
                  refresh: !!(opts && opts.refresh),
                });
                if (window.nextUsageFailure) {
                  var failureMessage = window.nextUsageFailure;
                  window.nextUsageFailure = null;
                  throw new Error(failureMessage);
                }
                var fetchedAt = '2026-12-20T10:05:00.000Z';
                var mainGroups = [
                  {
                    name: 'Gemini Models',
                    description: 'Gemini 系列模型配额',
                    buckets: [
                      {
                        window: '5h',
                        remainingFraction: 0.66,
                        resetTime: '2026-12-20T15:00:00.000Z',
                        description: '5 小时滚动窗口',
                      },
                      {
                        window: 'weekly',
                        remainingFraction: 0.33,
                        resetTime: '2026-12-25T00:00:00.000Z',
                        description: '每周配额',
                      },
                    ],
                  },
                ];
                var backupGroups = [
                  {
                    name: 'Gemini Models',
                    description: 'Gemini 系列模型配额',
                    buckets: [
                      {
                        window: '5h',
                        remainingFraction: 0.55,
                        resetTime: '2026-12-20T16:00:00.000Z',
                        description: '5 小时滚动窗口',
                      },
                      {
                        window: 'weekly',
                        remainingFraction: 0.25,
                        resetTime: '2026-12-26T00:00:00.000Z',
                        description: '每周配额',
                      },
                    ],
                  },
                ];
                var groups = accountId === 'acct-main' ? mainGroups : backupGroups;
                window.serverAccounts = window.serverAccounts.map(function (account) {
                  if (account.id !== accountId) return account;
                  return Object.assign({}, account, {
                    usageSnapshot: {
                      status: 'ok',
                      message: '已获取账号额度。',
                      fetchedAt: fetchedAt,
                      groups: groups,
                    },
                    usageUpdatedAt: fetchedAt,
                  });
                });
                return {
                  providerId: providerId,
                  accountId: accountId,
                  status: 'ok',
                  message: '已获取账号额度。',
                  fetchedAt: fetchedAt,
                  cached: false,
                  groups: groups,
                };
              };

              acpClient.deleteAccount = async function (providerId, accountId) {
                window.calls.push('delete:' + accountId);
                if (window.nextDeleteFailure) {
                  const status = window.nextDeleteFailure;
                  window.nextDeleteFailure = null;
                  throw makeError(status);
                }
                window.serverAccounts = window.serverAccounts.filter(function (account) {
                  return account.id !== accountId;
                });
                return {
                  ok: true,
                  id: accountId,
                  providerId: providerId,
                  accountId: accountId,
                  credentialsCleared: false,
                  activeAccountId: 'acct-main',
                  providerAuthStatus: 'logged_in',
                  message: '已删除 AGY 账号（外部凭据目录保持原样，未删除）。',
                };
              };

              const provider = {
                id: 'acp-provider-1',
                kind: 'acp',
                displayName: 'Antigravity CLI (agy)',
                driver: 'agy',
                command: 'agy',
                args: ['acp', '--agent', 'qiandu-chat'],
                authHome: 'secrets/acp/acp-provider-1/accounts/acct-main',
                authHomeExternal: false,
                authStatus: 'logged_in',
                accountLabel: 'main@example.test',
                envKeys: [],
                envHash: '',
                pureChat: true,
                idleTimeoutMs: 900000,
                allowFallback: false,
                maxConcurrency: 4,
                enabled: true,
                sortOrder: 0,
                running: false,
                createdAt: '2026-12-20T09:00:00.000Z',
                updatedAt: '2026-12-20T09:00:00.000Z',
              };

              function Host() {
                const busyState = useState(null);
                const busy = busyState[0];
                const setBusy = busyState[1];
                const noticeState = useState(null);
                const notice = noticeState[0];
                const setNotice = noticeState[1];
                const errorState = useState(null);
                const error = errorState[0];
                const setError = errorState[1];
                const reloadState = useState(0);
                const reloadToken = reloadState[0];
                const setReloadToken = reloadState[1];
                return createElement(
                  'div',
                  null,
                  createElement(AcpAccountPoolSection, {
                    provider: provider,
                    busy: busy !== null,
                    reloadToken: reloadToken,
                    onBusyChange: setBusy,
                    onNotice: setNotice,
                    onError: setError,
                    onReloadProvider: function () {
                      setReloadToken(function (value) {
                        return value + 1;
                      });
                    },
                  }),
                  notice ? createElement('div', { role: 'status' }, notice) : null,
                  error ? createElement('div', { role: 'alert' }, error) : null,
                );
              }

              createRoot(document.querySelector('main')).render(createElement(Host));
            `;
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(server.resolvedUrls!.local[0] + 'pool-test');
        const backupRowPresent = `(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          return !!pool &&
            pool.innerText.includes('备用号') &&
            !!pool.querySelector('button[aria-label="删除 AGY 账号 备用号"]');
        })()`;
        const openDeleteDialog = () =>
          browser.evaluate(`(() => {
            const button = document.querySelector('button[aria-label="删除 AGY 账号 备用号"]');
            if (!button) throw new Error('Delete trigger missing.');
            button.click();
          })()`);
        const clickConfirmDelete = () =>
          browser.evaluate(`(() => {
            const dialog = document.querySelector('[role="dialog"]');
            if (!dialog) throw new Error('Delete dialog missing.');
            const confirm = Array.from(dialog.querySelectorAll('button')).find(
              (button) => (button.textContent || '').includes('确认删除'),
            );
            if (!confirm) throw new Error('Confirm delete button missing.');
            if (confirm.disabled) throw new Error('Confirm delete button is disabled.');
            confirm.click();
          })()`);
        const deleteCallCount = () =>
          browser.evaluate<number>(
            `window.calls.filter((call) => call.startsWith('delete:')).length`,
          );
        const dialogOpenWithBackupAndConfirmEnabled = `(() => {
          const dialog = document.querySelector('[role="dialog"]');
          if (!dialog || !dialog.innerText.includes('备用号')) return false;
          const confirm = Array.from(dialog.querySelectorAll('button')).find(
            (button) => (button.textContent || '').includes('确认删除'),
          );
          return !!confirm && !confirm.disabled;
        })()`;

        await browser.waitFor(
          'AGY account pool list loaded',
          backupRowPresent,
          10000,
        );

        // 0a. Opening the account pool reads only persisted snapshots (zero refresh calls).
        await browser.waitFor(
          'persisted account usage rendered without refresh requests',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            if (!pool) return false;
            const rows = Array.from(pool.querySelectorAll('li'));
            const mainRow = rows.find((li) => (li.innerText || '').includes('主号'));
            const backupRow = rows.find((li) => (li.innerText || '').includes('备用号'));
            return !!mainRow && !!backupRow &&
              mainRow.innerText.includes('82%') &&
              mainRow.innerText.includes('45%') &&
              mainRow.innerText.includes('5 小时剩余') &&
              mainRow.innerText.includes('每周剩余') &&
              mainRow.innerText.includes('上次刷新时间：') &&
              backupRow.innerText.includes('尚未刷新额度') &&
              !!mainRow.querySelector('button[aria-label="刷新额度 主号"]') &&
              !!backupRow.querySelector('button[aria-label="刷新额度 备用号"]') &&
              Array.isArray(window.usageCalls) &&
              window.usageCalls.length === 0;
          })()`,
          5000,
        );

        // 0b. Manual refresh on an inactive backup account updates only that row and shows failure feedback.
        await browser.evaluate(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
            (li.innerText || '').includes('备用号'),
          );
          backupRow.querySelector('button[aria-label="刷新额度 备用号"]').click();
        })()`);
        await browser.waitFor(
          'backup account manual refresh persisted and re-rendered',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
              (li.innerText || '').includes('备用号'),
            );
            return !!backupRow &&
              backupRow.innerText.includes('55%') &&
              backupRow.innerText.includes('25%') &&
              backupRow.querySelector('button[aria-label="刷新额度 备用号"]:enabled') &&
              window.usageCalls.some((call) =>
                call.accountId === 'acct-backup' && call.refresh === true,
              );
          })()`,
          5000,
        );
        await browser.evaluate(
          'window.nextUsageFailure = "模拟刷新失败（503）"',
        );
        await browser.evaluate(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
            (li.innerText || '').includes('备用号'),
          );
          backupRow.querySelector('button[aria-label="刷新额度 备用号"]').click();
        })()`);
        await browser.waitFor(
          'manual refresh failure shown inline without blocking retry',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
              (li.innerText || '').includes('备用号'),
            );
            if (!backupRow) return false;
            const alert = backupRow.querySelector('[role="alert"]');
            return !!alert &&
              alert.innerText.includes('模拟刷新失败（503）') &&
              !!backupRow.querySelector('button[aria-label="刷新额度 备用号"]:enabled');
          })()`,
          5000,
        );
        await browser.evaluate(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
            (li.innerText || '').includes('备用号'),
          );
          backupRow.querySelector('button[aria-label="刷新额度 备用号"]').click();
        })()`);
        await browser.waitFor(
          'retry after manual refresh failure clears inline alert',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const backupRow = Array.from(pool.querySelectorAll('li')).find((li) =>
              (li.innerText || '').includes('备用号'),
            );
            return !!backupRow &&
              !backupRow.querySelector('[role="alert"]') &&
              backupRow.innerText.includes('55%');
          })()`,
          5000,
        );
        await browser.evaluate(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const mainRow = Array.from(pool.querySelectorAll('li')).find((li) =>
            (li.innerText || '').includes('主号'),
          );
          mainRow.querySelector('button[aria-label="刷新额度 主号"]').click();
        })()`);
        await browser.waitFor(
          'active account manual refresh renders updated quota',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const mainRow = Array.from(pool.querySelectorAll('li')).find((li) =>
              (li.innerText || '').includes('主号'),
            );
            return !!mainRow &&
              mainRow.innerText.includes('66%') &&
              mainRow.innerText.includes('33%') &&
              window.usageCalls.some((call) =>
                call.accountId === 'acct-main' && call.refresh === true,
              );
          })()`,
          5000,
        );

        // 1. Confirmation scope describes external mounts and automatic fallback.
        await openDeleteDialog();
        await browser.waitFor(
          'Radix delete confirmation dialog',
          `!!document.querySelector('[role="dialog"]')`,
          5000,
        );
        const dialogText = await browser.evaluate<string>(
          `document.querySelector('[role="dialog"]').innerText`,
        );
        expect(dialogText).toContain('删除 AGY 账号');
        expect(dialogText).toContain('备用号');
        expect(dialogText).toContain('外部挂载目录不会被删除');
        expect(dialogText).toContain('自动回退到下一个已登录账号');

        // 2. Cancel closes the dialog without calling DELETE.
        await browser.evaluate(`(() => {
          const dialog = document.querySelector('[role="dialog"]');
          const cancel = Array.from(dialog.querySelectorAll('button')).find(
            (button) => (button.textContent || '').trim() === '取消',
          );
          if (!cancel) throw new Error('Cancel button missing.');
          cancel.click();
        })()`);
        await browser.waitFor(
          'delete dialog closed after cancel',
          `!document.querySelector('[role="dialog"]')`,
          5000,
        );
        expect(await deleteCallCount()).toBe(0);
        expect(await browser.evaluate(backupRowPresent)).toBe(true);

        // 3. A 500 failure surfaces the error, keeps the dialog open, and re-enables confirm.
        await openDeleteDialog();
        await browser.waitFor(
          'reopened delete dialog',
          `!!document.querySelector('[role="dialog"]')`,
          5000,
        );
        await browser.evaluate('window.nextDeleteFailure = 500');
        await clickConfirmDelete();
        await browser.waitFor(
          '500 delete failure notice',
          `(() => {
            const alert = document.querySelector('[role="alert"]');
            return !!alert && alert.innerText.includes('模拟服务端故障（500）');
          })()`,
          5000,
        );
        await browser.waitFor(
          'delete dialog retained with confirm re-enabled after 500',
          dialogOpenWithBackupAndConfirmEnabled,
          5000,
        );
        expect(await deleteCallCount()).toBe(1);
        expect(await browser.evaluate(backupRowPresent)).toBe(true);

        // 4. A 409 conflict also keeps the dialog open with an updated error notice and retry enabled.
        await browser.evaluate('window.nextDeleteFailure = 409');
        await clickConfirmDelete();
        await browser.waitFor(
          '409 delete conflict notice',
          `(() => {
            const alert = document.querySelector('[role="alert"]');
            return !!alert && alert.innerText.includes('模拟冲突：账号仍被占用（409）');
          })()`,
          5000,
        );
        await browser.waitFor(
          'delete dialog retained with confirm re-enabled after 409',
          dialogOpenWithBackupAndConfirmEnabled,
          5000,
        );
        expect(await deleteCallCount()).toBe(2);
        expect(await browser.evaluate(backupRowPresent)).toBe(true);

        // 5. Retrying against current server state succeeds cleanly and refreshes the pool.
        await clickConfirmDelete();
        await browser.waitFor(
          'delete dialog closed after successful retry',
          `!document.querySelector('[role="dialog"]')`,
          5000,
        );
        await browser.waitFor(
          'delete success notice and refreshed pool list',
          `(() => {
            const status = document.querySelector('[role="status"]');
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            return !!status &&
              status.innerText.includes('已删除 AGY 账号') &&
              !!pool &&
              !pool.innerText.includes('备用号') &&
              pool.innerText.includes('主号');
          })()`,
          5000,
        );
        expect(await deleteCallCount()).toBe(3);
        expect(
          await browser.evaluate(
            `window.serverAccounts.map((account) => account.id)`,
          ),
        ).toEqual(['acct-main']);
        expect(
          await browser.evaluate(
            `document.querySelector('[role="alert"]') === null`,
          ),
        ).toBe(true);
        expect(browser.getErrors()).toEqual([]);
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  },
  30000,
);

it.skipIf(!hasBrowser())(
  'omits duplicate provider usage panel and keeps account activate controls and quota refresh wired',
  async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const cacheDir = mkdtempSync(
      resolve(tmpdir(), 'acp-provider-usage-sync-vite-'),
    );
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const server = await createServer({
      root,
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'acp-provider-usage-sync-test',
          configureServer(instance) {
            instance.middlewares.use('/provider-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                `<main></main><script type="module" src="/fixture.js"></script>`,
              );
            });
          },
          resolveId(id) {
            if (id === '/fixture.js') return root + 'fixture.js';
          },
          load(id) {
            if (id !== root + 'fixture.js') return;
            return `
              import { createElement, useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import { AcpProviderSection } from '/src/components/model-settings/AcpProviderSection.tsx';
              import { acpClient } from '/src/lib/acp-client.ts';

              window.calls = [];
              window.provider = {
                id: 'acp-provider-1',
                kind: 'acp',
                displayName: 'Antigravity CLI (agy)',
                driver: 'agy',
                command: 'agy',
                args: ['acp', '--agent', 'qiandu-chat'],
                authHome: 'secrets/acp/acp-provider-1/accounts/acct-main',
                authHomeExternal: false,
                authStatus: 'logged_in',
                accountLabel: 'main@example.test',
                envKeys: [],
                envHash: '',
                pureChat: true,
                idleTimeoutMs: 900000,
                allowFallback: false,
                maxConcurrency: 4,
                enabled: true,
                sortOrder: 0,
                running: false,
                createdAt: '2026-12-20T09:00:00.000Z',
                updatedAt: '2026-12-20T09:00:00.000Z',
              };
              window.accounts = [
                {
                  id: 'acct-main',
                  providerId: 'acp-provider-1',
                  nickname: '主号',
                  accountLabel: 'main@example.test',
                  authHome: 'secrets/acp/acp-provider-1/accounts/acct-main',
                  isManagedAuthHome: true,
                  authStatus: 'logged_in',
                  isActive: true,
                  usageSnapshot: {
                    status: 'ok',
                    message: '已获取账号额度。',
                    fetchedAt: '2026-12-20T09:00:00.000Z',
                    groups: [
                      {
                        name: 'Gemini Models',
                        description: 'Gemini 系列模型配额',
                        buckets: [
                          {
                            window: '5h',
                            remainingFraction: 0.82,
                            resetTime: '2026-12-20T15:00:00.000Z',
                            description: '5 小时滚动窗口',
                          },
                          {
                            window: 'weekly',
                            remainingFraction: 0.45,
                            resetTime: '2026-12-25T00:00:00.000Z',
                            description: '每周配额',
                          },
                        ],
                      },
                    ],
                  },
                  usageUpdatedAt: '2026-12-20T09:00:00.000Z',
                  createdAt: '2026-12-20T09:00:00.000Z',
                  updatedAt: '2026-12-20T09:00:00.000Z',
                },
                {
                  id: 'acct-backup',
                  providerId: 'acp-provider-1',
                  nickname: '备用号',
                  accountLabel: 'backup@example.test',
                  authHome:
                    'secrets/acp/acp-provider-1/accounts/acct-backup',
                  isManagedAuthHome: true,
                  authStatus: 'logged_in',
                  isActive: false,
                  usageSnapshot: null,
                  usageUpdatedAt: null,
                  createdAt: '2026-12-20T09:05:00.000Z',
                  updatedAt: '2026-12-20T09:05:00.000Z',
                },
                {
                  id: 'acct-expired',
                  providerId: 'acp-provider-1',
                  nickname: '过期号',
                  accountLabel: 'expired@example.test',
                  authHome: '/srv/external-agy-expired',
                  isManagedAuthHome: false,
                  authStatus: 'expired',
                  isActive: false,
                  usageSnapshot: null,
                  usageUpdatedAt: null,
                  createdAt: '2026-12-20T09:10:00.000Z',
                  updatedAt: '2026-12-20T09:10:00.000Z',
                },
                {
                  id: 'acct-logged-out',
                  providerId: 'acp-provider-1',
                  nickname: '未登录号',
                  accountLabel: null,
                  authHome:
                    'secrets/acp/acp-provider-1/accounts/acct-logged-out',
                  isManagedAuthHome: true,
                  authStatus: 'logged_out',
                  isActive: false,
                  usageSnapshot: null,
                  usageUpdatedAt: null,
                  createdAt: '2026-12-20T09:15:00.000Z',
                  updatedAt: '2026-12-20T09:15:00.000Z',
                },
                {
                  id: 'acct-logging',
                  providerId: 'acp-provider-1',
                  nickname: '登录中号',
                  accountLabel: 'logging@example.test',
                  authHome:
                    'secrets/acp/acp-provider-1/accounts/acct-logging',
                  isManagedAuthHome: true,
                  authStatus: 'logging_in',
                  isActive: false,
                  usageSnapshot: null,
                  usageUpdatedAt: null,
                  createdAt: '2026-12-20T09:20:00.000Z',
                  updatedAt: '2026-12-20T09:20:00.000Z',
                },
              ];
              acpClient.listPresets = async function () {
                window.calls.push('presets');
                return { presets: [] };
              };
              acpClient.listProviders = async function () {
                window.calls.push('providers');
                return { providers: [Object.assign({}, window.provider)] };
              };
              acpClient.listAccounts = async function (providerId) {
                window.calls.push('accounts:' + providerId);
                return {
                  providerId: providerId,
                  accounts: window.accounts.map(function (account) {
                    return Object.assign({}, account);
                  }),
                };
              };
              acpClient.getUsage = async function (providerId) {
                window.calls.push('providerUsage:' + providerId);
                return {
                  providerId: providerId,
                  accountId: 'acct-main',
                  status: 'not_logged_in',
                  message: '当前 ACP 接入点尚未登录或登录已过期，请先完成 OAuth 登录。',
                  fetchedAt: '2026-12-20T10:00:00.000Z',
                  cached: false,
                  groups: [],
                };
              };
              acpClient.getAccountUsage = async function (providerId, accountId, opts) {
                var refresh = !!(opts && opts.refresh);
                window.calls.push(
                  'accountUsage:' + accountId + (refresh ? ':refresh' : ':cached'),
                );
                if (!refresh) {
                  return {
                    providerId: providerId,
                    accountId: accountId,
                    status: 'not_fetched',
                    message: '尚未刷新额度，点击「刷新额度」获取最新数据。',
                    fetchedAt: null,
                    cached: false,
                    groups: [],
                  };
                }
                var message = '当前 AGY 账号登录已过期，请先重新完成 OAuth 登录或校验已有凭据目录。';
                var fetchedAt = '2026-12-20T10:05:00.000Z';
                window.provider = Object.assign({}, window.provider, {
                  authStatus: 'expired',
                });
                window.accounts = window.accounts.map(function (account) {
                  return Object.assign({}, account, {
                    authStatus: 'expired',
                    usageSnapshot: {
                      status: 'not_logged_in',
                      message: message,
                      fetchedAt: fetchedAt,
                      groups: [],
                    },
                    usageUpdatedAt: fetchedAt,
                  });
                });
                return {
                  providerId: providerId,
                  accountId: accountId,
                  status: 'not_logged_in',
                  message: message,
                  fetchedAt: fetchedAt,
                  cached: false,
                  groups: [],
                };
              };
              acpClient.activateAccount = async function (providerId, accountId) {
                window.calls.push('activate:' + accountId);
                throw new Error('测试不得触发真实切号。');
              };

              function Host() {
                const busyState = useState(null);
                const noticeState = useState(null);
                const errorState = useState(null);
                return createElement(AcpProviderSection, {
                  formVersion: 0,
                  ordered: [window.provider],
                  expandedId: null,
                  onExpand: function () {},
                  renderHttp: function () { return null; },
                  renderCatalog: function () { return null; },
                  onMove: function () {},
                  showForm: false,
                  onEdit: function () {},
                  onClose: function () {},
                  reloadTick: 0,
                  busy: busyState[0] !== null,
                  onBusyChange: busyState[1],
                  onNotice: noticeState[1],
                  onError: errorState[1],
                  onCatalogChanged: function () {},
                });
              }
              createRoot(document.querySelector('main')).render(createElement(Host));
            `;
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(server.resolvedUrls!.local[0] + 'provider-test');
        await browser.waitFor(
          'provider card and five account rows loaded',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            return !!pool &&
              pool.querySelectorAll('li[data-account-id]').length === 5 &&
              window.calls.includes('providers') &&
              window.calls.includes('accounts:acp-provider-1');
          })()`,
          10000,
        );
        const initial = await browser.evaluate<{
          outerUsagePanelCount: number;
          perAccountUsageLabels: string[];
          rowCount: number;
          providerUsageCalls: string[];
          accountUsageCalls: string[];
          activateCalls: string[];
          mainUsageText: string;
          buttons: Record<
            string,
            {
              exists: boolean;
              disabled: boolean;
              title: string;
              describedBy: string | null;
              hintText: string | null;
              hasActiveBadge: boolean;
            }
          >;
        }>(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const rows = Array.from(
            pool ? pool.querySelectorAll('li[data-account-id]') : [],
          );
          const buttons = {};
          for (const row of rows) {
            const id = row.getAttribute('data-account-id');
            const button = row.querySelector(
              'button[aria-label^="设为当前使用 "]',
            );
            const describedBy = button
              ? button.getAttribute('aria-describedby')
              : null;
            const hint = describedBy
              ? document.getElementById(describedBy)
              : null;
            buttons[id] = {
              exists: !!button,
              disabled: button ? button.disabled : false,
              title: button ? button.getAttribute('title') || '' : '',
              describedBy: describedBy,
              hintText: hint ? hint.innerText : null,
              hasActiveBadge: Array.from(row.querySelectorAll('span')).some(
                function (span) {
                  return (span.textContent || '').trim() === '当前使用';
                },
              ),
            };
          }
          const mainRow = pool
            ? pool.querySelector('li[data-account-id="acct-main"]')
            : null;
          const mainUsage = mainRow
            ? mainRow.querySelector('section[aria-label^="账号额度 "]')
            : null;
          return {
            outerUsagePanelCount: document.querySelectorAll(
              'section[aria-label="账号额度"]',
            ).length,
            perAccountUsageLabels: Array.from(
              pool
                ? pool.querySelectorAll('section[aria-label^="账号额度 "]')
                : [],
            ).map(function (el) {
              return el.getAttribute('aria-label');
            }),
            rowCount: rows.length,
            providerUsageCalls: window.calls.filter(function (call) {
              return call.indexOf('providerUsage:') === 0;
            }),
            accountUsageCalls: window.calls.filter(function (call) {
              return call.indexOf('accountUsage:') === 0;
            }),
            activateCalls: window.calls.filter(function (call) {
              return call.indexOf('activate:') === 0;
            }),
            mainUsageText: mainUsage ? mainUsage.innerText : '',
            buttons: buttons,
          };
        })()`);

        expect(initial.outerUsagePanelCount).toBe(0);
        expect(initial.rowCount).toBe(5);
        expect(initial.perAccountUsageLabels).toEqual([
          '账号额度 主号',
          '账号额度 备用号',
          '账号额度 过期号',
          '账号额度 未登录号',
          '账号额度 登录中号',
        ]);
        expect(initial.providerUsageCalls).toEqual([]);
        expect(initial.accountUsageCalls).toEqual([]);
        expect(initial.activateCalls).toEqual([]);
        expect(initial.mainUsageText).toContain('82%');
        expect(initial.mainUsageText).toContain('45%');
        expect(initial.mainUsageText).toContain('上次刷新时间：');

        const expiredMessage =
          '该账号登录已过期，请先重新完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
        const loggedOutMessage =
          '该账号未登录，请先完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
        const loggingMessage =
          '该账号正在 OAuth 登录中，请先完成当前登录后再设为当前使用。';

        expect(initial.buttons['acct-main']).toMatchObject({
          exists: true,
          disabled: true,
          title: '当前正在使用此账号。',
          describedBy: null,
          hintText: null,
          hasActiveBadge: true,
        });
        expect(initial.buttons['acct-backup']).toMatchObject({
          exists: true,
          disabled: false,
          title: '点击将此账号设为当前使用。',
          describedBy: null,
          hintText: null,
          hasActiveBadge: false,
        });
        expect(initial.buttons['acct-expired']).toMatchObject({
          exists: true,
          disabled: true,
          title: expiredMessage,
          describedBy: 'acp-account-activate-hint-acct-expired',
          hintText: expiredMessage,
          hasActiveBadge: false,
        });
        expect(initial.buttons['acct-logged-out']).toMatchObject({
          exists: true,
          disabled: true,
          title: loggedOutMessage,
          describedBy: 'acp-account-activate-hint-acct-logged-out',
          hintText: loggedOutMessage,
          hasActiveBadge: false,
        });
        expect(initial.buttons['acct-logging']).toMatchObject({
          exists: true,
          disabled: true,
          title: loggingMessage,
          describedBy: 'acp-account-activate-hint-acct-logging',
          hintText: loggingMessage,
          hasActiveBadge: false,
        });

        const beforeProviders = await browser.evaluate<number>(
          `window.calls.filter((call) => call === 'providers').length`,
        );
        const beforeAccounts = await browser.evaluate<number>(
          `window.calls.filter((call) => call.startsWith('accounts:')).length`,
        );
        await browser.evaluate(`(() => {
          const button = document.querySelector(
            'li[data-account-id="acct-main"] button[aria-label="刷新额度 主号"]',
          );
          if (!button) throw new Error('Main account refresh button missing.');
          if (button.disabled) throw new Error('Main account refresh button disabled.');
          button.click();
        })()`);
        await browser.waitFor(
          'per-account quota refresh syncs provider badge and account pool rows without outer panel',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const card = pool ? pool.closest('li') : null;
            if (!pool || !card) return false;
            const text = card.innerText;
            return document.querySelectorAll(
                'section[aria-label="账号额度"]',
              ).length === 0 &&
              window.calls.includes('accountUsage:acct-main:refresh') &&
              window.calls.filter((call) => call === 'providers').length > ${beforeProviders} &&
              window.calls.filter((call) => call.startsWith('accounts:')).length > ${beforeAccounts} &&
              text.includes('登录已过期') &&
              !text.includes('已登录') &&
              text.includes('当前 AGY 账号登录已过期，请先重新完成 OAuth 登录或校验已有凭据目录。');
          })()`,
          5000,
        );

        const after = await browser.evaluate<{
          cardText: string;
          outerUsagePanelCount: number;
          buttons: Record<
            string,
            { disabled: boolean; title: string; hintText: string | null }
          >;
          providerUsageCalls: string[];
          activateCalls: string[];
        }>(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const card = pool ? pool.closest('li') : null;
          const buttons = {};
          const rows = Array.from(
            pool ? pool.querySelectorAll('li[data-account-id]') : [],
          );
          for (const row of rows) {
            const id = row.getAttribute('data-account-id');
            const button = row.querySelector(
              'button[aria-label^="设为当前使用 "]',
            );
            const describedBy = button
              ? button.getAttribute('aria-describedby')
              : null;
            const hint = describedBy
              ? document.getElementById(describedBy)
              : null;
            buttons[id] = {
              disabled: button ? button.disabled : false,
              title: button ? button.getAttribute('title') || '' : '',
              hintText: hint ? hint.innerText : null,
            };
          }
          return {
            cardText: card ? card.innerText : '',
            outerUsagePanelCount: document.querySelectorAll(
              'section[aria-label="账号额度"]',
            ).length,
            buttons: buttons,
            providerUsageCalls: window.calls.filter(function (call) {
              return call.indexOf('providerUsage:') === 0;
            }),
            activateCalls: window.calls.filter(function (call) {
              return call.indexOf('activate:') === 0;
            }),
          };
        })()`);

        expect(after.outerUsagePanelCount).toBe(0);
        expect(after.cardText).toContain('登录已过期');
        expect(after.cardText).not.toContain('已登录');
        expect(after.buttons['acct-main']).toEqual({
          disabled: true,
          title: '当前正在使用此账号。',
          hintText: null,
        });
        for (const accountId of [
          'acct-backup',
          'acct-expired',
          'acct-logged-out',
          'acct-logging',
        ]) {
          expect(after.buttons[accountId]).toEqual({
            disabled: true,
            title: expiredMessage,
            hintText: expiredMessage,
          });
        }
        expect(after.providerUsageCalls).toEqual([]);
        expect(after.activateCalls).toEqual([]);
        expect(browser.getErrors()).toEqual([]);
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  },
  30000,
);

it.skipIf(!hasBrowser())(
  'renames default and added ACP accounts inline with reload persistence and keeps authHome editing separate',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-acp-rename-e2e-'));
    const externalDir = mkdtempSync(resolve(tmpdir(), 'qiandu-acp-ext-auth-'));
    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(externalDir, { recursive: true, force: true });
    });

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-25T03:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        watch: null,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });

    try {
      const createProviderRes = await fetch(
        `${url}${ACP_API_ROUTES.providers}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            driver: 'agy',
            displayName: 'ACP 内联重命名测试接入点',
          }),
        },
      );
      expect(createProviderRes.status).toBe(201);

      await vite.listen();
      const browser = await CdpBrowser.launch();
      try {
        const settingsUrl = `${vite.resolvedUrls!.local[0]}#/settings/models`;
        await browser.navigate(settingsUrl);

        await browser.waitFor(
          'AGY account pool renders default account with inline rename and authHome controls',
          `(() => {
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            if (!pool) return false;
            const renameBtn = pool.querySelector('button[aria-label="重命名账号 默认账号"]');
            const authHomeBtn = pool.querySelector('button[aria-label="修改凭据目录 默认账号"]');
            const hasPencil = !!renameBtn && !!renameBtn.querySelector('svg');
            return hasPencil && !!authHomeBtn && !pool.innerText.includes('编辑备注');
          })()`,
          15000,
        );

        const defaultAccountId = await browser.evaluate<string>(`(() => {
          const li = document.querySelector('section[aria-label="AGY 账号池"] li[data-account-id]');
          if (!li) throw new Error('Default account row missing');
          return li.getAttribute('data-account-id');
        })()`);

        const setInputValue = (selector: string, value: string) =>
          browser.evaluate(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error('Missing input: ' + ${JSON.stringify(selector)});
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);

        // 1. Esc cancels inline rename without mutating display name.
        await browser.evaluate(
          `document.querySelector('button[aria-label="重命名账号 默认账号"]').click()`,
        );
        await browser.waitFor(
          'inline rename input shown for default account',
          `!!document.querySelector('input[aria-label="账号名称 默认账号"]')`,
          5000,
        );
        await setInputValue('input[aria-label="账号名称 默认账号"]', '临时名');
        await browser.evaluate(`(() => {
          const input = document.querySelector('input[aria-label="账号名称 默认账号"]');
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        })()`);
        await browser.waitFor(
          'Esc exits inline rename and retains 默认账号',
          `!document.querySelector('input[aria-label="账号名称 默认账号"]') &&
            !!document.querySelector('button[aria-label="重命名账号 默认账号"]')`,
          5000,
        );

        // 2. Enter submits inline rename and persists across full page reload.
        await browser.evaluate(
          `document.querySelector('button[aria-label="重命名账号 默认账号"]').click()`,
        );
        await browser.waitFor(
          'inline rename input reopened',
          `!!document.querySelector('input[aria-label="账号名称 默认账号"]')`,
          5000,
        );
        await setInputValue('input[aria-label="账号名称 默认账号"]', '主力号');
        await browser.evaluate(`(() => {
          const form = document.querySelector('input[aria-label="账号名称 默认账号"]').closest('form');
          form.requestSubmit();
        })()`);
        await browser.waitFor(
          'default account renamed immediately to 主力号',
          `(() => {
            const row = document.querySelector('li[data-account-id="${defaultAccountId}"]');
            return !!row &&
              !!row.querySelector('button[aria-label="重命名账号 主力号"]') &&
              !!row.querySelector('button[aria-label="设为当前使用 主力号"]');
          })()`,
          5000,
        );

        await browser.navigate('about:blank');
        await browser.navigate(settingsUrl);
        await browser.waitFor(
          '主力号 persists after full reload',
          `!!document.querySelector('li[data-account-id="${defaultAccountId}"] button[aria-label="重命名账号 主力号"]')`,
          15000,
        );

        // 3. Clearing the name falls back smoothly to 默认账号.
        await browser.evaluate(
          `document.querySelector('button[aria-label="重命名账号 主力号"]').click()`,
        );
        await browser.waitFor(
          'inline rename input shown for 主力号',
          `!!document.querySelector('input[aria-label="账号名称 主力号"]')`,
          5000,
        );
        await setInputValue('input[aria-label="账号名称 主力号"]', '');
        await browser.evaluate(
          `document.querySelector('button[aria-label="保存账号名称 主力号"]').click()`,
        );
        await browser.waitFor(
          'cleared nickname falls back to 默认账号 and pool settles',
          `(() => {
            const renameBtn = document.querySelector('li[data-account-id="${defaultAccountId}"] button[aria-label="重命名账号 默认账号"]:not(:disabled)');
            const pool = document.querySelector('section[aria-label="AGY 账号池"]');
            const addBtn = pool
              ? Array.from(pool.querySelectorAll('button')).find((b) =>
                  (b.textContent || '').includes('添加 AGY 账号'),
                )
              : null;
            return !!renameBtn && !!addBtn && !addBtn.disabled;
          })()`,
          5000,
        );

        // 4. Add-account form keeps nickname as the first field; added account can be renamed and authHome updated independently.
        await browser.evaluate(`(() => {
          const pool = document.querySelector('section[aria-label="AGY 账号池"]');
          const addBtn = Array.from(pool.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('添加 AGY 账号'),
          );
          if (!addBtn) throw new Error('Add account button missing');
          addBtn.click();
        })()`);
        await browser.waitFor(
          'add account form opened with nickname first',
          `(() => {
            const form = document.querySelector('form[aria-label="添加 AGY 账号表单"]');
            if (!form) return false;
            const firstInput = form.querySelector('input');
            return !!firstInput && firstInput.getAttribute('aria-label') === '新账号备注名';
          })()`,
          5000,
        );
        await setInputValue('input[aria-label="新账号备注名"]', '备用工作号');
        await browser.evaluate(`(() => {
          const form = document.querySelector('form[aria-label="添加 AGY 账号表单"]');
          form.requestSubmit();
        })()`);
        await browser.waitFor(
          'added account appears with enabled rename entry',
          `!!document.querySelector('button[aria-label="重命名账号 备用工作号"]:not(:disabled)')`,
          5000,
        );

        // Rename the added account inline.
        await browser.evaluate(
          `document.querySelector('button[aria-label="重命名账号 备用工作号"]').click()`,
        );
        await browser.waitFor(
          'inline rename input shown for added account',
          `!!document.querySelector('input[aria-label="账号名称 备用工作号"]')`,
          5000,
        );
        await setInputValue(
          'input[aria-label="账号名称 备用工作号"]',
          '备用二号',
        );
        await browser.evaluate(
          `document.querySelector('button[aria-label="保存账号名称 备用工作号"]').click()`,
        );
        await browser.waitFor(
          'added account renamed to 备用二号',
          `!!document.querySelector('button[aria-label="重命名账号 备用二号"]:not(:disabled)')`,
          5000,
        );

        // Update external authHome via dedicated 修改目录 entry without losing nickname.
        await browser.evaluate(
          `document.querySelector('button[aria-label="修改凭据目录 备用二号"]').click()`,
        );
        await browser.waitFor(
          'authHome editor opened for 备用二号',
          `!!document.querySelector('input[aria-label="凭据目录 备用二号"]')`,
          5000,
        );
        await setInputValue(
          'input[aria-label="凭据目录 备用二号"]',
          externalDir,
        );
        await browser.evaluate(`(() => {
          const form = document.querySelector('input[aria-label="凭据目录 备用二号"]').closest('form');
          form.requestSubmit();
        })()`);
        await browser.waitFor(
          'updated authHome displayed while keeping nickname',
          `(() => {
            const btn = document.querySelector('button[aria-label="重命名账号 备用二号"]');
            const row = btn ? btn.closest('li[data-account-id]') : null;
            return !!row &&
              row.innerText.includes(${JSON.stringify(externalDir)}) &&
              row.innerText.includes('外部挂载目录');
          })()`,
          5000,
        );

        // Reload and verify both nickname and external authHome persisted in SQLite.
        await browser.navigate('about:blank');
        await browser.navigate(settingsUrl);
        await browser.waitFor(
          'renamed account and external authHome persist after reload',
          `(() => {
            const defaultBtn = document.querySelector('li[data-account-id="${defaultAccountId}"] button[aria-label="重命名账号 默认账号"]');
            const backupBtn = document.querySelector('button[aria-label="重命名账号 备用二号"]');
            const backupRow = backupBtn ? backupBtn.closest('li[data-account-id]') : null;
            return !!defaultBtn &&
              !!backupRow &&
              backupRow.innerText.includes(${JSON.stringify(externalDir)}) &&
              backupRow.innerText.includes('外部挂载目录');
          })()`,
          15000,
        );

        expect(browser.getErrors()).toEqual([]);
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await vite.close();
      await server.stop();
    }
  },
  60000,
);
