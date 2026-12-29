# Verification

Use Node 24 and the pnpm version pinned in `package.json`. In a new worktree run `pnpm install --frozen-lockfile && pnpm build:shared`. For browser coverage install Chromium or Chrome, `pdftoppm` and CJK fonts. Set `QIANDU_CHROMIUM_BIN` if the browser is outside the usual paths.

| Command                                                            | Scope                                                                                                                                                                                                                                                              | Writes build outputs |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| `pnpm check`                                                       | Build shared once, typecheck, lint including architecture, build both apps and check artifacts, run Vitest                                                                                                                                                         | Yes                  |
| `pnpm check:fast`                                                  | Typecheck, lint, and tests related to staged and working changes. Non-contract doc-only edits skip Vitest; narrow mappings cover contract docs, shared source, `apps/web/vite.config.ts`, and version-only `package.json` edits; broad inputs trigger full Vitest. | Shared as needed     |
| `pnpm check:worker`                                                | Core checks and P0, P1, P2, P3 in order. A local worker without a detected browser reports a skip                                                                                                                                                                  | Yes                  |
| `pnpm check:full`                                                  | Same sequence with all four browser suites required                                                                                                                                                                                                                | Yes                  |
| `pnpm check:browser`                                               | All four suites against existing artifacts                                                                                                                                                                                                                         | No                   |
| `pnpm check:review apps/server/test/review-queue.test.ts --e2e=p3` | One or more test files, browser suites, or both                                                                                                                                                                                                                    | No                   |
| `pnpm check:review --static [file.test.ts] [--e2e=p0\|p1\|p2\|p3]` | Read-only typecheck, lint (including architecture), and Prettier check, plus any specified test files or browser suites                                                                                                                                            | No                   |
| `pnpm check:contracts`                                             | Contract parity, generated index and negative examples                                                                                                                                                                                                             | No                   |
| `pnpm check:api`                                                   | Build shared, generate the endpoint index, and verify API contracts                                                                                                                                                                                                | Shared               |
| `pnpm check:api --readonly`                                        | Verify existing shared artifacts, check `docs/api-endpoints.md` in memory, and run contract parity (for reviewers)                                                                                                                                                 | No                   |

Run review commands in the delivery worktree. Use `pnpm build:shared` for review tests and `pnpm build` for browser suites when artifacts are stale. The verifier checks source and artifact fingerprints before reusing builds. CI independently builds and checks all suites, transferring fingerprinted artifacts to the browser job. The pre-commit hook formats staged files and verifies affected code. Local `check`, `check:full`, `check:fast`, and `commit` reuse completed `core`/`full` receipts (local or cross-worktree shared) when inputs and artifacts match; `commit` skips reuse when unstaged tracked edits exist (`git diff --name-only` is non-empty).

Parallel ticket workers should prefer `pnpm check:fast` and `pnpm check:review --static <targets>`, reserving `pnpm check:full` for the integration branch. Narrow `check:fast`/`commit` mappings avoid full Vitest for:

- `docs/p0-api-contract.md` and `docs/api-endpoints.md` -> `apps/server/test/p0-contract-parity.test.ts`
- `packages/shared/src/**/*.ts` -> rebuilds shared, runs `vitest related` on the changed file plus `apps/server/test/p0-contract-parity.test.ts`
- `apps/web/vite.config.ts` -> builds app dist and runs `apps/web/test/settings-app-version.test.ts`
- Version-only `package.json` / `(apps|packages)/*/package.json` edits -> builds app dist and runs `scripts/bump-version.test.ts`, `scripts/architecture-gate.test.ts`, `scripts/package-win.test.ts`, `scripts/verify-win-zip.test.ts`, and `apps/web/test/settings-app-version.test.ts` (any non-`version` field change stays broad)

`scripts/verify.ts` runs Vitest with one worker and module caches disabled. Each invocation gets a temporary directory under the home directory or `QIANDU_TMP_ROOT`. Pick a writable parent visible to Chromium. Each Vite harness needs its own `cacheDir`. Use synthetic books, temporary SQLite, loopback stubs and mock ACP. Real ACP stays opt-in outside these gates.

