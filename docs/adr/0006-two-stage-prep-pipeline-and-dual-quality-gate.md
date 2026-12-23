# 0006: Two-Stage Chapter Preparation Pipeline, Dual-Layer Quality Gate, and C27 Stable IDs

Chapter preparation (`prep`) is split into a two-stage pipeline: Stage 1 performs intra-chapter extraction (reading units, L2 knowledge objects, intra-chapter semantic edges, and canonical anchor resolution) in parallel up to `prep_max_parallel`, while Stage 2 runs strictly serially by chapter order (`1 → N`) to assemble cross-chapter L1 argument clusters (reading prior `1..N-1` chapters read-only), generate chapter questions (pre-reading, cluster/isolated checkpoints, and one D50 `variant` question per L2), and run a dual-layer quality gate (deterministic code/anchor validation followed by one per-chapter batch LLM semantic check in the `qc` stage). Deterministic C27 hashing is applied to newly parsed chapter, object, and cluster IDs; outline-less PDFs longer than 20 pages are split into ~15-page fallback segments; and failed or textless chapters skip cleanly to `备课部分完成` without blocking downstream chapters.

## Considered Options

- **Fully parallel chapter preparation**: Rejected because Chapter `N` argument clusters must read Chapters `1..N-1` as read-only DAG context (A2/C26); parallelizing cluster assembly either breaks cross-chapter references or requires forbidden retroactive mutation of earlier clusters.
- **Strictly serial whole-chapter preparation within a book**: Rejected because heavy intra-chapter extraction would underutilize `prep_max_parallel`, slowing full-book preparation on long PDFs while Stage 1 has no cross-chapter dependency.
- **Deterministic-only quality gate without an LLM `qc` pass**: Rejected because structural schemas and anchor verification cannot reliably detect out-of-book unanswerable questions or answer leakage in prompts (§10.4).
- **Keeping single-chapter `fallback` spans for outline-less PDFs**: Rejected because a 200+ page book collapsed into one chapter violates the ≤90-second first-feedback budget and caps the entire book at six checkpoints.
- **Deferring D50 variant-question generation to P3 review time**: Rejected because generating one variant per L2 during P1 Stage 2 reuses the already-warm chapter prompt prefix and avoids forcing full-book re-preparation when P3 review ships.

## Consequences

- The 800-object book limit allocates remaining capacity to incoming chapter candidates by descending importance and ascending chapter sequence. Committed chapters, cluster snapshots and questions remain unchanged when later extraction exceeds capacity.
- Stage 2 receives the remaining 80-cluster book budget and generates isolated checkpoints when that budget is exhausted. The gateway reserves ten concurrent prep calls so eight extraction workers can coexist with serial cluster generation and quality checks.
- Each job attempt owns its transactional writes. Cancellation resets unfinished chapter states and invalidates that ownership, and retry waits for the previous attempt to settle before starting. Only normally completed books with every chapter processed or skipped for OCR lock the denominator.

- Chapter 1 enters Stage 2 as soon as its own Stage 1 completes, preserving fast first-checkpoint availability while keeping cross-chapter cluster snapshots immutable (`stale = true` stops new questions if a referenced member changes during a rerun).
- Rerunning preparation (single-chapter or full-book) requires an explicit C27 user choice (`keep history` with >50% anchor-span overlap matching and permanent `orphaned` retention, or `clear history`), with manual C4 orphan merging unified under P3 graph correction rather than duplicated in P1.
- Scanned chapters with zero extractable `native` or `ocr` text are explicitly marked as requiring OCR instead of generating hallucinated content, and post-OCR heuristic re-chaptering runs only when no user learning data exists yet.

## Amendment (2026-12-19)

Rerunning preparation adds a lightweight `questions_only` strategy alongside `keep history` and `clear history`: for chapters that already have extracted structure, it skips Stage 1 extraction and cluster assembly, reuses the existing chapter structure and read-only prior context, and regenerates only questions with `prep-questions.v3` plus the dual-layer quality gate while preserving all object/cluster IDs, anchored notes, review items, learning events, and mastery state. The pre-reading question gate is strengthened at both layers: `pre_reading` questions must be guessable before reading the chapter, meta-narrative or post-reading framing is rejected deterministically at the rule layer, and the batch LLM `qc` pass checks `guessableBeforeReading`. All stage ownership, stale-snapshot, and C27 ID invariants above remain unchanged.

## Amendment (2026-12-23)

The per-chapter batch LLM `qc` pass adds a `textAnswerable` boolean verdict alongside the existing hard semantic gates (`answerableFromBook`, `noAnswerLeakage`, and `guessableBeforeReading` for `pre_reading`) to catch visual/spatial tasks (drawing diagrams, flowcharts, timelines, mind maps, or comparison tables) and overloaded multi-part checklist stems that cannot be answered naturally in plain text. When initial `qc` reports `textAnswerable: false`, the question enters the same single forced `repair` rewrite pass with an explicit plain-text rewrite reason. If the repaired question passes all hard deterministic and semantic gates (`verifyQuestion` anchor/structure checks, `answerableFromBook`, `noAnswerLeakage`, and `guessableBeforeReading` for `pre_reading`) and only `textAnswerable` remains `false` on the retry `qc` pass, the gate retains the repaired question as a soft fallback instead of dropping the question and its argument cluster. Any hard gate failure still drops the item strictly without relaxation.
