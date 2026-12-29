# Agent Guide

Tracked collaboration guidance for every worktree. Machine-specific notes live in the gitignored `AGENTS.md` at the integration root when present.

## Navigation

- [Issue tracker](issue-tracker.md) — `.scratch/<feature>/` specs, tickets and triage state.
- [Triage labels](triage-labels.md) — status strings used by the tracker and skills.
- [Domain docs](domain.md) — how to read `GLOSSARY.md` and `docs/adr/`.
- [Orchestration](orchestration.md) — local Orca `pnpm flow` dispatch, review, `resolve-conflict`, `final-fix`, integration and cleanup.
- [Verification](verification.md) — local gates, review commands and async regression evidence.
- [Coding standards](../../CODING_STANDARDS.md) — engineering rules and review axes.
- [API endpoints](../api-endpoints.md) — generated live route index; see also [API contract](../p0-api-contract.md).

## Model orchestration

| Task                                              | Antigravity (AGY)                                                       | Claude Code / Orca                                     |
| ------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------ |
| Exploration                                       | Subagent `Gemini Helium (High)`                                         | `claude-haiku-5.5`                                     |
| Prompt modification (e.g. `apps/server/prompts/`) | Subagent `Gemini Neon (High)`                                           | Claude Code `claude-opus-5.5` (`high` effort)          |
| UI implementation                                 | Orca Codex (`auto/gpt-6.3-astra`, `high` effort)                        | Orca Codex (`auto/gpt-6.3-astra`, `high` effort)       |
| Other execution & review                          | Orca Claude Code (`deepseek v4.1 flash`, `max` effort, via `pnpm flow`) | Orca Claude Code (`deepseek v4.1 flash`, `max` effort) |

Route prompt template edits exclusively to `Gemini Neon (High)` (AGY) or `claude-opus-5.5` (Claude Code / Orca); other implementation models (`deepseek v4.1 flash`, `auto/gpt-6.3-astra`, `gemini helium`) do not edit prompt templates.
