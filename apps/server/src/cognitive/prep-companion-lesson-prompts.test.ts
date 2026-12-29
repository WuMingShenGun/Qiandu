import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPrepCompanionLessonPrompt,
  buildPrepQcCompanionLessonPrompt,
  parseCompanionLessonDraft,
  parseCompanionLessonQcOutput,
  validateCompanionLessonDraft,
  validateCompanionLessonQcOutput,
  type CompanionLessonDraft,
  type CompanionLessonQcOutput,
  type PrepCompanionLessonPromptInput,
  type PrepQcCompanionLessonPromptInput,
} from './prep-companion-lesson-prompts.ts';
import {
  PROMPT_REGISTRY,
  loadPromptTemplate,
  promptVersionOf,
} from './prompt-registry.ts';

const appRoot = resolve(import.meta.dirname, '../..');

const sampleLessonDraft: CompanionLessonDraft = {
  contradictionMap: {
    coreQuestion:
      '高并发读写下，为什么看似稳妥的“先删缓存再写库”反而更容易留下长期旧值？',
    targetMisconception:
      '多数人凭直觉认为只要在更新前把缓存清空，后续请求就一定能读到最新数据。',
  },
  priorHook: {
    question:
      '高并发更新热点商品库存时，哪一种顺序更容易让页面长期显示旧库存？',
    options: [
      { key: 'A', label: '先删缓存，再把新库存写入数据库' },
      { key: 'B', label: '先写数据库，再删掉旧缓存' },
      { key: 'C', label: '暂无直觉' },
    ],
  },
  clusters: [
    {
      clusterKey: 'c-cache-race',
      teaser: '明明先清了缓存，为什么旧数据还是像幽灵一样钻了回去？',
      dilemmaCase: {
        prompt:
          '秒杀高峰里，工程师为了省心选择先删缓存再写新库存，结果监控发现商品页长时间卡在旧数字。按你的直觉，并发请求是在哪一步把旧值又塞回来的？',
        anchor: {
          physicalPage: 12,
          quote: 'Deleting the cache before updating the database seems clean.',
        },
        antiSpoilerCheckNote:
          '隐去了并发读请求回填旧值的具体交错时序与延迟双删机制，未读本段也能凭直觉猜测卡点。',
      },
      commonMisconceptions: [
        '以为缓存删除操作和数据库写入之间不会插入并发读请求。',
        '把短期缓存不一致误当成数据库事务隔离级别不够。',
      ],
      boundaryStressTests: [
        '如果这套商品库存写入频率极低、但单次读请求回源耗时高达 2 秒，改用“先写库再删缓存”后还会不会踩到脏读边界？',
      ],
      unitBeatGuides: [
        {
          unitId: 'u-1',
          focusHint: '留意两个并发请求一读一写交错时的先后顺序。',
          anchor: {
            physicalPage: 12,
            quote: 'Two concurrent requests interleave between read and write.',
          },
        },
      ],
    },
  ],
};

const sampleQcOutput: CompanionLessonQcOutput = {
  priorHookVerdict: {
    answerableFromBook: true,
    noAnswerLeakage: true,
    guessableBeforeReading: true,
    textAnswerable: true,
    reason: '符合读前直觉可猜与零剧透要求。',
  },
  clusterVerdicts: [
    {
      clusterKey: 'c-cache-race',
      answerableFromBook: true,
      noAnswerLeakage: true,
      dilemmaNoSpoiler: true,
      textAnswerable: true,
      reason: '困境案例隐去了并发回填机制，边界压测可自然用纯文本作答。',
    },
  ],
};

