# 0005: AGPL-3.0 Open-Source Hygiene and Ground-Up Frontend UI Rewrite

Qiandu is published as an open-source repository under the GNU Affero General Public License v3.0 (AGPL-3.0) using unified `qiandu` / `QIANDU_*` / `qiandu-chat` naming, automated privacy hygiene gates, and a ground-up frontend UI rewrite ("Warm Paper / Editorial" design system with light and dark themes). Local issue tracking drafts, machine-specific guidance documents containing personal paths, secrets, databases, and runtime data directories are excluded from version control and enforced via automated static checks.

## Considered Options

- **Permissive MIT/Apache-2.0 license**: Rejected because AGPL-3.0 ensures modified hosted or redistributed forks contribute improvements back to the community.
- **Carrying over legacy CSS and monolithic screen components**: Rejected because earlier monolithic workspace components lacked visual clarity and accumulated duplicated interaction panels across reading modes.

## Consequences

- Every lint run scans the repository to block legacy codenames, hardcoded personal absolute paths, private intranet domains/IPs, and missing ignore/license guardrails from ever entering git history.
- Production frontend pages are built on Tailwind CSS, Radix UI, and Lucide only after interactive visual prototypes validate the Warm Paper bookshelf and reading workbench layouts, avoiding premature throwaway UI work in early foundation tickets.
