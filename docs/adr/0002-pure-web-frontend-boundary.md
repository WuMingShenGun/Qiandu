# 0002: Pure Web Frontend Boundary and Optional Thin Desktop Shell

The frontend (`apps/web`) is strictly a pure Web application (React 19, Vite, Tailwind CSS, Radix UI, Lucide) using hash routing and communicating with the personal server exclusively through asynchronous HTTP/SSE contracts defined in `@qiandu/shared`. Business code is forbidden from importing Node built-ins, Electron APIs, or native database drivers, and must never branch on `isElectron`; any desktop shell is restricted to shell-level concerns only and loads the identical Web build. The shell's scope is defined by the Amendment below, which supersedes the original closed six-capability shell surface (window, menu, file association, tray, native notification, shell auto-update).

## Considered Options

- **Electron-first app with embedded local backend**: Rejected because splitting local desktop execution from server deployment duplicates parsing, preparation, and persistence paths and creates divergent product behavior between desktop and browser.
- **Allowing `isElectron` conditionals in feature components**: Rejected because runtime forks accumulate undocumented behavior differences and break single-source-of-truth testing in the browser.

## Consequences

- Static architecture checks fail CI immediately if any frontend or shared module imports Node, Electron, or database packages, or references `isElectron`.
- Hash routing ensures identical navigation whether served from the personal HTTP server or wrapped inside a future desktop shell.
- Browser offline support stays strictly read-only (IndexedDB text-first cache for visited pages, metadata, and notes), keeping the personal server as the single authoritative write model.

## Amendment: Thin Local Desktop Shell Package

Trial Feedback Round 4 adds a Windows portable desktop distribution. This amendment explicitly permits a **thin, independent local desktop shell workspace package** (for example, `apps/desktop`) to supervise and host the exact same backend HTTP server process over loopback HTTP and to load the identical `apps/web/dist` bundle in a native window.

This amendment supersedes the original closed six-capability shell surface for local desktop packaging: the shell's permitted responsibilities are the supervision and hosting duties listed below rather than that legacy list. System tray residency, file association, and shell auto-update are intentionally omitted from the current scope; adding any of them later requires a further amendment.

### Permitted Desktop Shell Responsibilities

- Spawn and supervise the existing local server process as a child process over loopback HTTP, including dynamic local port discovery, readiness waiting, and graceful shutdown of the server and its ACP child processes.
- Own only shell-level concerns: native window lifecycle, single-instance lock, portable data and log directory location, and opening external links in the system browser.
- Load the unmodified Web build served by that same local server. Loopback HTTP and SSE contracts defined in `@qiandu/shared` remain the sole frontend-to-backend boundary.

### Distinction From the Rejected Electron-First Architecture

The rejected option above embedded a second local backend inside an Electron application, duplicated parsing, preparation, and persistence paths, and introduced runtime forks between desktop and browser behavior. This amendment does **not** permit any of those things. The desktop shell is an optional local supervisor and host only: the server remains independently runnable as a standalone Node process, and the Web application remains a pure Web client of that server with identical behavior in a browser and in the shell.

### Unchanged Boundaries

- `apps/web` and `packages/shared` remain strictly pure Web: zero Node built-in, Electron, or native database imports, and zero `isElectron` branches, `window.electron` references, or runtime forks.
- `apps/server` retains zero Electron dependencies and zero `isElectron` checks. It remains pure Node and runs standalone without the desktop shell.
- Every existing rule enforced by `scripts/check-architecture.ts` remains 100% in force and unrelaxed for `apps/web`, `packages/shared`, and `apps/server`; adding a desktop shell package must not weaken or bypass any static architecture gate.
- Shared business logic, contracts, and persistence stay in the server and shared packages and are reached exclusively through the loopback HTTP/SSE API, never reimplemented in the shell.

## Amendment 2: Minimal Chinese Native Menu and In-Place Portable Self-Updater

Trial Feedback Round 5 adds an in-place portable self-updater and a minimal Chinese native menu bar to the Windows desktop shell (`apps/desktop`). This amendment supersedes the earlier omission of shell auto-update in Amendment 1 while keeping system tray residency, file association, and NSIS/MSI installers out of scope.

### Additional Permitted Desktop Shell Responsibilities

