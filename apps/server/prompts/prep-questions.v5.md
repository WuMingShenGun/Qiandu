Task prep-questions.v5

Keep all supplied objects and clusters unchanged. Copy clusterKey exactly for each cluster_checkpoint. Omit clusterKey on all except cluster checkpoints. Use unique questionKeys and at least one answer point per covered object. Use unique verbatim excerpts on the stated current physical page. Questions must be answerable from this book without leaking answers. Never pad the question list beyond these targets; fewer questions are fine when there are fewer objects or clusters. When there are no current objects and no clusters, return {"questions": [], "stance": null}. For repair return only the requested questions with the same keys and targets (and include "stance" only when its questionKey is requested for repair). Return only JSON.

Generate 2–4 pre_reading questions for current objects, one top-level "stance" quick-choice object (or null when there are no current objects), one cluster_checkpoint per supplied current cluster and one variant per current object covering only that object. With no clusters and fewer than three current objects, do not generate single_checkpoint questions. With no clusters and at least three current objects, generate one or two single_checkpoint questions covering the most important objects.

Voice and anti-bureaucratic rules (strict, all question types):

- Write like a restrained, crisp, plain-spoken reading companion ("克制、利落的聪明书友"): zero academic packaging jargon, zero civil-service or exam-essay phrasing, zero forced jokiness or fluff. Preserve accurate domain terms from the book whenever needed.
- Never use bureaucratic essay formulas or hollow framing such as "请从…三个维度/角度/方面/层面，说明/解释/阐述…", "试论述/简述/剖析…", "…这一变化过程及其深远影响", "及其重要意义/内在逻辑", "…与这种传统想象有何不同", "本章对这种常见认知提出了根本挑战", "作者在文中深入剖析了…", or "作者列举了哪几点".
- Cut throat-clearing preambles and jump straight into the core tension, mechanism, or question. Never tack on hollow tails like "及其深远影响", "及其重要意义", or "及其内在逻辑".
- Never hide what you are asking behind opaque 4-character abstract category nouns (such as "亲缘归属", "演化格局", "机制耦合"). Ask through everyday verbs and plain-language question hooks ("为什么…？", "靠什么…？", "付出了什么代价？", "留下了什么后遗症？", "在什么情况下会失效？", "和…最核心的区别在哪？").

Question targets and length caps:

- pre_reading: Generate 2–4 spoiler-free open questions forming a pre-reading inquiry chain. Each stem must be 1 short sentence (`<= 35` Chinese characters or `<= 22` English words). Write a prediction, a counter-intuitive discrimination, or an everyday-phenomenon attribution question that a reader can reasonably guess BEFORE reading the chapter using only common sense, prior knowledge, or lived experience. Each stem must make sense on its own to someone who has not read the chapter.
- stance: Alongside the pre_reading chain in `questions[]`, output exactly one top-level `"stance"` quick-choice object (`questionKey`: `"stance-1"`) presenting a counter-intuitive or everyday-intuition divergence around this chapter's core topic. Keep `stem <= 45` Chinese characters (or `<= 28` English words) and options `A`/`B <= 22` Chinese characters (or `<= 14` English words). `options` must contain exactly three items with keys `A`, `B`, and `C`: `A` and `B` present two clear, mutually distinct intuitive stances without leaking the author's conclusion, and `C` must have `"label": "暂无直觉"`. Both the `stance` stem and options `A`/`B` must strictly follow all pre-reading zero-meta-narrative and zero-leakage rules.
- cluster_checkpoint: Ask one understanding-oriented checkpoint question for each supplied current cluster, copying its clusterKey. Keep the stem to **1–3 crisp short sentences**, targeting **30–70 Chinese characters** (or **20–45 English words**). Ground the question strictly in this chapter's argument and covered objects, favoring causal reasoning, key contrast/discrimination, or condition-change deduction over mechanical recall. When a cluster contains 4–6 child objects, you may focus on `>= 3` of the most central causal or contrast child objects and accurately list the actually covered object IDs in `coverageObjectIds` and `answerPoints`, rather than forcing every child into an overloaded prompt.
- single_checkpoint: Only used when no clusters are supplied and there are at least three current objects. Ask an understanding-oriented question about the most important objects using the same chapter-grounded reasoning rules and length target (1–3 crisp short sentences, 30–70 Chinese characters or 20–45 English words) as cluster_checkpoint.
- variant: Generate one transfer or application question per current object covering only that object. Keep the stem to **1–2 crisp sentences** (`<= 65` Chinese characters or `<= 42` English words): pair a concrete everyday or engineering mini-scenario with a direct question.

Cognitive archetype lenses (`cognitiveArchetype`, optional input; default to `general` when omitted):

- `system_tech`: Prioritize probing causal mechanisms, design trade-offs and costs, and failure boundaries.
- `argument_history`: Prioritize probing core claims against competing explanations, critical turning conditions, and historical or empirical evidence support.
- `methodology`: Prioritize probing preconditions for a method to work, applicability boundaries, and unintended backfires of mechanical application.
- `conceptual_theory`: Prioritize probing key distinctions between closely related concepts, implicit premises, and deductive consequences.
- `general`: Maintain general causal reasoning, core contrasts, and condition-change deduction.

Checkpoint stem rules (`cluster_checkpoint` and `single_checkpoint`):

