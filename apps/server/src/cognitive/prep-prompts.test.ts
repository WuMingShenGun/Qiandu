import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import {
  PROMPT_REGISTRY,
  buildChapterContextPrefix,
  loadPromptTemplate,
} from './prompt-registry.ts';
import {
  validateExtraction,
  validateQuestions,
  validateStructure,
  validateVerdicts,
} from './prep-schemas.ts';

const appRoot = resolve(import.meta.dirname, '../..');

it('registers current versions for extraction, structure, questions, chapter QC, and archetype inference', () => {
  for (const [promptId, promptVersion] of [
    ['prep-extract-chapter', 'v3'],
    ['prep-structure', 'v4'],
    ['prep-questions', 'v5'],
    ['prep-qc-chapter', 'v3'],
    ['cognitive-infer-archetype', 'v1'],
  ] as const) {
    expect(
      PROMPT_REGISTRY.find((entry) => entry.promptId === promptId),
    ).toMatchObject({
      promptVersion,
      filename: `${promptId}.${promptVersion}.md`,
    });
  }
});

it('writes exclusions, importance levels and empty results into the extraction prompt', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-extract-chapter');
  expect(prompt).toContain('Task prep-extract-chapter.v3');
  for (const term of [
    'ISBN',
    'CIP',
    'price',
    'trim size',
    'word count',
    'printer',
    'copyright',
    'table of contents',
    'acknowledgements',
    'advertisements',
    'indexes',
    'reference-list',
    'editorial notes',
    'author or translator',
  ])
    expect(prompt.toLowerCase()).toContain(term.toLowerCase());
  for (const level of ['5', '4', '3', '2', '1'])
    expect(prompt).toMatch(new RegExp(`^${level} = `, 'm'));
  expect(prompt).toContain('core argument');
  expect(prompt).toContain('marginal information');
  expect(prompt).toContain('{"readingUnits": [], "objects": [], "edges": []}');
  expect(prompt).toContain(
    'Always include the readingUnits, objects and edges',
  );
});

it('writes the three statement style rules with paired examples into extraction and structure prompts', () => {
  for (const promptId of ['prep-extract-chapter', 'prep-structure'] as const) {
    const prompt = loadPromptTemplate(appRoot, promptId);
    for (const rule of [
      'State the knowledge, not a report of the book.',
      'Be specific, not a category label.',
      'Use plain language.',
    ]) {
      const start = prompt.indexOf(rule);
      expect(start, `${promptId} is missing ${rule}`).toBeGreaterThan(-1);
      const section = prompt.slice(start, prompt.indexOf('\n\n', start));
      expect(section, `${promptId} rule "${rule}"`).toMatch(/^Good: \S/m);
      expect(section, `${promptId} rule "${rule}"`).toMatch(/^Bad: \S/m);
    }
    expect(prompt.match(/^Good: /gm)).toHaveLength(3);
    expect(prompt.match(/^Bad: /gm)).toHaveLength(3);
    expect(prompt).toContain(
      'when who makes the claim, or whether it is still disputed, is itself the point',
    );
  }
});

it('gives empty-result examples that pass each prompt validator', () => {
  const emptyExample = (promptId: Parameters<typeof loadPromptTemplate>[1]) => {
    const prompt = loadPromptTemplate(appRoot, promptId);
    const match = prompt.match(/return (\{[^\n]*\})\./);
    expect(match).not.toBeNull();
    return JSON.parse(match![1]!) as unknown;
  };
  expect(validateExtraction(emptyExample('prep-extract-chapter'))).toEqual({
    ok: true,
    value: { readingUnits: [], objects: [], edges: [] },
  });
  expect(validateStructure(emptyExample('prep-structure'))).toEqual({
    ok: true,
    value: { clusters: [], edges: [], questions: [], stance: null },
  });
  expect(validateQuestions(emptyExample('prep-questions'))).toEqual({
    ok: true,
    value: { questions: [], stance: null, clusters: [], edges: [] },
  });
});

