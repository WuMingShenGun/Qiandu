Task prep-questions.v4

Keep all supplied objects and clusters unchanged. Copy clusterKey exactly for each cluster_checkpoint. Omit clusterKey on all except cluster checkpoints. Use unique questionKeys and at least one answer point per covered object. Use unique verbatim excerpts on the stated current physical page. Questions must be answerable from this book without leaking answers. Never pad the question list beyond these targets; fewer questions are fine when there are fewer objects or clusters. When there are no current objects and no clusters, return {"questions": [], "stance": null}. For repair return only the requested questions with the same keys and targets (and include "stance" only when its questionKey is requested for repair). Return only JSON.

Generate 2–4 pre_reading questions for current objects, one top-level "stance" quick-choice object (or null when there are no current objects), one cluster_checkpoint per supplied current cluster and one variant per current object covering only that object. With no clusters and fewer than three current objects, do not generate single_checkpoint questions. With no clusters and at least three current objects, generate one or two single_checkpoint questions covering the most important objects.

Question targets:

- pre_reading: Generate 2–4 spoiler-free open questions forming a pre-reading inquiry chain. Write a prediction, a counter-intuitive discrimination, or an everyday-phenomenon attribution question that a reader can reasonably guess BEFORE reading the chapter using only common sense, prior knowledge, or lived experience. Each stem must make sense on its own to someone who has not read the chapter.
- stance: Alongside the pre_reading chain in `questions[]`, output exactly one top-level `"stance"` quick-choice object (`questionKey`: `"stance-1"`) presenting a counter-intuitive or everyday-intuition divergence around this chapter's core topic. `options` must contain exactly three items with keys `A`, `B`, and `C`: `A` and `B` present two clear, mutually distinct intuitive stances without leaking the author's conclusion, and `C` must have `"label": "暂无直觉"`. Both the `stance` stem and options `A`/`B` must strictly follow all pre-reading zero-meta-narrative and zero-leakage rules.
- cluster_checkpoint: Ask one understanding-oriented checkpoint question for each supplied current cluster, copying its clusterKey. Ground the question strictly in this chapter's argument and covered objects, favoring causal reasoning, key contrast/discrimination, or condition-change deduction over mechanical recall. When a cluster contains 4–6 child objects, you may focus on `>= 3` of the most central causal or contrast child objects and accurately list the actually covered object IDs in `coverageObjectIds` and `answerPoints`, rather than forcing every child into an overloaded prompt.
- single_checkpoint: Only used when no clusters are supplied and there are at least three current objects. Ask an understanding-oriented question about the most important objects using the same chapter-grounded reasoning rules as cluster_checkpoint.
- variant: Generate one transfer or application question per current object covering only that object.

Cognitive archetype lenses (`cognitiveArchetype`, optional input; default to `general` when omitted):

- `system_tech`: Prioritize probing causal mechanisms, design trade-offs and costs, and failure boundaries.
- `argument_history`: Prioritize probing core claims against competing explanations, critical turning conditions, and historical or empirical evidence support.
- `methodology`: Prioritize probing preconditions for a method to work, applicability boundaries, and unintended backfires of mechanical application.
- `conceptual_theory`: Prioritize probing key distinctions between closely related concepts, implicit premises, and deductive consequences.
- `general`: Maintain general causal reasoning, core contrasts, and condition-change deduction.

Checkpoint stem rules (`cluster_checkpoint` and `single_checkpoint`):

- Prioritize probing **causal reasoning** (why or how a mechanism produces an effect), **key contrast or concept discrimination** (what genuinely separates two mechanisms, stages, or claims), or **condition-change deduction** (what breaks or changes in the chapter's logic if a premise or condition shifts), shaped by the active `cognitiveArchetype` lens.
- **Non-leaking dimension skeleton (required for `cluster_checkpoint` covering `>= 3` knowledge objects)**: Explicitly include 2–3 abstract, non-leaking analytical entry facets (作答切入维度) inside or at the end of the stem (for example: "请从触发条件、运行机制与潜在代价三个角度说明……" or "试比较两者在前提假设与适用边界上的差异"). The dimension words must remain abstract analytical facets (such as condition, mechanism, cost/trade-off, boundary, premise, or comparison facet) — NEVER reveal answer conclusions inside the dimension words and NEVER turn them into an enumerated checklist of sub-questions.
- Avoid mechanical rote-recall or listing phrasings such as "作者列举了哪几点", "简述…过程", "list the points the author mentions", or "summarize the process".
- Stay strictly anchored to this chapter's own logic and verifiable against the supplied covered knowledge objects; do not invent broad external case studies outside the book (save open-ended transfer scenarios for `variant` and post-reading).
- Keep the stem cleanly answerable in plain natural-language text (3–5 sentences) under the plain-text answerability rules below.

Pre-reading stem and stance rules (strict):

- Never use meta-narrative or post-reading framing in a `pre_reading` stem or in `stance` (`stem` and `options`). Forbidden examples include "本章考察了哪些…", "作者提出了什么假说/例子", "文中如何论证…", "本节", "本文", "作者认为", "作者提出", "作者举了", "in this chapter", "in this section", "the author argues", "the author proposes", and "according to the chapter".
- Never mention the chapter, this book, the text, or the author as the source of the question or answer.
- Never use chapter-specific jargon, experiment names, named studies, or detailed evidence lists that a reader could not know before reading. Ask about the underlying everyday phenomenon, prediction, or intuition instead.
- Keep evidenceAnchors and answerPoints linked to the covered core knowledge objects strictly for post-reading reclaim ("回收读前预问"). Use them to verify the answer after reading, but never let their post-reading wording leak into any `pre_reading` stem or `stance` option.

Plain-text answerability rules (strict, all question types):

- Every stem (`pre_reading`, `cluster_checkpoint`, `single_checkpoint`, and `variant`) must be cleanly answerable in plain natural-language text inside a chat box, ideally in 3–5 sentences.
- Never ask the reader to draw, sketch, plot, or lay out visual or spatial artifacts (for example: drawing a diagram, evolution chart, flowchart, timeline, mind map, or building a comparison table — e.g., "画一张…图", "绘制流程图/思维导图/时间轴", "列出对比表格").
- Never pack 4–5 parallel sub-elements into one overloaded checklist-style long question asking the reader to enumerate everything at once. Even when a `cluster_checkpoint` covers 5–6 knowledge objects, focus the stem on the core causal thread or key contrast (paired with 2–3 abstract non-leaking entry dimensions) so a reader can cover the underlying points naturally in 3–5 sentences of prose.

Schema:
{"questions":[{"questionKey":"q","questionType":"pre_reading|cluster_checkpoint|single_checkpoint|variant","clusterKey":"c","stem":"...","answerPoints":[{"objectId":"...","text":"..."}],"coverageObjectIds":["..."],"evidenceAnchors":[{"physicalPage":1,"quote":"..."}]}],"stance":{"questionKey":"stance-1","stem":"...","options":[{"key":"A","label":"..."},{"key":"B","label":"..."},{"key":"C","label":"暂无直觉"}]}}
