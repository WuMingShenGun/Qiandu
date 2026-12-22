# 0002: Pure Web Frontend Boundary and Optional Thin Desktop Shell

The frontend (`apps/web`) is strictly a pure Web application (React 19, Vite, Tailwind CSS, Radix UI, Lucide) using hash routing and communicating with the personal server exclusively through asynchronous HTTP/SSE contracts defined in `@qiandu/shared`. Business code is forbidden from importing Node built-ins, Electron APIs, or native database drivers, and must never branch on `isElectron`; any future desktop shell (planned for P5) is restricted to a closed six-capability shell surface (window, menu, file association, tray, native notification, shell auto-update) loading the identical Web build.

## Considered Options

- **Electron-first app with embedded local backend**: Rejected because splitting local desktop execution from server deployment duplicates parsing, preparation, and persistence paths and creates divergent product behavior between desktop and browser.
- **Allowing `isElectron` conditionals in feature components**: Rejected because runtime forks accumulate undocumented behavior differences and break single-source-of-truth testing in the browser.

## Consequences

- Static architecture checks fail CI immediately if any frontend or shared module imports Node, Electron, or database packages, or references `isElectron`.
- Hash routing ensures identical navigation whether served from the personal HTTP server or wrapped inside a future desktop shell.
- Browser offline support stays strictly read-only (IndexedDB text-first cache for visited pages, metadata, and notes), keeping the personal server as the single authoritative write model.