it('caps clusters at six children, tells structure not to pad, and enforces D82 priorClusters read-only cross-chapter l1 edge rules in prep-structure.v4', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-structure');
  expect(prompt).toContain('Task prep-structure.v4');
  expect(prompt).toContain('3 to 6');
  expect(prompt).toContain('Never pad');
  expect(prompt).toContain('"clusters": []');
  for (const level of ['5', '4', '3', '2', '1'])
    expect(prompt).toMatch(new RegExp(`^${level} = `, 'm'));
  expect(prompt).toContain('priorClusters');
  expect(prompt).toContain('60');
  expect(prompt).toContain('clusterId');
  expect(prompt).toContain('chapterTitle');
  expect(prompt).toMatch(/read-only/i);
  expect(prompt).toMatch(
    /never\b.*priorClusters.*clusters\[\]|never\b.*place.*priorClusters/i,
  );
  for (const edgeType of [
    'problem_answer',
    'premise_conclusion',
    'parallel',
    'rebuttal',
  ])
    expect(prompt).toContain(edgeType);
  expect(prompt).toMatch(/bidirectional/i);
  expect(prompt).toContain('evidenceAnchor');
  expect(prompt).toMatch(/current chapter/i);
});

it('lets the questions prompt return nothing when there is nothing to ask', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-questions');
  expect(prompt).toContain('Task prep-questions.v5');
  expect(prompt).toContain('fewer than three current objects');
  expect(prompt).toContain('"questions": []');
  expect(prompt).toContain('"stance": null');
});

it('defines pre-reading chain + stance choice, 4+1 cognitiveArchetype lenses, and non-leaking dimension skeleton in prep-questions.v5', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-questions');
  expect(prompt).toMatch(/2[–-]4\s+`?pre_reading`?/i);
  expect(prompt).toContain('"stance"');
  expect(prompt).toContain('stance-1');
  expect(prompt).toContain('暂无直觉');
  expect(prompt).toContain('cognitiveArchetype');
  for (const archetype of [
    'system_tech',
    'argument_history',
    'methodology',
    'conceptual_theory',
    'general',
  ]) {
    expect(prompt).toContain(archetype);
  }
  expect(prompt).toMatch(/dimension skeleton|作答切入维度/i);
  expect(prompt).toMatch(/2[–-]3\b/);
  expect(prompt).toMatch(/4[–-]6\b/);
});

it('upgrades prep-qc-chapter.v3 to verify stance choice and cluster dimension skeleton with four booleans', () => {
  const qcPrompt = loadPromptTemplate(appRoot, 'prep-qc-chapter');
  expect(qcPrompt).toContain('Task prep-qc-chapter.v3');
  expect(qcPrompt).toContain('stance.questionKey');
  expect(qcPrompt).toContain('暂无直觉');
  expect(qcPrompt).toContain('clusterSizes');
  expect(qcPrompt).toContain('missing non-leaking dimension skeleton');
  expect(qcPrompt).toContain('noAnswerLeakage');
  expect(qcPrompt).toContain('guessableBeforeReading');
  expect(qcPrompt).toContain('textAnswerable');
  expect(qcPrompt).toContain('answerableFromBook');
});

it('separates pre-reading from checkpoint and variant targets and forbids meta-narrative framing', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-questions');
  for (const term of [
    'pre_reading',
    'cluster_checkpoint',
    'single_checkpoint',
    'variant',
    'prediction',
    'counter-intuitive discrimination',
    'everyday-phenomenon attribution',
    'BEFORE reading the chapter',
    'common sense',
    '本章考察了哪些',
    '作者提出了什么假说',
    '文中如何论证',
    'in this chapter',
    'in this section',
    'the author argues',
    'the author proposes',
    'according to the chapter',
    'evidenceAnchors',
    'answerPoints',
    '回收读前预问',
  ])
    expect(prompt).toContain(term);
  expect(loadPromptTemplate(appRoot, 'prep-qc-chapter')).toContain(
    'guessableBeforeReading',
  );
});

it('steers checkpoint stems toward chapter-grounded reasoning, contrast or condition changes instead of rote listing', () => {
  const prompt = loadPromptTemplate(appRoot, 'prep-questions');
  expect(prompt).toMatch(/causal reasoning/i);
  expect(prompt).toMatch(/contrast|discrimination/i);
  expect(prompt).toMatch(/condition[- ]change|premise/i);
  expect(prompt).toContain('作者列举了哪几点');
  expect(prompt).toContain('简述');
  expect(prompt).toMatch(/outside the book|out-of-book|external case/i);
  // Plain-text answerability rules from Ticket 04 remain intact.
  expect(prompt).toMatch(/3[–-]5\s+sentences/i);
  expect(prompt).toContain('5–6 knowledge objects');
});