- Present a minimal Chinese native menu bar (`帮助 → 检查更新 / 重启并安装 vX.Y.Z`, `打开数据目录`, `关于潜读（vX.Y.Z）`) and shell-owned update dialogs/progress UI (discovery prompt, download progress with cancel, restart confirmation) without adding Electron UI branches to the Web app.
- Check GitHub Releases stable manifests (`latest-win-x64.json`, ignoring draft and prerelease entries), download the portable `.zip` with system/environment proxy support, precheck install-directory write permissions, and verify SHA-256 integrity before staging.
- Stage downloaded archives, extracted files, and rollback backups exclusively under same-volume `<exeDir>/data/updater/`, launch an external helper after graceful main-process and server shutdown to replace all program files except `<exeDir>/data/`, hard-forbid touching business data under `<exeDir>/data/`, automatically roll back on failure, and clean up staging artifacts after the updated version starts cleanly.
- Persist updater-only preferences (such as skipped version) inside `<exeDir>/data/updater/`, never mixing them into server business tables or changing HTTP/SSE contracts.

### Unchanged Boundaries (100% Unrelaxed)

- `apps/web` remains strictly pure Web: zero Node built-in, Electron, or native database imports, and zero `isElectron` branches, `window.electron` references, or updater UI inside Web business pages.
- `packages/shared` remains strictly pure TypeScript contracts and types with zero Node or Electron dependencies.
- `apps/server` retains zero Electron dependencies, zero `isElectron` checks, and zero auto-update endpoints; it remains pure Node and runs identically standalone.
- Every static architecture check in `scripts/check-architecture.ts` remains 100% in force and unrelaxed across `apps/web`, `packages/shared`, and `apps/server`.

## Amendment 3 (2026-12-26): Read-Only Host Update Status and Action Relay Endpoints

Wave 1 (D74 / Q9B) moves desktop update progress, ready-to-restart, and error recovery from shell-owned progress/confirmation popups into a single compact status line inside the Web bookshelf (`BookshelfView`). Only the four Q9B native dialogs remain in `apps/desktop` (new version discovery, manual up-to-date notice, manual check failure notice, and automatic rollback notice).

### Narrow Refinement to Amendment 2

- This amendment refines only the "zero auto-update endpoints" clause in Amendment 2: `apps/server` is permitted to expose **exactly two** authenticated HTTP endpoints behind the fail-closed auth gate:
  - `GET /v1/system/host-update` (read-only snapshot of host update state pushed over parent→child IPC; always returns `idle` when running standalone without IPC).
  - `POST /v1/system/host-update/action` (relays strictly validated user actions `cancel` / `apply_and_restart` / `dismiss_error` back to the supervising parent process over IPC; returns `200 { accepted: false }` when no IPC host is attached).
- Update state can **only** originate from parent-process IPC (`channel: 'qiandu:host-update'`); there is no HTTP endpoint to write update state, and the server never checks for, downloads, verifies, or installs updates.

### Unchanged Boundaries (100% Unrelaxed)

- `apps/server` retains zero Electron dependencies, zero `isElectron` checks, and zero update-check/download/install logic; it remains pure Node and runs identically standalone.
- `apps/web` remains strictly pure Web: zero Node built-in, Electron, or native database imports, and zero `isElectron` branches or `window.electron` references; the status line renders nothing when `phase === 'idle'`.
- `packages/shared` remains strictly pure TypeScript contracts and types with zero Node or Electron dependencies.
- Every static architecture check in `scripts/check-architecture.ts` remains 100% in force and unrelaxed across `apps/web`, `packages/shared`, and `apps/server`.

## Amendment 4 (2026-12-27): Optional System Tray Residency and Bounded Offline Replay Queue

Wave 4 (D86) introduces two narrow capabilities that supersede the earlier "omitted system tray residency" note in Amendment 1 and the "strictly read-only" offline sentence in the original Consequences section while keeping the single pure Web frontend and authoritative personal server boundary intact:

### 1. Optional Desktop System Tray Residency (`apps/desktop` only)

- `apps/desktop/src/` is permitted to provide optional system tray residency (show/hide main window, quit completely, and toggle close-to-tray behavior) persisted strictly in `<dataDir>/desktop-settings.json`.
- Tray lifecycle, native icon handling, and close-to-tray preferences never enter server business tables, HTTP/SSE contracts, or Web UI components.
- Zero `electron` imports, `isElectron` checks, or `window.electron` references are permitted in `apps/web`, `packages/shared`, or `apps/server`.

### 2. Browser IndexedDB v3 Offline Portable Pack and Dual-Action Replay Queue

