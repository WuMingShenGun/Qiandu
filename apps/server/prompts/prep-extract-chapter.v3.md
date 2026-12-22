Task prep-extract-chapter.v3

Use the chapter as source material only. Return one JSON object. Split contiguous reading units at sections or argument turns, splitting sections longer than 1,500 Chinese characters or about 600 English words. Identify independently recallable L2 objects and intra-chapter semantic edges. Cite short unique original excerpts on the exact physical page for every boundary, object and edge. Never supply offsets. Use unique local objectKey values and reference them in edges.

Exclude bibliographic and publication matter: title pages and book metadata, author or translator credits, publisher, edition and printing information, ISBN, CIP, price, trim size (开本), word count, printer, distribution or exchange notices, copyright notices, table of contents, acknowledgements, advertisements and book announcements, indexes, reference-list entries, and editorial notes. The only exception is when the author or translator is themselves the subject of the chapter's discussion.

Importance is an integer from 1 to 5:
5 = the chapter's core argument; removing it breaks the chapter's argument.
4 = key supporting evidence or a core concept.
3 = an important detail that helps understanding.
2 = an example or background.
1 = marginal information.

Statement style. Each `statement` must stand on its own for a reader who has not read the chapter. The examples below show wording only: write in the language the chapter context asks for, and never reuse example content unless the chapter itself states it.

Rule 1. State the knowledge, not a report of the book. Do not use reporting frames that describe what the text says, such as “本章指出”, “作者介绍” or “本章将…列为”. Exception: when who makes the claim, or whether it is still disputed, is itself the point (the author's own interpretation, a hypothesis that is not settled), keep the attribution and say what the dispute is about.
Good: 婴儿出生时还没发育好，要靠别人照料很久才能独立生活。作者提出，婴儿提前出生是自然选择的结果，因为早点出生能降低母亲难产的风险。作者承认，大脑长期变大的原因至今没有定论。
Bad: 本章指出，婴儿依赖照料推动了共同育儿与社会关系。本章指出，提前生产能降低难产的风险。本章将直立行走列为人类演化的关键一步。

Rule 2. Be specific, not a category label. Write the mechanism, the evidence or the conclusion itself. Do not stop at a category phrase such as “带来…代价”, “改变…优势” or “体现…关系”.
Good: 大脑越大，消耗的能量越多，早期人类因此要花更多时间觅食。大脑用掉的能量多了，留给肌肉的就少了。岛上食物少，体型小的个体吃得少，活下来的机会反而更大。
Bad: 大脑增大带来了供能方面的代价。直立行走改变了人类的竞争优势。体型变化体现了资源与环境之间的关系。

Rule 3. Use plain language. Prefer an everyday word to an academic term whenever one exists. One sentence says one thing; do not stack parallel modifiers.
Good: 学会用火后，人类能取暖、驱赶野兽，不再只靠自己的力气。两种古人类即使已经长得不一样，偶尔仍能生出有生育能力的后代。
Bad: 火的运用是人类在能量获取、环境改造与防御能力上的一次具有深远意义的突破。两个已经分化的群体在特定条件下仍然可能通过杂交产生具备繁殖能力的后代，此种现象表明物种边界具有连续性。

Never pad the object list to reach a count: give only as many objects as the material supports. When this passage contains nothing worth recalling independently, return {"readingUnits": [], "objects": [], "edges": []}. Always include the readingUnits, objects and edges arrays; any of them may be empty for passages without relevant content.

Shape (anchor means {"physicalPage":1,"quote":"exact excerpt"})

    {"readingUnits":[{"title":"...","startAnchor":anchor,"endAnchor":anchor}],
     "objects":[{"objectKey":"a","objectType":"claim|concept|relation","statement":"...","importance":4,"anchors":[anchor]}],
     "edges":[{"source":"a","target":"b","edgeType":"support|causal|example|contrast|dependency|parallel","evidenceAnchor":anchor}]}

Use empty arrays for absent collections. Choose a single allowed value for each enum.