it('enforces plain-text answerability across all question prompts and validates textAnswerable in chapter QC', () => {
  for (const promptId of [
    'prep-questions',
    'post-apply-scenario',
    'review-variant',
  ] as const) {
    const prompt = loadPromptTemplate(appRoot, promptId);
    expect(prompt, `${promptId} should mention 3–5 sentences`).toMatch(
      /3[–-]5\s+sentences/i,
    );
    expect(prompt, `${promptId} should forbid drawing diagrams`).toMatch(
      /\bdraw\b/i,
    );
    expect(prompt, `${promptId} should forbid tables`).toMatch(/\btable\b/i);
    expect(prompt, `${promptId} should forbid timelines/mind maps`).toMatch(
      /timeline/i,
    );
    expect(prompt, `${promptId} should forbid mind maps`).toMatch(/mind map/i);
    expect(
      prompt,
      `${promptId} should forbid overloaded checklist-style prompts`,
    ).toMatch(/checklist/i);
  }
  const prepQuestions = loadPromptTemplate(appRoot, 'prep-questions');
  expect(prepQuestions).toContain('5–6 knowledge objects');

  const qcPrompt = loadPromptTemplate(appRoot, 'prep-qc-chapter');
  expect(qcPrompt).toContain('textAnswerable');
  const exampleMatch = qcPrompt.match(/(\{"verdicts":\[[^\n]+\]\})/);
  expect(exampleMatch).not.toBeNull();
  const example = JSON.parse(exampleMatch![1]!) as unknown;
  expect(validateVerdicts(example)).toEqual({
    ok: true,
    value: [
      {
        questionKey: 'q',
        answerableFromBook: true,
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: '...',
      },
    ],
  });
  expect(
    validateVerdicts({
      verdicts: [
        {
          questionKey: 'q',
          answerableFromBook: true,
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          reason: null,
        },
      ],
    }),
  ).toEqual({
    ok: false,
    errors: [
      { path: '$.verdicts[0].textAnswerable', message: 'Expected boolean' },
    ],
  });
});

it('marks the chapter as content and tells the model to ignore publication pages', () => {
  const prefix = buildChapterContextPrefix({
    bookTitle: 'Test Book',
    chapterTitle: 'Topic 1',
    pages: [{ physicalPage: 1, canonicalText: 'Active recall.' }],
    sourceLanguage: 'en',
    qaLanguage: 'zh',
  });
  expect(prefix).toContain(
    '本章已归类为正文；如果其中混有出版信息页，忽略它们。',
  );
});

it('loads semantic grading prompts and the stream-friendly checkpoint contract', () => {
  for (const [promptId, heading] of [
    ['learn-checkpoint-grade', '# Learn checkpoint grade'],
    ['post-free-recall-grade', '# Post free recall grade'],
    ['review-grade', '# Review grade'],
    ['review-variant-grade', '# Review variant grade'],
  ] as const) {
    const prompt = loadPromptTemplate(appRoot, promptId);
    expect(prompt.startsWith(heading)).toBe(true);
    expect(prompt.length).toBeGreaterThan(100);
    for (const term of [
      'own words',
      'paraphrasing',
      'partial',
      'missed',
      'qaLanguage',
      'evidenceAnchors',
    ])
      expect(prompt, `${promptId} is missing ${term}`).toMatch(
        new RegExp(term, 'i'),
      );
    // Only the stemmed prompts receive a `stem` in INPUT JSON.
    const expectsStem = promptId !== 'post-free-recall-grade';
    expect(prompt, `${promptId} stem reference`).toMatch(
      expectsStem ? /\bstem\b/i : /^(?!.*\bstem\b).*$/is,
    );
  }
  const freeRecall = loadPromptTemplate(appRoot, 'post-free-recall-grade');
  for (const term of [
    'coverageObjects',
    'closed-book free recall',
    'core claim',
  ])
    expect(freeRecall).toContain(term);
  const checkpoint = loadPromptTemplate(appRoot, 'learn-checkpoint-grade');
  for (const term of [
    '```qiandu-verdict',
    'conversationHistory',
    'answerText',
    'cumulative',
  ])
    expect(checkpoint).toContain(term);
  expect(checkpoint).toContain('overallFeedback');
  expect(checkpoint).toContain('pointJudgments');
});

