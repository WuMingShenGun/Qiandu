# 0010. P3 review queue and read-only knowledge graph

## Scheduling and concurrency

Two devices can request the same due point. An immediate SQLite transaction reserves the local day's total quota per object and the new quota for first reviews. It grants a ten-minute lease carrying the session, token and both object and review item versions. Expiry releases unconsumed quota. Deferral releases the reservation and excludes the point for the local day while preserving its FSRS state, due date and review history.

Submission previews editable ratings. Closing a completed session checks the entire group, then conditionally writes both versions, logs and quota consumption in one transaction. A stale version produces a 409 and a confirmed event with `stateWrite=false`. The winning schedule and logs survive. A late answer must still fit the budget. Three consecutive Easy ratings and an interval over 90 days earn a label while scheduling continues.

Checkpoint confirmation can leave judged points overdue before admission. Moving their due dates would hide elapsed forgetting time. Admission keeps the original dates and the normal cluster order and budget. The summary counts waiting points and the graph marks them 待入队.

## Session ownership

The queue spans books. Reusing the single active learning session per book would overwrite reading or post-reading progress. Schema v11 gives review sessions independent identities. Book-owned learning events hold the question, stage and draft for recovery. Permanent deletion cascades through those events, leases, reservations and deferrals. The cross-book session can survive without the deleted content.

## Graph rendering

The read-only graph projects prepared L1 clusters, L2 objects, directed evidence edges and reading history. Mastery is computed at read time so changes to retention and elapsed time take effect immediately. Reflective books use neutral labels. A pure layout function, native DOM buttons and SVG edges preserve keyboard access without a rendering dependency. Viewport clipping bounds rendered elements as the graph grows.

## Amendment (2026-12-19)

The knowledge graph main view becomes a horizontal, zoomable tree projected left to right from book root through chapters to L1 argument clusters and L2 knowledge objects, with inline expand/collapse on the same canvas, cursor-centered wheel zoom, drag pan, quick toolbar controls, and viewport clipping. Cross-node logical relationship edges are hidden by default and highlighted on hover or selection, with an explicit show-all-relationships toggle. The underlying data model remains the L1→L2 DAG: no single parent is written for L2 knowledge objects, and shared objects render as view instances under each cluster with a multi-membership badge. Isolated objects are grouped under their chapter or a dedicated isolated-knowledge-point (孤立知识点) branch. Mastery computation, reflective neutral rendering, and the right-hand L3 details panel are unchanged. The rendering invariants above remain intact: pure layout function, native DOM buttons and SVG paths, full keyboard access, viewport clipping, and zero third-party graph rendering dependencies.

## Parser resources

PDF.js 6 reads Node resource strings using filesystem APIs. A file URL string can leave non-embedded CID fonts without CMaps and produce an empty text layer. Supply ordinary directory paths ending in a separator for CMaps, standard fonts, WASM and ICC profiles. Restoring an entirely textless book clears stale parsing checkpoints before retrying extraction.

## Verification

The exit gate uses generated PDFs, temporary SQLite databases, a manual clock and loopback model stubs. The fourteen-day soak includes returning cards with historical FSRS intervals. Chromium follows the same imported book through checkpoint confirmation, review and graph citations at 1280×800 and 720×900.
