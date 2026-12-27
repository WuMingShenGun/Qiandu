export const MAX_CANONICAL_TERMS = 40;
export const MAX_CANONICAL_TERM_LENGTH = 24;

interface CanonicalTermsInput {
  readonly answerPoints?: readonly string[];
  readonly objectStatements: readonly string[];
  readonly clusterClaims?: readonly string[];
}

const MIN_CANONICAL_TERM_LENGTH = 2;

const QUOTED_PATTERNS = [
  /「([^「」]+)」/g,
  /『([^『』]+)』/g,
  /“([^“”]+)”/g,
  /"([^"]+)"/g,
  /《([^《》]+)》/g,
] as const;

const PAREN_PATTERNS = [/（([^（）]+)）/g, /\(([^()]+)\)/g] as const;

const LATIN_TERM_PATTERN =
  /[A-Za-z][A-Za-z0-9_./+-]*\([A-Za-z0-9_,+\-*/\s]{1,12}\)|[A-Za-z][A-Za-z0-9_./+-]*[A-Za-z0-9]|[A-Za-z]{2,}/g;

const PHRASE_SPLIT_PATTERN = /[、，。；：！？,.;:!?\n\r|]+/u;

const STOPWORD_PHRASES = new Set([
  '因此',
  '所以',
  '因为',
  '由于',
  '但是',
  '然而',
  '不过',
  '而且',
  '并且',
  '同时',
  '此外',
  '另外',
  '换句话说',
  '也就是说',
  '换言之',
  '简单来说',
  '严格来说',
  '总体来说',
  '综上所述',
  '总之',
  '综上',
  '例如',
  '比如',
  '譬如',
  '首先',
  '其次',
  '最后',
  '然后',
  '接着',
  '于是',
  '从而',
  '进而',
  '否则',
  '如果',
  '那么',
  '虽然',
  '尽管',
  '不仅',
  '以及',
  '等等',
  '之类',
  '一方面',
  '另一方面',
  '事实上',
  '实际上',
  '显然',
  '通常',
  '一般',
  '往往',
  '可能',
  '应该',
  '必须',
  '需要',
  '可以',
  '进行',
  '通过',
  '对于',
  '关于',
  '根据',
  '按照',
  '其中',
  '包括',
  '所谓',
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'are',
  'was',
  'were',
  'been',
  'being',
  'have',
  'has',
  'had',
  'not',
  'but',
  'also',
  'then',
  'than',
  'such',
  'into',
  'onto',
  'about',
  'when',
  'where',
  'while',
  'which',
  'therefore',
  'however',
  'thus',
  'hence',
  'for example',
  'in other words',
  'that is',
]);

const LEADING_CONNECTOR_PATTERN =
  /^(?:因此|所以|换句话说|也就是说|换言之|例如|比如|譬如|总之|综上|综上所述|然而|但是|不过|此外|另外|同时|从而|进而|那么|而且|并且|以及|首先|其次|最后|然后|接着|于是)[，、,\s]*/u;

const OUTER_PUNCT_LEADING = /^[\s。，、；：！？,.;:!?"'—–\-·…~]+/u;
const OUTER_PUNCT_TRAILING = /[\s。，、；：！？,.;:!?"'—–\-·…~]+$/u;
const PURE_NUMERIC_PATTERN = /^[\d\s.,+\-*/%():：、]+$/u;

const PAIRED_WRAPPERS: readonly (readonly [string, string])[] = [
  ['(', ')'],
  ['（', '）'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
  ['【', '】'],
  ['[', ']'],
];

function trimOuterPunctuation(raw: string): string {
  let value = raw.replace(/\s+/g, ' ').trim();
  let previous = '';
  while (value !== previous) {
    previous = value;
    value = value
      .replace(OUTER_PUNCT_LEADING, '')
      .replace(OUTER_PUNCT_TRAILING, '')
      .trim();
    for (const [open, close] of PAIRED_WRAPPERS) {
      if (value.startsWith(open) && value.endsWith(close)) {
        const inner = value.slice(open.length, -close.length);
        // Only strip when the outer open/close pair wraps the entire term.
        if (inner.indexOf(open) <= inner.indexOf(close)) {
          value = inner.trim();
          continue;
        }
      }
      if (value.startsWith(open) && !value.includes(close)) {
        value = value.slice(open.length).trim();
      }
      if (value.endsWith(close) && !value.includes(open)) {
        value = value.slice(0, -close.length).trim();
      }
    }
  }
  return value;
}

function normalizeCandidate(raw: string): string | null {
  let term = trimOuterPunctuation(raw);
  let previous = '';
  while (term !== previous) {
    previous = term;
    term = term.replace(LEADING_CONNECTOR_PATTERN, '');
    term = trimOuterPunctuation(term);
  }
  if (!term) return null;
  if (PURE_NUMERIC_PATTERN.test(term)) return null;
  if (!/[\p{L}\p{N}]/u.test(term)) return null;
  const lower = term.toLowerCase();
  if (STOPWORD_PHRASES.has(term) || STOPWORD_PHRASES.has(lower)) return null;
  const length = Array.from(term).length;
  if (length < MIN_CANONICAL_TERM_LENGTH || length > MAX_CANONICAL_TERM_LENGTH)
    return null;
  return term;
}

function extractCandidatesFromText(text: string): string[] {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return candidates;

  for (const pattern of QUOTED_PATTERNS) {
    for (const match of trimmed.matchAll(pattern)) {
      if (match[1]) candidates.push(match[1]);
    }
  }

  for (const pattern of PAREN_PATTERNS) {
    for (const match of trimmed.matchAll(pattern)) {
      if (match[1]) candidates.push(match[1]);
    }
  }

  for (const match of trimmed.matchAll(LATIN_TERM_PATTERN)) {
    if (match[0]) candidates.push(match[0]);
  }

  const wholeCleaned = trimOuterPunctuation(trimmed);
  if (
    wholeCleaned &&
    Array.from(wholeCleaned).length <= MAX_CANONICAL_TERM_LENGTH
  ) {
    candidates.push(wholeCleaned);
  }

  for (const part of trimmed.split(PHRASE_SPLIT_PATTERN)) {
    if (part) candidates.push(part);
  }

  return candidates;
}

export function extractCanonicalTerms(input: CanonicalTermsInput): string[] {
  const groups = [
    input.answerPoints ?? [],
    input.objectStatements,
    input.clusterClaims ?? [],
  ];
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const group of groups) {
    for (const entry of group) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      for (const candidate of extractCandidatesFromText(entry)) {
        const normalized = normalizeCandidate(candidate);
        if (!normalized) continue;
        const key = normalized.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        terms.push(normalized);
        if (terms.length >= MAX_CANONICAL_TERMS) return terms;
      }
    }
  }

  return terms;
}