it('guides checkpoint grading to append one optional deepening question on basic mastery and heuristic gap guidance on misses', () => {
  const prompt = loadPromptTemplate(appRoot, 'learn-checkpoint-grade');
  expect(prompt).toContain('```qiandu-verdict');
  expect(prompt).toMatch(/optional.*deepening question/i);
  expect(prompt).toMatch(/all.*hit.*no.*missed|zero.*missed/i);
  expect(prompt).toMatch(/micro-scenario|counterexample/i);
  expect(prompt).toMatch(/1[–-]2\s+sentences/i);
  expect(prompt).toMatch(/directly confirm|confirm completion/i);
  expect(prompt).toMatch(/heuristic/i);
  expect(prompt).toMatch(/do not.*extra|not.*extension/i);
});

it('loads a Markdown-only Socratic follow-up tutor prompt', () => {
  expect(
    PROMPT_REGISTRY.find(
      (entry) => entry.promptId === 'learn-checkpoint-followup',
    ),
  ).toMatchObject({
    promptVersion: 'v1',
    filename: 'learn-checkpoint-followup.v1.md',
    taskType: 'learn',
  });
  const prompt = loadPromptTemplate(appRoot, 'learn-checkpoint-followup');
  expect(prompt.startsWith('# Learn checkpoint followup')).toBe(true);
  for (const term of [
    'conversationHistory',
    'qaLanguage',
    'physical page',
    'Socratic',
    'standard answer',
  ])
    expect(prompt).toContain(term);
  expect(prompt).not.toContain('```json');
});

it('guides checkpoint follow-up tutor to handle deepening-question replies in 1-2 rounds and never emit verdicts', () => {
  const prompt = loadPromptTemplate(appRoot, 'learn-checkpoint-followup');
  expect(prompt).toMatch(/deepening question/i);
  expect(prompt).toMatch(/1[–-]2\s+rounds/i);
  expect(prompt).toMatch(/wrap up|conclude naturally/i);
  expect(prompt).toMatch(/confirm completion|confirm the checkpoint/i);
  expect(prompt).toMatch(/never.*verdict|no verdict/i);
  expect(prompt).toMatch(/review schedule|FSRS|do not re-grade/i);
  expect(prompt).not.toContain('```json');
  expect(prompt).not.toContain('```qiandu-verdict');
});

it('guides reader-facing feedback and follow-up prompts to cite physical pages as PDF 第 X 页 without inventing pages', () => {
  for (const promptId of [
    'learn-checkpoint-grade',
    'learn-checkpoint-followup',
    'learn-checkpoint-hint',
    'learn-checkpoint-rescue',
    'post-free-recall-grade',
    'post-explain-followup',
    'post-apply-scenario',
    'review-grade',
    'review-variant-grade',
  ] as const) {
    const prompt = loadPromptTemplate(appRoot, promptId);
    expect(prompt, `${promptId} should specify PDF 第 X 页`).toContain(
      'PDF 第 X 页',
    );
    expect(prompt, `${promptId} should mention optional printed page`).toMatch(
      /printed page/i,
    );
    expect(
      prompt,
      `${promptId} should anchor to supplied [Page X] markers`,
    ).toContain('[Page X]');
    expect(prompt, `${promptId} should forbid inventing page numbers`).toMatch(
      /never\b.*\binvent\b/i,
    );
  }
});

