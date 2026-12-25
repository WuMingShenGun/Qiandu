# 0011. Section kind classification and own-page prep scope

Chapter preparation used to process every detected chapter: every outline node at every depth, plus the first fallback chunk, which always contains the title and copyright pages. On a real book, the copyright page became six argument clusters ("定价为68.00元", "16开本"). Those facts are quotable and answerable, so the anchor and answerability gates can never reject them. Parent outline nodes also spanned all their children's pages, so the same text was extracted twice, and 74-page "Part" chapters dominated prep timeouts.

We decided:

- Every chapter carries a section kind: content, front matter, back matter, or table of contents. Only content is prepared by default.
- Deterministic rules classify each chapter first, using title keywords and page features such as ISBN, CIP, price, format, and printing. One fast-tier model call then reviews the whole book from titles and short openings. Disagreements are highlighted in the import wizard, and the reader can correct the kind at any time.
- Fallback chunks drop copyright and TOC pages page by page.
- A parent chapter is prepared only over its own pages, the ones before its first child. A parent with no own pages is not prepared.

Relevance is decided **before** prep, not by the quality gate, because the gate checks verifiability, not importance. Making it judge importance would add a model call per chapter and still waste extraction tokens on pages that should never have been sent.

Reclassifying a prepared chapter as non-content hides its nodes everywhere: graph, statistics, and review. This exclusion is derived from the chapter kind instead of being written as per-node correction records, so reverting the kind restores the nodes exactly. User rulings: 裁决记录 D72, D72a, D72b.

## Considered Options

- **Prompt-only exclusion.** Tell the extractor to ignore metadata. We kept this as a second layer (D72c), but on its own it is probabilistic, still pays for the calls, and can't fix the overlapping parent ranges.
- **Rules only, no model review.** Cheaper, but outline titles vary too much: 出版说明, 内容简介, and translator prefaces have no stable naming. The single whole-book call costs very little.
- **Skip all parent chapters.** Simpler, but it loses the real introductory text that many books put before the first sub-chapter.

## Refinements: Part Dividers, Opening 1–2 Pages, and Batched Review

Real books frequently include standalone 1–2 page part dividers / section title pages (such as "第一部分 认知革命" or "Part One") directly before their first child chapter. Those pages contain only a part number, title, brief epigraph, or illustration caption, yet previously had `ownPageCount = 1`, defaulted to `content`, and entered chapter prep and the knowledge graph.

We refined the classification pipeline without introducing a fifth section kind:

- **Part dividers map to `front_matter`.** Reusing `front_matter` automatically excludes part dividers from chapter preparation, knowledge graph, and review while preserving manual reclassification at any time.
- **Expanded `fast`-tier AI review input (opening 1–2 own pages) and automatic batching.** Each chapter entry passed to `section-classify` now includes `ownPageCount`, `hasChildren`, and text extracted from up to its first 2 own pages (capped at 2,400 characters per chapter instead of 300 characters; `""` when `ownPageCount === 0`). The prompt instructs the model to combine `title`, `level`, `hasChildren`, `ownPageCount`, and the opening pages—classifying 1–2 page title/epigraph/caption part dividers as `front_matter` while keeping parent nodes with substantive introductory prose as `content`. When a book's outline exceeds a single safe batch budget (40 chapters or 24,000 serialized input characters), chapters are reviewed sequentially in batches and merged; if an individual batch fails, its chapters fall back to the deterministic rule classification without discarding successful batches.
- **Local part-divider heuristic fallback.** When outbound content authorization is disabled or AI review fails, the deterministic rule layer classifies a parent node (`hasChildren: true`, title not matching explicit content-intro keywords) as `front_matter` when it has 1–2 own pages and very low effective text across those own pages (≤ 180 non-whitespace characters). Parent nodes with substantive introductory prose stay `content`.
- **Import wizard visibility and scope.** The import wizard's chapter classification list displays each section's compact page range and own-page hint (such as `第 4 页 · 独享 1 页` or `第 21 页 · 内容见下级章节`) so readers can spot dividers at a glance. These upgrades apply automatically to newly imported books; previously imported books remain editable via the book detail page without adding a rerun button.