Multiple review readers can share one worktree. The verifier rejects overlapping writers or a writer and readers. Direct `pnpm build`, `typecheck`, `test` and `test:e2e*` commands bypass this lock and rebuild outputs. After an interruption, check the PID in `node_modules/.qiandu-check/build` or `read-<pid>` and any remaining child processes before removing a stale lease. Across sibling worktrees outside CI (`!CI`), `commit`/`fast`/`core`/`worker`/`full` serialize via a cross-worktree host lock in the shared `.git` dir (`qiandu-verify-host.lock`; 40 min timeout with 15s `updatedAt` heartbeat and 30s wait-progress logs; opt out with `QIANDU_VERIFY_NO_HOST_LOCK=1`) to prevent sibling runs from OOM-ing the host; release version bumps should always use `pnpm version:bump <x.y.z>`.

`pnpm typecheck:source` typechecks `apps/web/test/` through `apps/web/tsconfig.test.json`. In new browser tests prefer `.tsx` fixture modules over inline JS template strings so TypeScript, ESLint and Prettier check them mechanically. When asserting async browser mutations, wait on settled response/DOM state rather than pre-fetch request counters.

## Async regression cases

Choose rows that match the change. In `apps/server/test/controlled-io.ts`, `holdRequest()` exposes `started`, `release`, `canceled` and `calls` for one controlled response. Pass the signal to `handle` when testing cancellation. Use `using failure = blockWrites(db, table)` on the writing connection, check `attempts`, then call `restore()` before retrying. Its temporary trigger is also dropped on disposal.

| Interleaving                                   | Evidence and example                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Release an old response after a newer edit     | Manual category survives in `apps/server/src/http/note-background-ai.test.ts`                   |
| Revoke permission while work is pending        | Cancellation and unchanged results in `apps/server/src/http/retrieval.test.ts`                  |
| Navigate away or unmount with a pending update | Late responses in `apps/web/test/notes-page-lifecycle-*.test.ts`                                |
| A different window commits or clears data      | Snapshot ordering in `apps/web/src/lib/offline-cache.test.ts` and logout in the lifecycle suite |
| Fail a local write, restore and restart        | Persisted index and outbound counts in `apps/server/src/http/retrieval.test.ts`                 |
| Retry an ID during or after a request          | Payload identity, message pairing and usage in `apps/server/src/http/chat.test.ts`              |

`historicalLibrary(8 | 9)` builds a temporary database using migrations through that version. The stored gateway hashes are fixed examples from the normalization at `a9a8e34`. Keep them independent of the current encoder. `apps/server/test/historical-library.test.ts` checks snapshots, replay, mismatches, deletion, restart and usage. Live request races belong in the HTTP suites. Document any retained gateway copies separately from book-owned rows when assessing deletion.

## API edits

Before writing specs or client code, consult [docs/api-endpoints.md](../api-endpoints.md) as the single source of truth for live route paths. Update the route, [API contract](../p0-api-contract.md) and independent expectations in `apps/server/test/endpoint-contracts.ts`. Run `pnpm contracts:generate` to refresh [the endpoint index](../api-endpoints.md), then `pnpm check:contracts`. Add a targeted mutation in `apps/server/test/contract-mutations.ts` for each previously undetected discrepancy. The test must change the intended text and fail on the corresponding assertion. Keep runtime HTTP checks for behavior the catalogue cannot express.

## Literal edits and service diagnostics

- Run `pnpm agent:edit --help` for literal file replacement, line reads and patches read from files or stdin. Check the resulting diff before validation.
- Run `pnpm diagnose:network --help`, `pnpm diagnose:provider --help` or `pnpm diagnose:ocr --help` for structured probe output. Provider and OCR diagnostics use the configured server's test API. Use a controlled endpoint and synthetic inputs for regression tests.