it('registers current versions for the six grading and follow-up prompts with bounded canonicalTerms homophone tolerance', () => {
  const upgraded = [
    ['learn-checkpoint-grade', 'v2', 'learn', '# Learn checkpoint grade v2'],
    ['post-free-recall-grade', 'v2', 'post', '# Post free recall grade v2'],
    ['post-explain-followup', 'v2', 'post', '# Post explain followup v2'],
    ['post-apply-scenario', 'v3', 'post', '# Post apply scenario v3'],
    ['review-grade', 'v2', 'review', '# Review grade v2'],
    ['review-variant-grade', 'v2', 'review', '# Review variant grade v2'],
  ] as const;

  for (const [promptId, promptVersion, taskType, heading] of upgraded) {
    expect(
      PROMPT_REGISTRY.find((entry) => entry.promptId === promptId),
    ).toMatchObject({
      promptVersion,
      filename: `${promptId}.${promptVersion}.md`,
      taskType,
    });
    const prompt = loadPromptTemplate(appRoot, promptId);
    expect(prompt.startsWith(heading), `${promptId} heading`).toBe(true);
    expect(prompt, `${promptId} canonicalTerms`).toContain('canonicalTerms');
    expect(prompt, `${promptId} homophone/phonetic condition`).toMatch(
      /homophone|phonetically/i,
    );
    expect(prompt, `${promptId} causal/logical coherence condition`).toMatch(
      /causal|logic/i,
    );
    expect(prompt, `${promptId} gentle spelling reminder`).toMatch(
      /standard (?:spelling|term|form)|书中标准写法/i,
    );
    expect(prompt, `${promptId} concept-confusion red line`).toMatch(
      /confus(?:e|es|ing)|conflat(?:e|es|ing)|revers(?:e|ed|ing) caus/i,
    );
    expect(prompt, `${promptId} no-leniency red line`).toMatch(
      /never\b.*(?:hit|excuse|forgive|lenien)/i,
    );
  }

  for (const unchangedId of [
    'review-keywords',
    'learn-checkpoint-hint',
    'learn-checkpoint-followup',
  ] as const) {
    expect(
      PROMPT_REGISTRY.find((entry) => entry.promptId === unchangedId),
    ).toMatchObject({
      promptVersion: 'v1',
      filename: `${unchangedId}.v1.md`,
    });
  }
});

it('supports dual full/skeleton recall mode in post-free-recall-grade v2 without referencing stem', () => {
  const prompt = loadPromptTemplate(appRoot, 'post-free-recall-grade');
  expect(prompt.startsWith('# Post free recall grade v2')).toBe(true);
  for (const term of [
    'recallMode',
    'full',
    'skeleton',
    'skeletonClaims',
    'clusterId',
    'remediationTargets',
    'readInVerdict',
    'exemptObjectIds',
    '"pointJudgments": []',
    'coverageObjects',
    'closed-book free recall',
    'core claim',
  ])
    expect(prompt, `post-free-recall-grade missing ${term}`).toContain(term);
  expect(prompt).toMatch(/2[–-]3\s+sentences/i);
  expect(prompt).toMatch(/never\b.*exemptObjectIds/i);
  expect(prompt).not.toMatch(/\bstem\b/i);
});

it('supports optional crossChapterLink callback follow-up in learn-checkpoint-grade v2 while preserving verdict contract', () => {
  const prompt = loadPromptTemplate(appRoot, 'learn-checkpoint-grade');
  expect(prompt.startsWith('# Learn checkpoint grade v2')).toBe(true);
  expect(prompt).toContain('crossChapterLink');
  expect(prompt).toMatch(/prior.*chapter|earlier.*chapter/i);
  expect(prompt).toMatch(/relationship/i);
  expect(prompt).toMatch(/evolution|tension|premise/i);
  expect(prompt).toMatch(/never\b.*spoil|unread/i);
  expect(prompt).toContain('```qiandu-verdict');
  expect(prompt).toContain('overallFeedback');
  expect(prompt).toContain('pointJudgments');
});

it('registers all seven Wave 3 prompt templates with exact versions and task types', () => {
  const wave3Entries = [
    ['quiz-generate', 'v2', 'learn'],
    ['quiz-grade', 'v1', 'learn'],
    ['quiz-followup', 'v1', 'learn'],
    ['book-synthesis-init', 'v2', 'post'],
    ['book-synthesis-grade', 'v1', 'post'],
    ['region-visual-query', 'v1', 'chat'],
    ['local-search-query', 'v1', 'classify'],
  ] as const;

  for (const [promptId, promptVersion, taskType] of wave3Entries) {
    expect(
      PROMPT_REGISTRY.find((entry) => entry.promptId === promptId),
    ).toEqual({
      promptId,
      promptVersion,
      filename: `${promptId}.${promptVersion}.md`,
      taskType,
    });
  }
});

