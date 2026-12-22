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
