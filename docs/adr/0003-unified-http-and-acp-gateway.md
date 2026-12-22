# 0003: Unified Server-Side Model Gateway for HTTP and ACP Providers

All AI model calls route exclusively through the personal server gateway, unifying two provider kinds (`http` and `acp`) behind one streaming, concurrency, idempotency, and four-category token usage interface. HTTP providers support four native protocols (`openai-chat`, `openai-responses`, `anthropic-messages`, `gemini`) with per-model protocol and base URL overrides, while ACP providers (`agy`, `gemini-cli`, `custom-acp`) are managed directly by the server via `child_process.spawn` over stdio NDJSON JSON-RPC 2.0 with lazy startup, idle reclamation, and mandatory chat-only toolless guardrails (`qiandu-chat` agent, empty isolated workspace, rejecting all `session/request_permission`, and returning `-32601` for `fs/*` and `terminal/*`).

## Considered Options

- **Calling model APIs directly from the browser**: Rejected because it exposes plaintext API keys in browser storage, breaks background long-running tasks when tabs close, and allows bypassing quality gates, anchor verification, and usage tracking.
- **Browser Native Messaging bridge for local ACP CLIs**: Rejected because the single-process personal server already runs on the host and can supervise ACP child processes, OAuth credential persistence, and per-process `acp.env` directly for all connected browsers.
- **Folding ACP into the HTTP protocol union**: Rejected to keep the four HTTP wire protocols clean and avoid leaky protocol abstractions.

## Consequences

- All API keys, OCR keys, ACP OAuth credentials, and `acp.env` secrets remain encrypted on disk under `<dataDir>/secrets/` or injected via environment variables, never exposed in plaintext to responses, logs, errors, or browser storage.
- The frontend selects only logical models and reasoning levels exposed by the server, receiving transparent provider metadata while never handling credentials or spawning CLIs.
- Chat-only guardrails are enforced at both CLI configuration and JSON-RPC protocol layers so reading AI can never read host files or execute shell commands.

## Amendment (2026-12-19)

ACP drivers are converged exclusively to `agy` (Antigravity CLI). `gemini-cli` and `custom-acp` are removed from the shared driver union, built-in presets, workspace provisioning, and settings UI; schema migration `v15` tightens `acp_provider_configs.driver` to `'agy'` and safely removes historical non-`agy` provider records together with their orphaned catalog entries, tier-default references, and encrypted local secret configuration. ACP provider management adds read-only quota inspection through `agy usage --json`, exposing per-model-group 5-hour and weekly remaining fractions plus reset times with a short-lived per-provider cache and an explicit refresh parameter via `GET /v1/acp/providers/:id/usage`, without logging or returning credentials or `acp.env` values.

The original invariants above remain unchanged: chat-only toolless guardrails (`qiandu-chat` agent, empty isolated workspace, rejecting every `session/request_permission`, and returning `-32601` for `fs/*` and `terminal/*`), server-side encrypted credential storage under `<dataDir>/secrets/` or environment variables, and the transparent frontend metadata boundary in which the browser never handles credentials or spawns CLIs.

## Amendment (2026-12-20)

AGY provider management is refined into a single logical `agy` ACP provider with a multi-account pool. Each account stores its own isolated credential directory (`secrets/acp/<providerId>/accounts/<accountId>` or an external mount) under `acp_provider_accounts`, with at most one active (`is_active = 1`) account per provider. Switching the active account is strictly manual (`POST /v1/acp/providers/:providerId/accounts/:accountId/activate`); quota exhaustion, HTTP 429/rate-limit, or expired credentials surface a clear error guiding the user to switch accounts in「设置 → 模型 / AGY 账号池」and never silently fail over to consume a backup account's quota.

Per-account quota inspection moves from the short-lived in-memory 60-second cache to SQLite-persisted snapshots (`usage_snapshot_json`, `usage_updated_at` on `acp_provider_accounts`). Usage reads (`GET /v1/acp/providers/:providerId/usage` for the active account and `GET /v1/acp/providers/:providerId/accounts/:accountId/usage`) are read/write separated: default reads only return the persisted SQLite snapshot (or an explicit `not_fetched` placeholder) and never spawn `agy usage --json`, so opening or re-entering「设置 → 模型」issues zero live CLI queries. Explicit `refresh=1` runs `agy usage --json` for the selected active or `logged_in` backup account and overwrites its persisted snapshot; OAuth onboarding/verification/account activation trigger a best-effort refresh for that account. A re-entrancy-guarded server background timer (`acpUsageRefreshIntervalMs`, default 20 minutes, `.unref()` and cleared on shutdown) silently refreshes only the single currently active `logged_in` AGY account of an enabled provider and skips entirely when none exists, never waking inactive accounts.

All original invariants remain unchanged: chat-only toolless guardrails (`qiandu-chat` agent, empty isolated workspace, rejecting every `session/request_permission`, and returning `-32601` for `fs/*` and `terminal/*`), server-side encrypted credential storage under `<dataDir>/secrets/` or environment variables, and the transparent frontend metadata boundary in which browser code never handles credentials or spawns CLIs.
