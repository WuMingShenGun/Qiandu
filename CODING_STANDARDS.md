# Coding Standards

> Read during `/code-review` (Standards axis). Mechanical checks (`eslint`, `scripts/check-architecture.ts`, `scripts/check-build-artifacts.ts`, `p0-contract-parity.test.ts`, TypeScript strict) already guard imports, `< 500` LOC TSX files, native dialogs, ratio anchors, unused exports (including `apps/desktop`), unfiltered child-process `env`, new `fetch` doubles in `apps/web/test`, scattered `process.env.QIANDU_*` reads, forbidden reader terminology, new bare E2E `setTimeout` sleeps, OSS privacy hygiene, double-casts in HTTP routers, and build artifacts — do not re-flag what tooling enforces.

## 1. End-to-End Wiring Over Dead Helpers

- Every new algorithm, service method, or client helper introduced in a ticket must be wired to its live caller/UI path in the same change. Flag orphaned helpers, unused hooks, or unmounted panels as blocking.
- Every visible interactive button or control must perform real work or reflect a real capability gate. Hide unfinished future-stage entries instead of rendering placeholder toasts or internal milestone labels.
- When extracting interactive inputs or selects into shared components, verify every existing `useRef` focus/scroll caller stays attached to the rendered element and keeps its focus and scroll behavior.
- When a domain capability has both an initial creation/import path and a rebuild/redetect path, share the core pipeline helper and verify format parity (e.g. PDF and EPUB).
- Check new reader-facing UI copy against [GLOSSARY.md](GLOSSARY.md) for conceptual/tone alignment beyond the statically banned terms.

## 2. HTTP Boundary & Persistence Discipline

- Validate every HTTP request body, query param, and path param into domain types before calling services; malformed inputs must fail with structured `400`/`422` `ApiErrorBody`, never unhandled `500`s or raw SQLite `CHECK` errors.
- Wrap multi-step SQLite read-modify-write operations in `withImmediateTransaction`, re-read and verify preconditions inside the transaction when an update follows async I/O (`await` over network/subprocess) rather than trusting pre-`await` snapshots, compose lifecycle hooks (never overwrite caller hooks with `??`), and enforce soft-delete visibility (`deleted_at IS NULL`) consistently across direct-ID and parent-scoped endpoints.
- When a route or service introduces a new `/v1/*` endpoint or error code, update `docs/p0-api-contract.md` and `@qiandu/shared` contracts in lockstep.
- When multiple endpoints share an error code or structured `reason`, preserve operation-specific server messages or use operation-neutral fallback copy so one flow's wording never overwrites another's.
- For migrations and permanent deletion, evaluate the evidence for ownership of historical rows across callers. Check which records must survive for replay, what the purge actually removes, and whether the documented retention guarantee matches that boundary.
- When deleting, replacing, or merging entities referenced across tables (such as `book_chapters`), audit every `ON DELETE SET NULL` foreign key and JSON column in `migrations.ts` (such as `pause_point_json`, `chapter_states_json`, `allowed_chapter_ids_json`, `book_syntheses.part_chapter_id`, `graph_corrections.secondary_id`), and share one inspection helper between read preconditions and write guards.
- When a table stores cached or derived columns alongside lifecycle state (for example cached quota snapshots beside auth status or home), every state-resetting mutation (`logout`, `rebind`, `delete`) must explicitly clear or resync those dependent columns.

## 3. Secrets, Subprocesses & Runtime Isolation

- Strip `QIANDU_*` server secrets from inherited `process.env` before spawning third-party child processes.
- Register only genuine high-entropy secrets (never common literals like `true`/`localhost` or short strings) in the global `SecretRedactor` so serialized JSON responses are never corrupted.
- Spawn long-lived or external child processes in their own POSIX process group (`detached: true` on non-Windows) and wait briefly for process-group exit (`ESRCH`) after escalation to `SIGKILL` so grandchildren never leak.
- Periodic timers and fire-and-forget background tasks that spawn subprocesses, write SQLite, mutate local disk state, or open native desktop dialogs (such as auto-update checks or close prompts) must accept the shutdown `AbortSignal`, be tracked in an active set with error handling, and be aborted and awaited (`Promise.allSettled`) in `shutdown()`/`quit()` before teardown completes; flag fixed teardown sleeps in tests as shutdown-leak smells.
- Register signal/IPC shutdown handlers before awaiting async startup, and bind readiness/health polling loops to a shutdown `AbortSignal` so early termination never stalls on timeouts.
- When adding or reading columns encrypted with `master.key`, degrade decrypt mismatches cleanly (for example `hasApiKey: false` or empty env) without trusting stale masked previews.

## 4. React State, Async Races & Offline Separation

- Keep React state updaters (`setState((prev) => ...)`) strictly pure: never nest sibling `setState` calls or async IndexedDB/network writes inside an updater.
- Guard debounced autosave and async fetches with per-entity sequence numbers / `AbortSignal` / unmount checks so stale responses never clobber newer keystrokes, deleted items never emit trailing `404` error toasts over an undo bar, and inline callbacks never trigger unmount-flush effects on every re-render.
- Distinguish genuine network failures from HTTP errors (`401`/`404`/`500`): never hijack `ApiClientError` responses into offline read-only mode.
- Never share an error-swallowing background promise in a single-flight slot read by interactive callers; interactive paths need their own rejection and error handling.
- When a UI action chains sequential mutations and a later step fails after an earlier write persisted, invalidate and refresh local state so the screen matches server truth before surfacing recovery feedback.

## 5. Non-Circular, Behaviour-Focused Tests

- Prefer real temporary SQLite, real HTTP loopback servers/stubs, and real `ManualClock` time jumps over mocks. For multi-step stateful UI flows (confirm, backtrack, idempotency, reload), drive browser tests against a real loopback `createQianduServer` rather than hand-rolled fetch doubles; mocked fetch doubles validate only visual states, never client↔server contract invariants.
- Trace a capability through discovery, selection, persistence, synchronization, and execution where those entry points exist. Check that supported values and identifiers survive each boundary.
- Follow the recovery path from the screen that reports a failure, cancellation, or interruption. For destructive actions, verify the confirmation scope, partial failure feedback, and retry behavior against the current server state.
- Reproduce the original failing conditions in regression tests. For duplicate uploads, use the same bytes and verify the newly scheduled work. Review any removed scenario or weakened assertion against the user's expected outcome.
- Assert observable preconditions so tests cannot pass vacuously: verify upstream stubs actually received requests (`hits > 0`), verify logs were emitted before asserting zero secret leaks, rely on service-level secret registration rather than manually registering secrets inside the test, and when claiming to verify an intermediate persisted side effect, check that a later unconditional finalizer or recomputation does not mask whether that step actually ran.