- `apps/web` is permitted to maintain an IndexedDB v3 offline portable pack (`page_blocks`, `review_snapshot`, and `offline_action_queue`) alongside the existing `books`, `pages`, and `notes` stores.
- Offline writes are **strictly bounded** to two idempotent, server-reconciled actions replayed via `POST /v1/offline/replay` when connectivity returns:
  - `create_note` (highlights/annotations; anchors re-verified server-side via the 4-stage anchor engine, falling back to `needs_reanchor` without losing note text).
  - `mental_review` (self-check FSRS ratings with optimistic `expectedStateVersion` anti-regression; stale or conflicting reviews are acknowledged with `superseded_ack` and `state_write = 0`).
- Zero offline AI execution, zero client-side FSRS scheduling mutation of server truth, and zero Electron forks are permitted; the personal server remains the sole authoritative write model and reconciler.
- Logout (`clearAll()`) wipes all 6 IndexedDB stores and invalidates `sessionBoundary` epochs across all offline cache methods.

### Unchanged Boundaries (100% Unrelaxed)

- `apps/web` remains strictly pure Web: zero Node built-in, Electron, or native database imports, and zero `isElectron` branches or `window.electron` references.
- `packages/shared` remains strictly pure TypeScript contracts and types with zero Node or Electron dependencies.
- `apps/server` retains zero Electron dependencies and zero `isElectron` checks; it remains pure Node and runs identically standalone.
- Every static architecture check in `scripts/check-architecture.ts` remains 100% in force and unrelaxed across `apps/web`, `packages/shared`, and `apps/server`.

## Amendment 5 (2026-12-29): Host-Supervised LAN Listening Toggle and Loopback Silent Pairing

Trial Feedback Round 8 allows the Windows portable desktop shell (`apps/desktop`) to let readers toggle LAN listening (`0.0.0.0` + `authMode=password` vs loopback `127.0.0.1` + `authMode=none`) directly from the Web UI without manually editing environment variables, while keeping the desktop window seamlessly authenticated on double-click and restart.

### Narrow Authenticated HTTP↔IPC Relay & Loopback Silent Pairing Boundary

- `apps/desktop/src/` persists `lanAccessEnabled` (default `false`) alongside `keepRunningInTray` inside `<dataDir>/desktop-settings.json` via a shared read-merge-write helper; plaintext passwords are never persisted in `desktop-settings.json`.
- Following the exact Amendment 3 `host-update` pattern, `apps/server` is permitted to expose **exactly two** authenticated HTTP endpoints behind the fail-closed auth gate:
  - `GET /v1/system/host-lan` (read-only snapshot of host LAN toggle state pushed over parent→child IPC `channel: 'qiandu:host-lan'`, with `requiresPasswordSetup` computed from `owner_credential`; always returns `supported: false` when running standalone without IPC).
  - `POST /v1/system/host-lan/action` (relays strictly validated user actions `enable` / `disable` / `dismiss_error` with optional initial `password` on first-time `enable` back to the supervising parent process over IPC `channel: 'qiandu:host-lan-action'`; returns `200 { accepted: false }` when no IPC host is attached).
- When the embedded server starts in `0.0.0.0 + password` mode under parent-process IPC, it may mint a short-lived, in-memory SHA-256-hashed, single-use loopback-only pairing token over parent↔child IPC (`qiandu:loopback-pair-token` / `qiandu:request-loopback-pair-token`). Consumption via `POST /v1/auth/pair-consume` strictly enforces `req.socket.remoteAddress` loopback origin (rejecting non-loopback requests with `403 FORBIDDEN`), sets the standard `HttpOnly` session cookie, and scrubs `#pair=...` from the URL.
- When closing LAN access, the backend hot-restarts back to `127.0.0.1 + none` while preserving the `owner_credential` password hash for subsequent re-enabling.
- Unpaired LAN browsers remain strictly gated by single-owner password auth, and paired phone/tablet QR sessions continue using standard 90-day persisted pairing tokens.

### Unchanged Boundaries (100% Unrelaxed)

- `apps/web` remains strictly pure Web: zero Node built-in, Electron, or native database imports, and zero `isElectron` branches or `window.electron` references; the desktop LAN toggle renders nothing when `supported === false`.
- `packages/shared` remains strictly pure TypeScript contracts and types with zero Node or Electron dependencies.
- `apps/server` retains zero Electron dependencies and zero `isElectron` checks; it remains pure Node and runs identically standalone.
- Every static architecture check in `scripts/check-architecture.ts` remains 100% in force and unrelaxed across `apps/web`, `packages/shared`, and `apps/server`.