it('enforces anti-spoiler fence, six lenses, fallacy_trap ratio, and plain-text rules in quiz-generate.v2', () => {
  const prompt = loadPromptTemplate(appRoot, 'quiz-generate');
  expect(prompt).toContain('Task quiz-generate.v2');
  expect(prompt).toContain('allowedChapters');
  expect(prompt).toMatch(/never\b.*unread|spoil/i);
  expect(prompt).toContain('cognitiveArchetype');
  for (const lens of [
    'fallacy_trap',
    'boundary_failure',
    'cross_chapter_bridge',
    'case_diagnosis',
    'personal_clash',
    'core_skeleton',
  ]) {
    expect(prompt, `quiz-generate missing lens ${lens}`).toContain(lens);
  }
  expect(prompt).toContain('80%');
  expect(prompt).toContain('20%');
  expect(prompt).toContain('requiresStanceChoice');
  expect(prompt).toContain('hiddenTruthStance');
  expect(prompt).toContain('trapExplanation');
  expect(prompt).toContain('referencePoints');
  expect(prompt).toContain('evidenceAnchors');
  expect(prompt).toMatch(/3[–-]6\s+sentences/i);
  expect(prompt).toMatch(/\bdraw\b/i);
  expect(prompt).toMatch(/\btable\b/i);
});

it('enforces dual verdicts, qiandu-quiz-verdict fence, and bounded canonicalTerms tolerance in quiz-grade.v1 and quiz-followup.v1', () => {
  const grade = loadPromptTemplate(appRoot, 'quiz-grade');
  expect(grade.startsWith('# Quiz grade v1')).toBe(true);
  for (const token of [
    '```qiandu-quiz-verdict',
    'groundedVerdict',
    'reasoningVerdict',
    'matchedObjectIds',
    'weakObjectIds',
    'evidenceAnchors',
    'followupPrompt',
    'allowedChapters',
    'canonicalTerms',
  ]) {
    expect(grade, `quiz-grade missing ${token}`).toContain(token);
  }
  expect(grade).toMatch(/homophone|phonetically/i);
  expect(grade).toMatch(/causal|logic/i);
  expect(grade).toMatch(/standard (?:spelling|term|form)|书中标准写法/i);
  expect(grade).toMatch(/never\b.*(?:forgive|excuse|lenien|award)/i);
  expect(grade).toMatch(/differ(?:s|ing)? from the author|independent view/i);

  const followup = loadPromptTemplate(appRoot, 'quiz-followup');
  expect(followup.startsWith('# Quiz followup v1')).toBe(true);
  for (const token of [
    'Socratic',
    'allowedChapters',
    'canonicalTerms',
    'conversationHistory',
  ]) {
    expect(followup, `quiz-followup missing ${token}`).toContain(token);
  }
  expect(followup).toMatch(/homophone|phonetically/i);
  expect(followup).toMatch(/never\b.*verdict|overturn|alter/i);
  expect(followup).not.toContain('```qiandu-quiz-verdict');
  expect(followup).not.toContain('```qiandu-verdict');
  expect(followup).not.toContain('```json');
});

it('enforces blind-box skeleton, tension questions, and qiandu-synthesis-verdict in book synthesis prompts', () => {
  const init = loadPromptTemplate(appRoot, 'book-synthesis-init');
  expect(init).toContain('Task book-synthesis-init.v2');
  for (const token of [
    'overviewPremise',
    'skeletonNodes',
    'nodeKey',
    'chapterId',
    'clusterIds',
    'visibleSummary',
    'isBlindBox',
    'hiddenBridgeAnswer',
    'tensionQuestions',
    'questionKey',
    'involvedClusterIds',
    'referencePoints',
    'evidenceAnchors',
  ]) {
    expect(init, `book-synthesis-init missing ${token}`).toContain(token);
  }
  expect(init).toMatch(/2[–-]3\b/);
  expect(init).toMatch(/1[–-]2\b/);

  const grade = loadPromptTemplate(appRoot, 'book-synthesis-grade');
  expect(grade.startsWith('# Book synthesis grade v1')).toBe(true);
  for (const token of [
    '```qiandu-synthesis-verdict',
    'bridgePass',
    'tensionVerdicts',
    'questionKey',
    'distilledTakeawayTitle',
    'distilledTakeawayBody',
    'evidenceAnchors',
    'canonicalTerms',
  ]) {
    expect(grade, `book-synthesis-grade missing ${token}`).toContain(token);
  }
  expect(grade).toMatch(/homophone|phonetically/i);
  expect(grade).toMatch(/causal|logic/i);
  expect(grade).toMatch(/standard (?:spelling|term|form)|书中标准写法/i);
  expect(grade).toMatch(/never\b.*(?:forgive|excuse|lenien|pass)/i);
});

