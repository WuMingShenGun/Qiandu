# Agent Guide

Tracked collaboration guidance for every worktree. Machine-specific notes may live in the gitignored `AGENTS.md` at the integration root when present.

## Navigation

- [Issue tracker](issue-tracker.md) — `.scratch/<feature>/` specs, tickets and triage state.
- [Triage labels](triage-labels.md) — status strings used by the tracker and skills.
- [Domain docs](domain.md) — how to read `GLOSSARY.md` and `docs/adr/`.
- [Orchestration](orchestration.md) — local Orca `pnpm flow` dispatch, review, `resolve-conflict`, `final-fix`, integration and cleanup.
- [Verification](verification.md) — local gates, review commands and async regression evidence.
- [Coding standards](../../CODING_STANDARDS.md) — engineering rules and review axes.
- [API endpoints](../api-endpoints.md) — generated live route index at `docs/api-endpoints.md`; see also [API contract](../p0-api-contract.md).

## Model orchestration

- Antigravity exploration: `gemini helium`
- Antigravity non-prompt execution & review (default in AGY): in AGY sessions, delegate tasks that do not edit prompt templates directly to an Antigravity subagent using `Gemini Helium (High)` (`gemini helium high`) by default; use Orca workers (`deepseek v4.1 flash`) only when Orca orchestration is explicitly requested.
- Claude Code exploration: `claude-haiku-5.5`
- Orca Claude Code implementation: `deepseek v4.1 flash` (`max` effort)
- Prompt modification (any task that edits prompt templates, for example `apps/server/prompts/`): in Antigravity (AGY), dispatch directly as an Antigravity subagent using `Gemini Neon (High)` (`neon high`); in Claude Code / Orca, use Claude Code `claude-opus-5.5` (`high` effort). Other implementation models (`deepseek v4.1 flash`, `gemini helium`) do not edit prompt files.