describe('Stage 2 companion lesson prep & QC prompts', () => {
  it('registers prep-companion-lesson and prep-qc-companion-lesson v1 with prep taskType', () => {
    for (const promptId of [
      'prep-companion-lesson',
      'prep-qc-companion-lesson',
    ] as const) {
      const entry = PROMPT_REGISTRY.find((item) => item.promptId === promptId);
      expect(entry, `${promptId} registry entry`).toEqual({
        promptId,
        promptVersion: 'v1',
        filename: `${promptId}.v1.md`,
        taskType: 'prep',
      });
      expect(promptVersionOf(promptId)).toBe(`${promptId}.v1`);
      expect(loadPromptTemplate(appRoot, promptId)).not.toBe('');
    }
  });

  it('enforces anti-spoiler, 4+1 archetypes, restrained voice, forbidden terms, verbatim quotes, and repair mode in prep-companion-lesson.v1.md', () => {
    const prompt = loadPromptTemplate(appRoot, 'prep-companion-lesson');

    expect(prompt.startsWith('Task prep-companion-lesson.v1')).toBe(true);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toContain('克制、利落的聪明书友');
    expect(prompt).toContain('orderedClusters');
    expect(prompt).toContain('readingUnits');
    expect(prompt).toContain('qaLanguage');
    expect(prompt).toContain('repairTargets');
    expect(prompt).toContain('暂无直觉');

    // Empty-result example passes the validator
    const emptyMatch = prompt.match(/return (\{[^\n]*\})\./);
    expect(emptyMatch).not.toBeNull();
    expect(validateCompanionLessonDraft(JSON.parse(emptyMatch![1]!))).toEqual({
      ok: true,
      value: {
        contradictionMap: null,
        priorHook: null,
        clusters: [],
      },
    });

    // 4+1 cognitive archetypes
    for (const archetype of [
      'system_tech',
      'argument_history',
      'methodology',
      'conceptual_theory',
      'general',
    ]) {
      expect(prompt, `archetype ${archetype}`).toContain(archetype);
    }

    // Forbidden meta-narrative & internal terms explicitly banned
    for (const forbidden of [
      '本章',
      '作者认为',
      '本文',
      'L1/L2',
      '论证簇',
      '簇',
      '知识对象',
      'FSRS',
      'reading_unit',
      '检查点',
    ]) {
      expect(prompt, `forbids ${forbidden}`).toContain(forbidden);
    }

    // Required schema keys & anti-spoiler discipline
    for (const key of [
      '"contradictionMap"',
      '"coreQuestion"',
      '"targetMisconception"',
      '"priorHook"',
      '"clusters"',
      '"clusterKey"',
      '"teaser"',
      '"dilemmaCase"',
      '"antiSpoilerCheckNote"',
      '"commonMisconceptions"',
      '"boundaryStressTests"',
      '"unitBeatGuides"',
      '"unitId"',
      '"focusHint"',
    ]) {
      expect(prompt, `schema key ${key}`).toContain(key);
    }
    expect(prompt).toMatch(/never translate/i);
    expect(prompt).toMatch(/anti-spoiler/i);
  });

  it('enforces dilemmaNoSpoiler and strict boolean QC gates in prep-qc-companion-lesson.v1.md', () => {
    const prompt = loadPromptTemplate(appRoot, 'prep-qc-companion-lesson');

    expect(prompt.startsWith('Task prep-qc-companion-lesson.v1')).toBe(true);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toContain('克制、利落的聪明书友');
    expect(prompt).toContain('暂无直觉');

    for (const key of [
      '"priorHookVerdict"',
      '"clusterVerdicts"',
      '"clusterKey"',
      '"answerableFromBook"',
      '"noAnswerLeakage"',
      '"guessableBeforeReading"',
      '"dilemmaNoSpoiler"',
      '"textAnswerable"',
      '"reason"',
    ]) {
      expect(prompt, `qc schema key ${key}`).toContain(key);
    }
    expect(prompt).toMatch(
      /dilemmaCase\.prompt.*teaser|teaser.*dilemmaCase\.prompt/,
    );
    expect(prompt).toMatch(/quote the exact spoiling snippet/i);
    expect(prompt).toContain('L1/L2');
    expect(prompt).toContain('论证簇');
    expect(prompt).toContain('FSRS');
    expect(prompt).toContain('reading_unit');
  });

  it('builds lesson generation and QC prompts with chapter context prefix and repair targets', () => {
    const genInput: PrepCompanionLessonPromptInput = {
      chapterContext: {
        bookTitle: '分布式缓存实战',
        chapterTitle: '第 2 章 缓存与数据库一致性',
        pages: [
          {
            physicalPage: 12,
            canonicalText:
              'Deleting the cache before updating the database seems clean. Two concurrent requests interleave between read and write.',
          },
        ],
        sourceLanguage: 'en',
        qaLanguage: 'zh',
      },
      orderedClusters: [
        {
          clusterKey: 'c-cache-race',
          claim: '先删缓存再写库在高并发下会被旧读回填导致长期脏读。',
          unitIds: ['u-1'],
          childObjects: [
            {
              objectId: 'obj-1',
              statement: '读请求在写库提交前读到旧值并回写缓存。',
            },
          ],
          anchors: [
            {
              physicalPage: 12,
              quote:
                'Deleting the cache before updating the database seems clean.',
            },
          ],
        },
      ],
      readingUnits: [
        {
          unitId: 'u-1',
          title: '旁路缓存并发交错',
          startAnchor: {
            physicalPage: 12,
            quote:
              'Deleting the cache before updating the database seems clean.',
          },
          endAnchor: {
            physicalPage: 12,
            quote: 'Two concurrent requests interleave between read and write.',
          },
        },
      ],
      cognitiveArchetype: 'system_tech',
      qaLanguage: 'zh',
      repairTargets: {
        clusters: [
          {
            clusterKey: 'c-cache-race',
            reason: 'dilemmaNoSpoiler: 提前说出了“旧值回填”结论',
          },
        ],
      },
    };

    const lessonPrompt = buildPrepCompanionLessonPrompt(appRoot, genInput);
    expect(lessonPrompt).toContain('Book: 分布式缓存实战');
    expect(lessonPrompt).toContain('[Page 12]');
    expect(lessonPrompt).toContain('Task prep-companion-lesson.v1');
    expect(lessonPrompt).toContain('INPUT JSON');
    expect(lessonPrompt).toContain('"cognitiveArchetype":"system_tech"');
    expect(lessonPrompt).toContain('"repairTargets"');
    expect(lessonPrompt).toContain('c-cache-race');

    const qcInput: PrepQcCompanionLessonPromptInput = {
      chapterContextPrefix: 'Book: 分布式缓存实战\n\n[Page 12]\nCache text.',
      cognitiveArchetype: 'system_tech',
      qaLanguage: 'zh',
      orderedClusters: genInput.orderedClusters,
      readingUnits: genInput.readingUnits,
      lessonDraft: sampleLessonDraft,
    };
    const qcPrompt = buildPrepQcCompanionLessonPrompt(appRoot, qcInput);
    expect(qcPrompt).toContain('Book: 分布式缓存实战');
    expect(qcPrompt).toContain('Task prep-qc-companion-lesson.v1');
    expect(qcPrompt).toContain('INPUT JSON');
    expect(qcPrompt).toContain('"lessonDraft"');
    expect(qcPrompt).toContain('antiSpoilerCheckNote');
  });

  it('parses and validates companion lesson drafts (full & repair mode) and rejects malformed shapes', () => {
    const parsedFull = parseCompanionLessonDraft(
      `\`\`\`json\n${JSON.stringify(sampleLessonDraft)}\n\`\`\``,
    );
    expect(parsedFull.ok).toBe(true);
    if (parsedFull.ok) {
      expect(parsedFull.value.priorHook?.options[2]).toEqual({
        key: 'C',
        label: '暂无直觉',
      });
      expect(
        parsedFull.value.clusters[0]?.dilemmaCase.anchor.physicalPage,
      ).toBe(12);
      expect(parsedFull.value.clusters[0]?.unitBeatGuides).toHaveLength(1);
    }

    // Repair-mode partial payload (only repairing one cluster)
    const repairPayload = validateCompanionLessonDraft({
      contradictionMap: null,
      priorHook: null,
      clusters: sampleLessonDraft.clusters,
    });
    expect(repairPayload.ok).toBe(true);

    // Reject wrong option ordering in priorHook
    expect(
      validateCompanionLessonDraft({
        ...sampleLessonDraft,
        priorHook: {
          question: '测试问题',
          options: [
            { key: 'B', label: '选项二' },
            { key: 'A', label: '选项一' },
            { key: 'C', label: '暂无直觉' },
          ],
        },
      }).ok,
    ).toBe(false);

    // Reject empty dilemma quote
    expect(
      validateCompanionLessonDraft({
        ...sampleLessonDraft,
        clusters: [
          {
            ...sampleLessonDraft.clusters[0]!,
            dilemmaCase: {
              ...sampleLessonDraft.clusters[0]!.dilemmaCase,
              anchor: { physicalPage: 12, quote: '   ' },
            },
          },
        ],
      }).ok,
    ).toBe(false);

    // Reject > 3 commonMisconceptions
    expect(
      validateCompanionLessonDraft({
        ...sampleLessonDraft,
        clusters: [
          {
            ...sampleLessonDraft.clusters[0]!,
            commonMisconceptions: ['误区1', '误区2', '误区3', '误区4'],
          },
        ],
      }).ok,
    ).toBe(false);

    // Reject > 2 boundaryStressTests or empty boundaryStressTests
    expect(
      validateCompanionLessonDraft({
        ...sampleLessonDraft,
        clusters: [
          {
            ...sampleLessonDraft.clusters[0]!,
            boundaryStressTests: ['压测1', '压测2', '压测3'],
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateCompanionLessonDraft({
        ...sampleLessonDraft,
        clusters: [
          {
            ...sampleLessonDraft.clusters[0]!,
            boundaryStressTests: [],
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it('parses and validates companion lesson QC verdicts including dilemmaNoSpoiler', () => {
    const parsedQc = parseCompanionLessonQcOutput(
      JSON.stringify(sampleQcOutput),
    );
    expect(parsedQc.ok).toBe(true);
    if (parsedQc.ok) {
      expect(parsedQc.value.priorHookVerdict?.guessableBeforeReading).toBe(
        true,
      );
      expect(parsedQc.value.clusterVerdicts[0]?.dilemmaNoSpoiler).toBe(true);
    }

    // Allows null priorHookVerdict for cluster-only repair QC
    expect(
      validateCompanionLessonQcOutput({
        priorHookVerdict: null,
        clusterVerdicts: [
          {
            clusterKey: 'c-cache-race',
            answerableFromBook: true,
            noAnswerLeakage: false,
            dilemmaNoSpoiler: false,
            textAnswerable: true,
            reason: 'dilemmaCase.prompt 提前剧透了“旧值回填”结论',
          },
        ],
      }).ok,
    ).toBe(true);

    // Reject missing dilemmaNoSpoiler boolean
    expect(
      validateCompanionLessonQcOutput({
        priorHookVerdict: sampleQcOutput.priorHookVerdict,
        clusterVerdicts: [
          {
            clusterKey: 'c-cache-race',
            answerableFromBook: true,
            noAnswerLeakage: true,
            textAnswerable: true,
            reason: 'missing dilemmaNoSpoiler',
          },
        ],
      }).ok,
    ).toBe(false);

    // Reject non-boolean verdict flag
    expect(
      validateCompanionLessonQcOutput({
        priorHookVerdict: {
          ...sampleQcOutput.priorHookVerdict,
          guessableBeforeReading: 'yes',
        },
        clusterVerdicts: [],
      }).ok,
    ).toBe(false);
  });
});
