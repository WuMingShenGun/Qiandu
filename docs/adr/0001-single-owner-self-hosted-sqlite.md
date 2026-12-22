# 0001: Single-Owner Self-Hosted Architecture with Built-in SQLite

Qiandu is built strictly as a single-owner, self-hosted personal application running as a single Node 24 process backed by Node's built-in `node:sqlite`, serving both API/SSE endpoints and the static Web UI from one same-origin port. All persistent files live under a single configurable data directory organized into five relative-path zones (`db`, `books`, `derived`, `secrets`, `logs`), with versioned migrations, automatic pre-upgrade database snapshots, and strict refusal to start against a newer schema version.

## Considered Options

- **Multi-user SaaS with PostgreSQL and object storage**: Rejected because Qiandu serves the deployer alone; maintaining tenant isolation, billing/credits, admin panels, PostgreSQL compatibility layers, and S3/MinIO adds permanent operational complexity with zero personal-reading value.
- **Client-side local SQLite per device**: Rejected because reading across multiple devices would require fragile conflict-resolution sync and duplicate PDF parsing/preparation pipelines.
- **Migrating legacy multi-user databases**: Explicitly rejected; Qiandu starts clean with a single-owner schema and re-imports PDFs through the standard wizard.

## Consequences

- Zero heavy runtime dependencies: cold backup and host migration require only copying the single data volume, and all stored paths remain relative to the data root.
- Authentication simplifies to two deployment modes (`password` with single-owner Argon2id credentials as the default, or `none` for trusted private networks), without public registration, multi-role RBAC, SMTP email flows, or TOTP.
- Schema upgrades are safe by construction: every upgrade against an existing database writes a consistent SQLite snapshot before applying transactional migrations, and accidental binary downgrades fail fast rather than corrupting data.
