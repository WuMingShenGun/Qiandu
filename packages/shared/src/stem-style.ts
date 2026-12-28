const BUREAUCRATIC_STEM_PATTERN =
  /(?:请|试)从[^，。？！；,?!\n]{2,24}(?:维度|角度|方面|层面)|(?:请|试)?从[^，。？！；,?!\n]{2,24}(?:两个|三个|四个|多个|多|不同)(?:维度|角度|方面|层面)|从[^，。？！；,?!\n]{2,24}(?:维度|角度|方面|层面)(?:说明|解释|阐述|剖析|分析|论述|探讨)|试(?:论述|阐述|简述|剖析)|及其(?:深远影响|重要意义|内在逻辑|理论意义)|本章对(?:这种|这一)(?:常见认知|传统观点|传统想象)|作者在文中(?:深入)?(?:指出|提出|剖析|论证)|作者列举了哪几点/u;

export const MAX_CJK_STEM_CHARS = 90;
export const MAX_NON_CJK_STEM_WORDS = 60;

const MIN_CJK_HAN_RATIO = 0.25;

interface StemStyleCheckResult {
  readonly ok: boolean;
  readonly isCjkDominant: boolean;
  readonly nonWhitespaceLength: number;
  readonly wordCount: number;
  readonly bureaucraticMatch: string | null;
  readonly exceedsLengthCap: boolean;
}

export function checkBureaucraticStemStyle(stem: string): StemStyleCheckResult {
  const trimmed = stem.trim();
  const nonWhitespaceLength = trimmed.replace(/\s+/gu, '').length;
  const hanCount = (trimmed.match(/\p{Script=Han}/gu) ?? []).length;
  const isCjkDominant =
    nonWhitespaceLength > 0 &&
    hanCount / nonWhitespaceLength >= MIN_CJK_HAN_RATIO;
  const wordCount = trimmed ? trimmed.split(/\s+/u).filter(Boolean).length : 0;
  const match = BUREAUCRATIC_STEM_PATTERN.exec(trimmed);
  const bureaucraticMatch = match ? match[0] : null;
  const exceedsLengthCap = isCjkDominant
    ? nonWhitespaceLength > MAX_CJK_STEM_CHARS
    : wordCount > MAX_NON_CJK_STEM_WORDS;

  return {
    ok: bureaucraticMatch === null && !exceedsLengthCap,
    isCjkDominant,
    nonWhitespaceLength,
    wordCount,
    bureaucraticMatch,
    exceedsLengthCap,
  };
}