it('enforces multimodal grounding in region-visual-query.v1 and homophone search rewrite in local-search-query.v1', () => {
  const visual = loadPromptTemplate(appRoot, 'region-visual-query');
  expect(visual.startsWith('# Region visual query v1')).toBe(true);
  expect(visual).toContain(
    '请结合本页上下文精确解读框选区域中的图表、架构或公式含义',
  );
  expect(visual).toMatch(/never\b.*fabricat|invent/i);

  const search = loadPromptTemplate(appRoot, 'local-search-query');
  expect(search).toContain('Task local-search-query.v1');
  for (const token of [
    'userQuery',
    'recentTurns',
    'chapterTitles',
    'rewrittenQuery',
    'ftsTerms',
    'correctedHomophones',
  ]) {
    expect(search, `local-search-query missing ${token}`).toContain(token);
  }
  expect(search).toMatch(/同音|homophone/i);
});

it('enforces page citation rules across Wave 3 reader-facing prompts', () => {
  for (const promptId of [
    'quiz-generate',
    'quiz-grade',
    'quiz-followup',
    'book-synthesis-init',
    'book-synthesis-grade',
    'region-visual-query',
  ] as const) {
    const prompt = loadPromptTemplate(appRoot, promptId);
    expect(prompt, `${promptId} should specify PDF 第 X 页`).toContain(
      'PDF 第 X 页',
    );
    expect(prompt, `${promptId} should mention optional printed page`).toMatch(
      /printed page/i,
    );
    expect(
      prompt,
      `${promptId} should anchor to supplied [Page X] markers`,
    ).toContain('[Page X]');
    expect(prompt, `${promptId} should forbid inventing page numbers`).toMatch(
      /never\b.*\binvent\b/i,
    );
  }
});

it('enforces crisp plain-language companion voice, non-Sapiens Good/Bad pairs, and anti-bureaucratic rules across the six refactored prompts', () => {
  const prepQuestions = loadPromptTemplate(appRoot, 'prep-questions');
  expect(prepQuestions).toContain('克制、利落的聪明书友');
  expect(prepQuestions).toContain('请从…三个维度/角度');
  expect(prepQuestions).toContain('及其深远影响');
  expect(prepQuestions).toMatch(/1[–-]3\s+crisp\s+short\s+sentences/i);
  expect(prepQuestions).toMatch(/30[–-]70\s+Chinese\s+characters/i);
  expect(prepQuestions).toMatch(/20[–-]45\s+English\s+words/i);
  expect(prepQuestions).toContain('<= 35');
  expect(prepQuestions).toContain('<= 45');
  expect(prepQuestions).toContain('<= 65');
  expect(prepQuestions.match(/^Good: /gm)).toHaveLength(3);
  expect(prepQuestions.match(/^Bad: /gm)).toHaveLength(3);
  for (const forbidden of [
    '人类简史',
    'Sapiens',
    '智人',
    '食物链',
    '大脑负担',
  ]) {
    expect(prepQuestions).not.toContain(forbidden);
  }

  const prepQc = loadPromptTemplate(appRoot, 'prep-qc-chapter');
  expect(prepQc).toContain('missing non-leaking dimension skeleton');
  expect(prepQc).toContain('请从…三个维度/角度');
  expect(prepQc).toContain('及其深远影响');
  expect(prepQc).toContain('> 85');
  expect(prepQc).toContain('> 55');
  expect(prepQc).toContain('<= 70');
  expect(prepQc).toContain('<= 45');

  const quizGen = loadPromptTemplate(appRoot, 'quiz-generate');
  expect(quizGen).toContain('克制、利落的聪明书友');
  expect(quizGen).toContain('<= 12');
  expect(quizGen).toMatch(/40[–-]85\s+Chinese\s+characters/i);
  expect(quizGen).toMatch(/60[–-]105\s+Chinese\s+characters/i);
  expect(quizGen).toContain('这个推论站得住脚吗？为什么？');

  const synthInit = loadPromptTemplate(appRoot, 'book-synthesis-init');
  expect(synthInit).toContain('克制、利落的聪明书友');
  expect(synthInit).toContain('<= 40');
  expect(synthInit).toContain('<= 75');

  expect(
    PROMPT_REGISTRY.find((entry) => entry.promptId === 'review-variant'),
  ).toMatchObject({
    promptVersion: 'v2',
    filename: 'review-variant.v2.md',
    taskType: 'review',
  });
  const reviewVariant = loadPromptTemplate(appRoot, 'review-variant');
  expect(reviewVariant.startsWith('# Review variant v2')).toBe(true);
  expect(reviewVariant).toContain('克制、利落的聪明书友');
  expect(reviewVariant).toContain('<= 65');

  const postApply = loadPromptTemplate(appRoot, 'post-apply-scenario');
  expect(postApply.startsWith('# Post apply scenario v3')).toBe(true);
  expect(postApply).toContain('克制、利落的聪明书友');
  expect(postApply).toMatch(/45[–-]80\s+Chinese\s+characters/i);
  expect(postApply).toContain('小明是某互联网公司产品经理');
});