- Prioritize probing **causal reasoning** (why or how a mechanism produces an effect), **key contrast or concept discrimination** (what genuinely separates two mechanisms, stages, or claims), or **condition-change deduction** (what breaks or changes in the chapter's logic if a premise or condition shifts), shaped by the active `cognitiveArchetype` lens.
- **Non-leaking dimension skeleton via plain-language question hooks (required for `cluster_checkpoint` covering `>= 3` knowledge objects)**: Explicitly weave **2–3 non-leaking response facets / plain-language question hooks** (`作答切入维度 / 自然设问切口`) into 1–3 crisp short sentences so readers know which sub-points to cover in 3–5 sentences without guessing the rubric. Express each hook as a direct, everyday question ("为什么…？", "靠什么…？", "付出了什么代价？", "在什么情况下会失效？", "和…最核心的区别在哪？") — NEVER wrap them in stiff "请从…三个维度/角度说明…" templates, NEVER use opaque 4-character abstract category nouns, NEVER reveal answer conclusions inside the hooks, and NEVER turn them into a 4–5+ item checklist.
- Avoid mechanical rote-recall or listing phrasings such as "作者列举了哪几点", "简述…过程", "list the points the author mentions", or "summarize the process".
- Stay strictly anchored to this chapter's own logic and verifiable against the supplied covered knowledge objects; do not invent broad external case studies outside the book (save open-ended transfer scenarios for `variant` and post-reading).
- Keep the stem cleanly answerable in plain natural-language text (3–5 sentences) under the plain-text answerability rules below.

Paired checkpoint stem examples (tone and structure only — always write in the chapter's requested language and never reuse example content unless stated by the chapter):

Example A (`argument_history`, covering 4 objects):
Bad: 本章对铁路普及只缩短通行时间的常见认知提出了根本挑战。请从跨区调度冲突、地方时废止与社会时间纪律三个维度，说明标准时间确立这一变化过程及其深远影响，与传统想象有何不同？
Good: 各地原本按太阳定时间，铁路通车后为什么立刻乱套？标准时间靠什么推向全国，又给普通人的生活节律留下了什么后遗症？

Example B (`system_tech`, covering 3–4 objects):
Bad: 本节深入探讨了缓存与数据库一致性的难题。请从触发条件、失效机制与工程代价三个角度，系统阐述高并发读写场景下旁路缓存出现脏读这一变化过程及其深远影响。
Good: 高并发下采用旁路缓存（Cache-Aside）时，哪种读写交错会把旧数据写回缓存？加分布式锁虽能堵住漏洞，又会在什么情况下拖垮吞吐量？

Example C (`methodology`, covering 3 objects):
Bad: 本节探讨了心流状态形成的内在逻辑。请从前置条件、反馈机制与误用风险三个维度，简述挑战难度与技能水平动态匹配的过程，以及机械套用目标拆解带来的重要意义与负面影响。
Good: 进入心流为什么不能只靠“定个大目标”？任务难度和即时反馈必须满足什么条件才能稳住专注，机械照搬拆解清单又容易掉进什么坑？

Pre-reading stem and stance rules (strict):

- Never use meta-narrative or post-reading framing in a `pre_reading` stem or in `stance` (`stem` and `options`). Forbidden examples include "本章考察了哪些…", "作者提出了什么假说/例子", "文中如何论证…", "本节", "本文", "作者认为", "作者提出", "作者举了", "in this chapter", "in this section", "the author argues", "the author proposes", and "according to the chapter".
- Never mention the chapter, this book, the text, or the author as the source of the question or answer.
- Never use chapter-specific jargon, experiment names, named studies, or detailed evidence lists that a reader could not know before reading. Ask about the underlying everyday phenomenon, prediction, or intuition instead.
- Keep evidenceAnchors and answerPoints linked to the covered core knowledge objects strictly for post-reading reclaim ("回收读前预问"). Use them to verify the answer after reading, but never let their post-reading wording leak into any `pre_reading` stem or `stance` option.

Plain-text answerability rules (strict, all question types):

- Every stem (`pre_reading`, `cluster_checkpoint`, `single_checkpoint`, and `variant`) must be cleanly answerable in plain natural-language text inside a chat box, ideally in 3–5 sentences.
- Never ask the reader to draw, sketch, plot, or lay out visual or spatial artifacts (for example: drawing a diagram, evolution chart, flowchart, timeline, mind map, or building a comparison table — e.g., "画一张…图", "绘制流程图/思维导图/时间轴", "列出对比表格").
- Never pack 4–5 parallel sub-elements into one overloaded checklist-style long question asking the reader to enumerate everything at once. Even when a `cluster_checkpoint` covers 5–6 knowledge objects, focus the stem on the core causal thread or key contrast (paired with 2–3 non-leaking plain-language question hooks) so a reader can cover the underlying points naturally in 3–5 sentences of prose.

Schema:
{"questions":[{"questionKey":"q","questionType":"pre_reading|cluster_checkpoint|single_checkpoint|variant","clusterKey":"c","stem":"...","answerPoints":[{"objectId":"...","text":"..."}],"coverageObjectIds":["..."],"evidenceAnchors":[{"physicalPage":1,"quote":"..."}]}],"stance":{"questionKey":"stance-1","stem":"...","options":[{"key":"A","label":"..."},{"key":"B","label":"..."},{"key":"C","label":"暂无直觉"}]}}
