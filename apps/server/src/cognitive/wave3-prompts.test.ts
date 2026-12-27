import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REGION_VISUAL_QUESTION,
  QUIZ_LENSES,
  QUIZ_VERDICT_FENCE,
  SYNTHESIS_VERDICT_FENCE,
  buildBookSynthesisGradePrompt,
  buildBookSynthesisInitPrompt,
  buildLocalSearchQueryPrompt,
  buildQuizFollowupPrompt,
  buildQuizGeneratePrompt,
  buildQuizGradePrompt,
  buildRegionVisualQueryPrompt,
  parseBookSynthesisGradeOutput,
  parseBookSynthesisInitOutput,
  parseLocalSearchQueryOutput,
  parseQuizGenerateOutput,
  parseQuizGradeOutput,
  validateBookSynthesisGradeVerdict,
  validateBookSynthesisInitOutput,
  validateLocalSearchQueryOutput,
  validateQuizGenerateOutput,
  validateQuizGradeVerdict,
  type LocalSearchQueryPromptInput,
  type QuizLens,
  type RegionVisualQueryPromptInput,
} from './wave3-prompts.ts';

const appRoot = resolve(import.meta.dirname, '../..');

describe('Wave 3 prompt builders and output parsers', () => {
  it('builds all seven Wave 3 prompts with INPUT JSON and defaults blank visual question', () => {
    const lenses: readonly QuizLens[] = QUIZ_LENSES;
    expect(lenses).toHaveLength(6);

    const quizGen = buildQuizGeneratePrompt(appRoot, {
      bookTitle: 'System Design',
      qaLanguage: 'zh',
      cognitiveArchetype: 'system_tech',
      allowedChapters: ['ch-1', 'ch-2'],
      items: [{ itemIndex: 0, lens: 'fallacy_trap', targetObjectIds: ['o1'] }],
    });
    expect(quizGen).toContain('Task quiz-generate.v1');
    expect(quizGen).toContain('INPUT JSON');
    expect(quizGen).toContain('fallacy_trap');

    const quizGrade = buildQuizGradePrompt(appRoot, {
      qaLanguage: 'zh',
      allowedChapters: ['ch-1'],
      canonicalTerms: ['反向传播'],
      submission: { userStance: 'flawed', answerText: '推理偷换了前提。' },
    });
    expect(quizGrade).toContain('# Quiz grade v1');
    expect(quizGrade).toContain(`\`\`\`${QUIZ_VERDICT_FENCE}`);
    expect(quizGrade).toContain('反向传播');

    const quizFollowup = buildQuizFollowupPrompt(appRoot, {
      qaLanguage: 'zh',
      allowedChapters: ['ch-1'],
      userMessage: '为什么这里不能反向推导？',
    });
    expect(quizFollowup).toContain('# Quiz followup v1');
    expect(quizFollowup).toContain('为什么这里不能反向推导？');

    const synthInit = buildBookSynthesisInitPrompt(appRoot, {
      bookTitle: 'System Design',
      scopeKind: 'book',
      qaLanguage: 'zh',
      clusters: [],
      crossChapterEdges: [],
    });
    expect(synthInit).toContain('Task book-synthesis-init.v1');
    expect(synthInit).toContain('"scopeKind":"book"');

    const synthGrade = buildBookSynthesisGradePrompt(appRoot, {
      bookTitle: 'System Design',
      scopeKind: 'part',
      partTitle: 'Part I',
      qaLanguage: 'zh',
      canonicalTerms: ['一致性哈希'],
      submission: { bridgeAttemptText: '因为负载倾斜...', tensionAnswers: [] },
    });
    expect(synthGrade).toContain('# Book synthesis grade v1');
    expect(synthGrade).toContain(`\`\`\`${SYNTHESIS_VERDICT_FENCE}`);
    expect(synthGrade).toContain('一致性哈希');

    const visualInput: RegionVisualQueryPromptInput = {
      bookTitle: 'System Design',
      chapterTitle: 'Chapter 3',
      physicalPage: 42,
      pageContextText: '[Page 42]\nFigure 3.2 shows the write path.',
      qaLanguage: 'zh',
      question: '   ',
    };
    const visualDefault = buildRegionVisualQueryPrompt(appRoot, visualInput);
    expect(visualDefault).toContain('# Region visual query v1');
    expect(visualDefault).toContain(DEFAULT_REGION_VISUAL_QUESTION);

    const visualCustom = buildRegionVisualQueryPrompt(appRoot, {
      ...visualInput,
      question: '图中两条虚线箭头分别代表什么？',
    });
    expect(visualCustom).toContain('图中两条虚线箭头分别代表什么？');

    const searchInput: LocalSearchQueryPromptInput = {
      bookTitle: '深度学习',
      userQuery: '上面那个方向传播为什么会梯度消失？',
      recentTurns: [{ role: 'reader', content: '讲一下反向传播' }],
      chapterTitles: ['第 6 章 深度前馈网络与反向传播'],
      topicTerms: ['反向传播', '梯度消失'],
    };
    const localSearch = buildLocalSearchQueryPrompt(appRoot, searchInput);
    expect(localSearch).toContain('Task local-search-query.v1');
    expect(localSearch).toContain('方向传播');
    expect(localSearch).toContain('反向传播');
  });

  it('validates and parses quiz-generate output including fallacy_trap stance guard', () => {
    const raw = JSON.stringify({
      items: [
        {
          itemIndex: 0,
          lens: 'fallacy_trap',
          title: '隐藏前提检验',
          prompt: '判断以下推论是否成立并说明理由。',
          requiresStanceChoice: true,
          hiddenTruthStance: 'flawed',
          trapExplanation: '偷换了充分条件与必要条件。',
          referencePoints: ['区分充分与必要条件'],
          evidenceAnchors: [{ physicalPage: 12, quote: 'A is sufficient.' }],
        },
        {
          itemIndex: 1,
          lens: 'boundary_failure',
          title: '边界失效',
          prompt: '如果网络延迟无限大，结论如何变化？',
          requiresStanceChoice: false,
          hiddenTruthStance: null,
          trapExplanation: null,
          referencePoints: ['超时重试导致雪崩'],
          evidenceAnchors: [
            { physicalPage: 18, quote: 'Timeout triggers retry.' },
          ],
        },
      ],
    });

    const parsed = parseQuizGenerateOutput(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.items).toHaveLength(2);
      expect(parsed.value.items[0]?.hiddenTruthStance).toBe('flawed');
      expect(parsed.value.items[1]?.hiddenTruthStance).toBeNull();
    }

    const brokenTrap = validateQuizGenerateOutput({
      items: [
        {
          itemIndex: 0,
          lens: 'fallacy_trap',
          title: '缺少隐藏真值',
          prompt: '判断对错。',
          requiresStanceChoice: false,
          hiddenTruthStance: null,
          trapExplanation: null,
          referencePoints: ['要点'],
          evidenceAnchors: [{ physicalPage: 1, quote: 'quote' }],
        },
      ],
    });
    expect(brokenTrap.ok).toBe(false);
  });

  it('splits streaming Markdown and qiandu-quiz-verdict fence cleanly', () => {
    const raw = [
      '你准确指出了前提偷换的问题，并且结合 PDF 第 12 页 原文给出了反例。',
      '',
      '```qiandu-quiz-verdict',
      JSON.stringify({
        groundedVerdict: 'strong',
        reasoningVerdict: 'coherent',
        matchedObjectIds: ['obj-1'],
        weakObjectIds: [],
        evidenceAnchors: [{ physicalPage: 12, quote: 'A is sufficient.' }],
        followupPrompt: '如果把约束放宽到弱一致性，你的判断会变吗？',
      }),
      '```',
    ].join('\n');

    const parsed = parseQuizGradeOutput(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.feedbackMd).toContain('前提偷换');
      expect(parsed.feedbackMd).not.toContain('qiandu-quiz-verdict');
      expect(parsed.verdict.groundedVerdict).toBe('strong');
      expect(parsed.verdict.reasoningVerdict).toBe('coherent');
    }

    expect(
      validateQuizGradeVerdict({
        groundedVerdict: 'invalid',
        reasoningVerdict: 'coherent',
        matchedObjectIds: [],
        weakObjectIds: [],
        evidenceAnchors: [],
        followupPrompt: 'Next?',
      }).ok,
    ).toBe(false);
  });

  it('validates and parses book-synthesis-init and book-synthesis-grade outputs', () => {
    const initPayload = {
      overviewPremise: '全书围绕从单机可靠到分布式一致性的演化展开。',
      skeletonNodes: [
        {
          nodeKey: 'n1',
          chapterId: 'ch-1',
          clusterIds: ['cl-1'],
          visibleSummary: '单机存储依赖顺序写日志。',
          isBlindBox: false,
          hiddenBridgeAnswer: null,
          evidenceAnchors: [{ physicalPage: 10, quote: 'Append-only log.' }],
        },
        {
          nodeKey: 'n2',
          chapterId: 'ch-5',
          clusterIds: ['cl-5'],
          visibleSummary:
            '【逻辑断桥】从主从复制到多主冲突解决，关键代价是什么？',
          isBlindBox: true,
          hiddenBridgeAnswer: '引入并发写冲突，需要因果时钟或收敛策略。',
          evidenceAnchors: [{ physicalPage: 152, quote: 'Concurrent writes.' }],
        },
      ],
      tensionQuestions: [
        {
          questionKey: 'tq1',
          prompt: '对比第 5 章复制延迟与第 9 章线性一致性，二者张力何在？',
          involvedClusterIds: ['cl-5', 'cl-9'],
          referencePoints: ['延迟与一致性的权衡'],
          evidenceAnchors: [
            { physicalPage: 324, quote: 'Linearizability cost.' },
          ],
        },
      ],
    };

    const parsedInit = parseBookSynthesisInitOutput(
      `\`\`\`json\n${JSON.stringify(initPayload)}\n\`\`\``,
    );
    expect(parsedInit.ok).toBe(true);
    if (parsedInit.ok) {
      expect(parsedInit.value.skeletonNodes[1]?.isBlindBox).toBe(true);
      expect(parsedInit.value.tensionQuestions).toHaveLength(1);
    }

    const blindBoxWithoutAnswer = validateBookSynthesisInitOutput({
      ...initPayload,
      skeletonNodes: [
        {
          ...initPayload.skeletonNodes[1],
          hiddenBridgeAnswer: null,
        },
      ],
    });
    expect(blindBoxWithoutAnswer.ok).toBe(false);

    const gradeRaw = [
      '你的主线串讲把因果顺序与延迟代价连贯起来了。',
      '',
      '```qiandu-synthesis-verdict',
      JSON.stringify({
        bridgePass: true,
        tensionVerdicts: [{ questionKey: 'tq1', verdict: 'strong' }],
        distilledTakeawayTitle: '一致性与可用性的工程折中',
        distilledTakeawayBody:
          '复制解决容灾与读扩展，但跨节点状态同步必然引入延迟与冲突权衡。',
        evidenceAnchors: [
          { physicalPage: 324, quote: 'Linearizability cost.' },
        ],
      }),
      '```',
    ].join('\n');

    const parsedGrade = parseBookSynthesisGradeOutput(gradeRaw);
    expect(parsedGrade.ok).toBe(true);
    if (parsedGrade.ok) {
      expect(parsedGrade.feedbackMd).toContain('主线串讲');
      expect(parsedGrade.feedbackMd).not.toContain('qiandu-synthesis-verdict');
      expect(parsedGrade.verdict.bridgePass).toBe(true);
      expect(parsedGrade.verdict.tensionVerdicts[0]?.verdict).toBe('strong');
    }

    expect(
      validateBookSynthesisGradeVerdict({
        bridgePass: 'yes',
        tensionVerdicts: [],
        distilledTakeawayTitle: 't',
        distilledTakeawayBody: 'b',
        evidenceAnchors: [],
      }).ok,
    ).toBe(false);
  });

  it('validates and parses local-search-query homophone rewrite JSON', () => {
    const raw = JSON.stringify({
      rewrittenQuery: '反向传播中梯度消失的原因是什么',
      ftsTerms: ['反向传播', '梯度消失'],
      correctedHomophones: [{ from: '方向传播', to: '反向传播' }],
    });

    const parsed = parseLocalSearchQueryOutput(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.rewrittenQuery).toContain('反向传播');
      expect(parsed.value.ftsTerms).toEqual(['反向传播', '梯度消失']);
      expect(parsed.value.correctedHomophones).toEqual([
        { from: '方向传播', to: '反向传播' },
      ]);
    }

    expect(
      validateLocalSearchQueryOutput({
        rewrittenQuery: '',
        ftsTerms: [],
        correctedHomophones: [],
      }).ok,
    ).toBe(false);
  });
});