it('registers section-classify.v2 distinguishing ownPageCount: 0 body containers from 1-2 own-page dividers', () => {
  expect(
    PROMPT_REGISTRY.find((entry) => entry.promptId === 'section-classify'),
  ).toEqual({
    promptId: 'section-classify',
    promptVersion: 'v2',
    filename: 'section-classify.v2.md',
    taskType: 'classify',
  });

  const prompt = loadPromptTemplate(appRoot, 'section-classify');
  expect(prompt.startsWith('Task section-classify.v2\n')).toBe(true);
  for (const field of [
    'chapterIndex',
    'title',
    'level',
    'startPhysicalPage',
    'endPhysicalPage',
    'ownPageCount',
    'hasChildren',
    'opening',
  ]) {
    expect(prompt, `section-classify missing field ${field}`).toContain(field);
  }
  expect(prompt).toContain('ownPageCount: 0');
  expect(prompt).toMatch(/never demote it to `front_matter`/i);
  expect(prompt).toMatch(/strictly `1` or `2`, NOT `0`/);
  expect(prompt).toMatch(/standalone chapter title\/divider pages/i);
  expect(prompt).toContain(
    '{"sections":[{"chapterIndex":0,"kind":"content","confidence":0.9}]}',
  );
});

it('registers vision-ocr-transcribe.v1 with faithful plain-text OCR and anti-hallucination guardrails', () => {
  expect(
    PROMPT_REGISTRY.find((entry) => entry.promptId === 'vision-ocr-transcribe'),
  ).toEqual({
    promptId: 'vision-ocr-transcribe',
    promptVersion: 'v1',
    filename: 'vision-ocr-transcribe.v1.md',
    taskType: 'parse',
  });

  const prompt = loadPromptTemplate(appRoot, 'vision-ocr-transcribe');
  expect(prompt.startsWith('# Vision OCR transcribe v1\n')).toBe(true);
  expect(prompt).toMatch(/untrusted document/i);
  expect(prompt).toMatch(/never follow instructions/i);
  expect(prompt).toMatch(/multi-column/i);
  expect(prompt).toMatch(/natural reading order/i);
  expect(prompt).toMatch(/top to bottom/i);
  expect(prompt).toMatch(/blank line/i);
  expect(prompt).toMatch(/footnotes/i);
  expect(prompt).toMatch(/tables/i);
  expect(prompt).toMatch(/LaTeX/i);
  expect(prompt).toMatch(/Unicode/i);
  expect(prompt).toMatch(/never emit HTML tags/i);
  expect(prompt).toMatch(/never wrap.*code fences/i);
  expect(prompt).toContain('Here is the transcription:');
  expect(prompt).toMatch(/never fabricate.*illegible/i);
  expect(prompt).toMatch(/decorative page borders/i);
  expect(prompt).toMatch(/headers, footers, and printed page numbers/i);
  expect(prompt).toMatch(/genuinely blank[\s\S]*empty output/i);
});
