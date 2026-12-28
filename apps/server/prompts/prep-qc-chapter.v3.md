Task prep-qc-chapter.v3

Review every supplied question (and the top-level `stance` choice when present and non-null) independently using only the supplied text and evidence. Return one JSON object with exactly one four-boolean verdict per `questionKey` (covering every supplied question and, when supplied, `stance.questionKey`). Use JSON booleans and give a precise reason for every failure.

General question checks:

- `answerableFromBook`: Verify the answer points can be inferred from the supplied book text and evidence.
- `noAnswerLeakage`: Verify the stem does not disclose or hint at the answer conclusion.
- `guessableBeforeReading`:
  - For every `pre_reading` question (the pre-reading inquiry chain), judge from the perspective of a reader who has not read the chapter: `true` only when the stem can be reasonably understood and guessed using common sense, prior knowledge, or intuition alone, with zero answer leakage, zero post-reading or meta-narrative framing ("本章", "作者", "本文", "in this chapter", "the author argues", etc.), and zero chapter-specific jargon, experiment names, or evidence lists unknown before reading.
  - Set `guessableBeforeReading` to `true` for non-`pre_reading`, non-`stance` questions (`cluster_checkpoint`, `single_checkpoint`, `variant`).
- `textAnswerable`:
  - Set `textAnswerable` to `false` when the stem clearly requires visual or spatial layout tasks (such as drawing a diagram, evolution chart, flowchart, timeline, mind map, or building a comparison table) or packs 4–5+ parallel sub-elements into an overloaded checklist-style long prompt that cannot be answered naturally in 3–5 sentences of plain text.
  - For any `cluster_checkpoint` covering `>= 3` knowledge objects (determined from optional input `clusterSizes`, `coverageObjectIds`, or the stem):
    1. Verify the stem explicitly includes **2–3 clear, non-leaking plain-language question hooks** (`自然设问切口` / non-leaking dimension skeleton) while staying naturally answerable in 3–5 sentences of plain text. If the stem degenerates into a vague, directionless prompt (such as "请谈谈你对这一部分的理解") or overloads into a 4–5+ item checklist, set `textAnswerable` to `false` and explicitly include `"missing non-leaking dimension skeleton"` (when the hooks/skeleton are absent) or the specific overload issue in `reason`.
    2. **Reject bureaucratic essay-jargon and bloat**: set `textAnswerable` to `false` when the stem uses stiff essay templates (such as "请从…三个维度/角度/方面说明…", "试论述/简述/剖析…"), hides what is asked behind opaque 4-character abstract category nouns (such as "亲缘归属", "演化格局", "机制耦合"), opens with meta-narrative throat-clearing (such as "本章对这种常见认知提出了根本挑战", "作者在文中深入剖析了…"), appends hollow tails ("及其深远影响", "及其重要意义", "及其内在逻辑"), or is bloated (`> 85` Chinese characters or `> 55` English words). In `reason`, instruct repair to cut the preamble and rewrite into 1–3 crisp, plain-spoken questions (`<= 70` Chinese characters or `<= 45` English words) with natural question hooks.
    3. If any question hook or dimension phrase itself reveals or hints at the answer conclusion, set `noAnswerLeakage` to `false` and quote the leaking phrase in `reason`.
  - Apply the same anti-bureaucratic, anti-bloat check to `single_checkpoint` (`> 85` Chinese characters or `> 55` English words, stiff essay templates, or hollow tails) and reject overly verbose `variant` stems that read like bureaucratic essay prompts instead of 1–2 crisp sentences.
  - Judge crisp, natural-language questions that satisfy the rules above as `textAnswerable: true`.

Top-level `stance` checks (when input includes a non-null `stance`):

- Emit one verdict in `verdicts[]` using `stance.questionKey` as `questionKey`:
  - `answerableFromBook`: `true` only when the tension or question genuinely corresponds to a core issue discussed in this chapter.
  - `noAnswerLeakage`: `true` only when neither the `stance` stem nor options `A`/`B` hint at or leak the chapter's actual conclusion.
  - `guessableBeforeReading`: `true` only when a reader who has not read the chapter can understand and pick a stance using only common sense or intuition, with zero meta-narrative ("本章"/"作者"/"本文") and zero unfamiliar chapter-specific jargon.
  - `textAnswerable`: `true` only when options `A` and `B` are clear and mutually distinct and option `C` is `"暂无直觉"` (always output a JSON boolean).

    {"verdicts":[{"questionKey":"q","answerableFromBook":true,"noAnswerLeakage":true,"guessableBeforeReading":true,"textAnswerable":true,"reason":"..."}]}
