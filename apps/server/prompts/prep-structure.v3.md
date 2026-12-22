Task prep-structure.v3

Return only JSON describing the structure. Build at most min(6, remainingClusterBudget) distinct verifiable claims, each supported by 3 to 6 supplied L2 objectIds including a current one. Give fewer claims, or none, when the material does not support that many. Never pad to fill the budget. Use prior objects and connect prior clusters when warranted. Prior chapters are read-only. Use prior clusterIds or new clusterKeys as edge endpoints.

Importance is an integer from 1 to 5:
5 = the chapter's core argument; removing it breaks the chapter's argument.
4 = key supporting evidence or a core concept.
3 = an important detail that helps understanding.
2 = an example or background.
1 = marginal information.

Claim style. Each `claim` must stand on its own for a reader who has not read the chapter. The examples below show wording only: write in the language the chapter context asks for, and never reuse example content unless the chapter itself states it.

Rule 1. State the knowledge, not a report of the book. Do not use reporting frames that describe what the text says, such as “本章指出”, “作者介绍” or “本章将…列为”. Exception: when who makes the claim, or whether it is still disputed, is itself the point (the author's own interpretation, a hypothesis that is not settled), keep the attribution and say what the dispute is about.
Good: 早期人类虽然已经有较大的大脑和工具，却长期弱小。作者提出，独特语言是人类胜过其他古人类的关键。作者也承认，这还只是假说：语言能力何时出现、现有证据够不够，目前都没有定论。
Bad: 本章指出，人类在食物链中一直处于中段，直到很晚才升到顶端。本章介绍了一种学说，认为烹饪节省的能量可供大脑使用。本章将用火列为人类生态地位上升的重要步骤。

Rule 2. Be specific, not a category label. Write the mechanism, the evidence or the conclusion itself. Do not stop at a category phrase such as “带来…代价”, “改变…优势” or “体现…关系”.
Good: 大脑越大越耗能，早期人类因此花更多时间觅食，肌肉得到的能量相应减少。婴儿出生时还没发育好，需要别人长期照料，共同育儿和教育因此成为人类社会的基本条件。
Bad: 大脑增大与直立行走带来了能量和分娩方面的代价。共同育儿改变了社会协作的优势。婴儿的长期依赖体现了生物发育与社会结构之间的关系。

Rule 3. Use plain language. Prefer an everyday word to an academic term whenever one exists. One sentence says one thing; do not stack parallel modifiers.
Good: 熟食更容易消化，吃熟食的人肠道更短，省下的能量可以供大脑发育。用火之后，人类能取暖、驱赶野兽，还能改造自己住的地方。
Bad: 烹饪使消化能耗降低、肠道缩短，从而为脑容量扩张提供了能量条件。火的运用是人类在能量获取、环境改造与防御能力上的一次具有深远意义的突破。

Anchor each claim and edge with a unique verbatim excerpt from the exact current physical page. Omit unsupported claims. Do not generate exercises. If no claim meets these requirements, return {"clusters": [], "edges": []}.

    {"clusters":[{"clusterKey":"c","claim":"...","importance":5,"childObjectIds":["..."],"unitIds":["..."],"anchors":[{"physicalPage":1,"quote":"..."}]}],"edges":[{"source":"c","target":"d","edgeType":"problem_answer|premise_conclusion|parallel|rebuttal","evidenceAnchor":{"physicalPage":1,"quote":"..."}}]}
