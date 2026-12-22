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
