import type { ReflectiveOpeningTrace } from './reflective-contracts.ts';
import type { ReflectiveSubGenre } from './library-contracts.ts';

export const REFLECTIVE_SUB_GENRE_GUARDRAILS = {
  biography: {
    entryCard: {
      allowed: ['时代背景', '人物时间线坐标'],
      forbidden: ['价值升华', '人生定论'],
    },
    draftCard: {
      allowed: ['人物身份', '时间线', '事件背景', '当时的处境'],
      forbidden: ['提炼人生教训', '成功学式结论'],
    },
    postReadingPrompt: {
      allowed: ['围绕读者自己的痕迹提问'],
      forbidden: ['替读者下结论', '评价读者'],
    },
  },
  memoir: {
    entryCard: {
      allowed: ['时代背景', '人物时间线坐标'],
      forbidden: ['价值升华', '人生定论'],
    },
    draftCard: {
      allowed: ['人物身份', '时间线', '事件背景', '当时的处境'],
      forbidden: ['提炼人生教训', '成功学式结论'],
    },
    postReadingPrompt: {
      allowed: ['围绕读者自己的痕迹提问'],
      forbidden: ['替读者下结论', '评价读者'],
    },
  },
  philosophy: {
    entryCard: {
      allowed: ['时代背景', '概念背景'],
      forbidden: ['把有争议的解释说成定论'],
    },
    draftCard: {
      allowed: ['概念的出处', '同一词在全书其他处的用法', '主要歧义分支'],
      forbidden: ['用白话给出唯一正确解释', '替读者完成理解'],
    },
    postReadingPrompt: {
      allowed: ['围绕读者自己的理解与触动提问'],
      forbidden: ['教学式讲解', '替读者完成理解'],
    },
  },
  literature: {
    entryCard: {
      allowed: ['时代与文体背景'],
      forbidden: ['剧透结局与核心情节', '总结主题'],
    },
    draftCard: {
      allowed: ['原文内能支撑这一处的其他段落（前后呼应、意象复现）'],
      forbidden: [
        '解释人物情感',
        '给象征下定义',
        '替读者说出「这段其实是在讲……」',
      ],
    },
    postReadingPrompt: {
      allowed: ['围绕读者自己的阅读体验提问'],
      forbidden: ['剧情解释', '评价读者'],
    },
  },
  undecided: {
    entryCard: {
      allowed: ['通用客观背景', '文本对照'],
      forbidden: ['替读者下结论'],
    },
    draftCard: {
      allowed: ['通用客观背景', '文本对照'],
      forbidden: ['替读者下结论'],
    },
    postReadingPrompt: {
      allowed: ['通用客观背景', '文本对照'],
      forbidden: ['替读者下结论'],
    },
  },
} as const;

export function inferReflectiveSubGenreFromText(input: {
  readonly title: string;
  readonly chapterTitles: readonly string[];
  readonly openingPagesText: string;
}): ReflectiveSubGenre {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
  const sources = [
    { text: normalize(input.title), weight: 3 },
    { text: normalize(input.chapterTitles.join(' ')), weight: 2 },
    { text: normalize(input.openingPagesText), weight: 1 },
  ];
  const score = (patterns: readonly RegExp[]) =>
    patterns.reduce(
      (sum, pattern) =>
        sum +
        sources.reduce(
          (sourceSum, source) =>
            sourceSum + (pattern.test(source.text) ? source.weight : 0),
          0,
        ),
      0,
    );
  const scores: Record<Exclude<ReflectiveSubGenre, 'undecided'>, number> = {
    biography: score([
      /传记/,
      /小传/,
      /传(?:\s|$|[（(：:])/,
      /生平/,
      /年谱/,
      /biography/,
      /life of/,
    ]),
    memoir: score([
      /回忆录/,
      /自传/,
      /我的人生/,
      /往事/,
      /memoir/,
      /autobiography/,
    ]),
    philosophy: score([
      /哲学/,
      /伦理/,
      /形而上/,
      /存在主义/,
      /存在/,
      /沉思/,
      /思想录/,
      /philosophy/,
      /metaphysics/,
      /ethics/,
      /meditations/,
      /ontology/,
      /epistemology/,
    ]),
    literature: score([
      /小说/,
      /诗集/,
      /散文/,
      /文学/,
      /剧作/,
      /novel/,
      /poems?/,
      /poetry/,
      /literature/,
      /fiction/,
      /essays?/,
      /stories/,
      /short stor/,
    ]),
  };
  const ranked = Object.entries(scores).sort(
    (left, right) => right[1] - left[1],
  );
  return ranked[0]![1] === 0 || ranked[0]![1] === ranked[1]![1]
    ? 'undecided'
    : (ranked[0]![0] as ReflectiveSubGenre);
}

export function truncatePauseFirstSentence(
  paragraphText: string,
  maxChars = 40,
): string {
  const limit = Math.min(Math.max(0, Math.floor(maxChars)), 40);
  const text = paragraphText.trim();
  const sentenceEndAll = text.search(/[。！？!?；;.]/);
  if (sentenceEndAll >= 0 && sentenceEndAll < limit)
    return text.slice(0, sentenceEndAll + 1).trim();
  if (text.length <= limit) return text;
  return text.slice(0, limit).trim();
}

export function buildDeterministicReflectiveOpening(input: {
  readonly subGenre: ReflectiveSubGenre;
  readonly trace: ReflectiveOpeningTrace;
}): {
  readonly isEmptyState: boolean;
  readonly openingText: string;
  readonly quotedText: string | null;
} {
  const { trace, subGenre } = input;
  if (trace.source === 'none')
    return {
      isEmptyState: true,
      openingText:
        '这里聊的是你自己的阅读感受。\n你还没开始读，先去读一会儿，随手划一条线，我们就有话题了。',
      quotedText: null,
    };
  const context = [
    trace.chapterTitle,
    trace.printedPage ? `第${trace.printedPage}页` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const quotedText =
    trace.source === 'pause_point'
      ? truncatePauseFirstSentence(trace.quote ?? '')
      : trace.source === 'annotation'
        ? (trace.noteBody ?? '')
        : (trace.quote ?? '');
  const promptBases = {
    annotation: '你当时在这里想说的是什么，以及它和',
    highlight: '这句最戳你的是什么，以及它和',
    pause_point: '停在这儿的时候你在想什么，以及它和',
  } as const;
  const genreSuffix: Record<ReflectiveSubGenre, string> = {
    biography: '人物的经历或处境有什么联系？',
    memoir: '你的感受或经历有什么联系？',
    philosophy: '你对其中概念或歧义的感受有什么联系？',
    literature: '你对这段文字的感受或联想有什么联系？',
    undecided: '你的阅读感受或联想有什么联系？',
  };
  const prompt = `${promptBases[trace.source]}${genreSuffix[subGenre]}`;
  const hasQuote = quotedText.length > 0;
  return {
    isEmptyState: false,
    openingText: `${context ? `${context}\n` : ''}${hasQuote ? `“${quotedText}”\n\n` : ''}${prompt}`,
    quotedText: hasQuote ? quotedText : null,
  };
}
