import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCompanionCoachPrompt,
  buildCompanionGradePrompt,
  buildCompanionInterjectionPrompt,
  buildCompanionMilestonePrompt,
  parseCompanionGradeOutput,
  parseCompanionMilestoneOutput,
  validateCompanionGradeOutput,
  validateCompanionMilestoneOutput,
} from './companion-prompts.ts';
import {
  PROMPT_REGISTRY,
  loadPromptTemplate,
  promptVersionOf,
} from './prompt-registry.ts';

const appRoot = resolve(import.meta.dirname, '../..');

describe('companion dialogue flow prompts', () => {
  it('registers all 4 companion v1 prompts with chat taskType', () => {
    const expected = [
      'companion-coach',
      'companion-grade',
      'companion-interjection',
      'companion-milestone',
    ] as const;

    for (const promptId of expected) {
      const entry = PROMPT_REGISTRY.find((item) => item.promptId === promptId);
      expect(entry, `${promptId} registry entry`).toEqual({
        promptId,
        promptVersion: 'v1',
        filename: `${promptId}.v1.md`,
        taskType: 'chat',
      });
      expect(promptVersionOf(promptId)).toBe(`${promptId}.v1`);
      expect(loadPromptTemplate(appRoot, promptId)).not.toBe('');
    }
  });

  it('enforces persona, hard guardrails, archetypes, dual tracks, light mode, jump-in, prerequisites, and 4-tier hints in companion-coach', () => {
    const prompt = loadPromptTemplate(appRoot, 'companion-coach');

    expect(prompt.startsWith('# Companion coach v1')).toBe(true);
    // Hard guardrails
    expect(prompt).toMatch(/每轮最多.*1\s*个/);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toMatch(/0–100\s*信心值/);
    expect(prompt).toMatch(/预计阅读\/答题分钟数|倒计时/);
    expect(prompt).toContain('qa_language');
    expect(prompt).toMatch(/绝不翻译原文引文/);

    // Forbidden internal terms & natural reader-facing vocabulary
    for (const forbidden of [
      'L1/L2',
      '论证簇',
      '知识对象',
      'FSRS',
      'Hard',
      'Again',
      'Easy',
      'reading_unit',
      '检查点',
      '能力表',
    ]) {
      expect(prompt, `companion-coach forbids ${forbidden}`).toContain(
        forbidden,
      );
    }
    for (const naturalTerm of ['论点', '知识点', '回顾', '备课', '这一小段']) {
      expect(
        prompt,
        `companion-coach uses natural term ${naturalTerm}`,
      ).toContain(naturalTerm);
    }

    // 4+1 cognitive archetypes
    for (const archetype of [
      'system_tech',
      'argument_history',
      'methodology',
      'conceptual_theory',
      'general',
    ]) {
      expect(prompt, `companion-coach archetype ${archetype}`).toContain(
        archetype,
      );
    }

    // Dual track + light mode + anti-spoiler + Feynman & boundary stress-test
    expect(prompt).toContain('read_guided');
    expect(prompt).toContain('coach_explain');
    expect(prompt).toContain("intensity = 'light'");
    expect(prompt).toContain('矛盾地图');
    expect(prompt).toContain('先验立场');
    expect(prompt).toMatch(/防剧透|绝不泄露作者的结论/);
    expect(prompt).toContain('微型费曼复述');
    expect(prompt).toContain('边界压力测试');
    expect(prompt).toContain('[B#]');
    expect(prompt).toMatch(/3\s*句矛盾地图/);
    expect(prompt).toContain('If-Then');

    // Jump-in & 1-hop prerequisite 3-state handling
    expect(prompt).toContain('jump_in_intro');
    expect(prompt).toMatch(/2\s*句定位开场/);
    expect(prompt).toContain('unlearned');
    expect(prompt).toContain('weak_or_fading');
    expect(prompt).toContain('mastered');
    expect(prompt).toContain('认知魔术贴');
    expect(prompt).toMatch(/绝不要求读者离开当前页/);

    // 4-tier progressive hints
    for (const tier of [
      'direction',
      'keywords',
      'half_answer',
      'full_answer',
    ]) {
      expect(prompt, `companion-coach hint tier ${tier}`).toContain(tier);
    }
    expect(prompt).toContain('hint_level');

    // Chapter closing rescue + cross-domain stitching
    expect(prompt).toContain('跨界缝合');
    expect(prompt).toMatch(/1\s*轮极短核心回忆/);
  });

  it('enforces strict JSON grading, canonicalTerms homophone tolerance, anti-copy partial rule, and optional If-Then in companion-grade', () => {
    const prompt = loadPromptTemplate(appRoot, 'companion-grade');

    expect(prompt.startsWith('# Companion grade v1')).toBe(true);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toMatch(/严格合法的\s*JSON/);

    // canonicalTerms homophone & spoken Chinese tolerance + red line
    expect(prompt).toContain('canonicalTerms');
    expect(prompt).toMatch(/口语化/);
    expect(prompt).toMatch(/同音错字|同音字/);
    expect(prompt).toMatch(/零宽容红线/);

    // Verbatim copy-paste detection against unit source -> stable partial
    expect(prompt).toContain('copyDetected');
    expect(prompt).toMatch(/原样照抄|直接粘贴/);
    expect(prompt).toMatch(/稳定判为\s*`partial`/);
    expect(prompt).toMatch(/用自己的话/);

    // Required JSON schema fields & verdict enum
    for (const field of [
      '"feedback"',
      '"copyDetected"',
      '"pointJudgments"',
      '"objectId"',
      '"verdict"',
      '"evidence"',
      '"gap"',
      '"extractedIfThen"',
      '"hit"',
      '"partial"',
      '"missed"',
    ]) {
      expect(prompt, `companion-grade schema ${field}`).toContain(field);
    }
    expect(prompt).toContain('"title"');
    expect(prompt).toContain('"body"');
    expect(prompt).toMatch(/0–100\s*信心值/);
    expect(prompt).toContain('FSRS');
  });

  it('enforces grounded [B#]/[N#] citations, zero fabrication, and gentle return to mainline in companion-interjection', () => {
    const prompt = loadPromptTemplate(appRoot, 'companion-interjection');

    expect(prompt.startsWith('# Companion interjection v1')).toBe(true);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toContain('[B1]..[Bn]');
    expect(prompt).toContain('[N1]..[Nn]');
    expect(prompt).toContain('[B#]');
    expect(prompt).toMatch(/严禁编造/);
    expect(prompt).toContain('跳转卡');
    expect(prompt).toMatch(/1\s*句轻巧.*拉回.*主线/);
    expect(prompt).toContain('qa_language');
    expect(prompt).toMatch(/0–100\s*信心值/);
    expect(prompt).toContain('FSRS');
  });

  it('enforces compact milestone JSON schema, <= 450 Chinese char budget, and anti-fabrication in companion-milestone', () => {
    const prompt = loadPromptTemplate(appRoot, 'companion-milestone');

    expect(prompt.startsWith('# Companion milestone v1')).toBe(true);
    expect(prompt).toMatch(/tool_call\s*=\s*0/);
    expect(prompt).toMatch(/严格合法的\s*JSON/);
    expect(prompt).toContain('milestone_digests_json');
    expect(prompt).toMatch(/<=\s*450\s*汉字/);
    expect(prompt).toMatch(/严禁编造/);

    for (const field of [
      '"chapterSummary"',
      '"readerGoals"',
      '"masteredTakeaways"',
      '"openConfusions"',
      '"ifThenTriggers"',
    ]) {
      expect(prompt, `companion-milestone schema ${field}`).toContain(field);
    }
  });

  it('builds all 4 companion prompts and parses structured grade and milestone JSON outputs', () => {
    const coach = buildCompanionCoachPrompt(appRoot, {
      trackMode: 'read_guided',
      intensity: 'standard',
      cursorPhase: 'beat_predict',
    });
    expect(coach).toContain('# Companion coach v1');
    expect(coach).toContain('INPUT JSON');
    expect(coach).toContain('"cursorPhase":"beat_predict"');

    const grade = buildCompanionGradePrompt(appRoot, {
      qaLanguage: 'zh',
      canonicalTerms: ['旁路缓存'],
      answerText: '如果先删缓存再更新库，高并发会把旧值写回去。',
    });
    expect(grade).toContain('# Companion grade v1');
    expect(grade).toContain('旁路缓存');

    const interjection = buildCompanionInterjectionPrompt(appRoot, {
      qaLanguage: 'zh',
      activeMainlineSummary: '旁路缓存为何会出现旧值回写？',
    });
    expect(interjection).toContain('# Companion interjection v1');
    expect(interjection).toContain('旁路缓存为何会出现旧值回写？');

    const milestone = buildCompanionMilestonePrompt(appRoot, {
      qaLanguage: 'zh',
      chapterTitle: '第 2 章 缓存一致性',
    });
    expect(milestone).toContain('# Companion milestone v1');
    expect(milestone).toContain('第 2 章 缓存一致性');

    const parsedGrade = parseCompanionGradeOutput(
      JSON.stringify({
        feedback: '抓住了并发回写顺序，但还差延迟双删的失效边界。',
        copyDetected: false,
        pointJudgments: [
          {
            objectId: 'obj-1',
            verdict: 'partial',
            evidence: '指出了先删缓存后写库的脏写顺序。',
            gap: '未说明读请求回填旧值的并发窗口边界。',
            evidenceAnchors: [{ physicalPage: 12, quote: 'Cache-aside race.' }],
          },
        ],
        extractedIfThen: {
          title: '高并发缓存排查',
          body: '如果线上遇到缓存短暂脏读，我就先核查写库与删缓存的先后时序。',
        },
      }),
    );
    expect(parsedGrade.ok).toBe(true);
    if (parsedGrade.ok) {
      expect(parsedGrade.value.copyDetected).toBe(false);
      expect(parsedGrade.value.pointJudgments[0]?.verdict).toBe('partial');
      expect(parsedGrade.value.extractedIfThen?.title).toBe('高并发缓存排查');
    }

    expect(
      validateCompanionGradeOutput({
        feedback: 'ok',
        copyDetected: false,
        pointJudgments: [
          {
            objectId: 'obj-1',
            verdict: 'invalid',
            evidence: '',
            gap: '',
            evidenceAnchors: [],
          },
        ],
        extractedIfThen: null,
      }).ok,
    ).toBe(false);

    const parsedMilestone = parseCompanionMilestoneOutput(
      JSON.stringify({
        chapterSummary: '本章拆解了缓存与数据库一致性的读写交错根因与取舍。',
        readerGoals: ['排查线上商品详情页偶尔读到旧库存'],
        masteredTakeaways: ['先删后写在高并发下会被旧读回填'],
        openConfusions: ['订阅 binlog 异步删缓存时的延迟上限'],
        ifThenTriggers: ['如果设计热点更新接口，我就先画并发读写交错时序。'],
      }),
    );
    expect(parsedMilestone.ok).toBe(true);
    if (parsedMilestone.ok) {
      expect(parsedMilestone.value.readerGoals).toHaveLength(1);
      expect(parsedMilestone.value.ifThenTriggers).toHaveLength(1);
    }

    expect(
      validateCompanionMilestoneOutput({
        chapterSummary: '',
        readerGoals: [],
        masteredTakeaways: [],
        openConfusions: [],
        ifThenTriggers: [],
      }).ok,
    ).toBe(false);
  });
});
