import { extractCanonicalTerms } from './canonical-terms.ts';
import { anchor, InvalidField, schema } from './prep-schemas.ts';

const MIN_REVIEW_KEYWORDS = 1;
const MAX_REVIEW_KEYWORDS = 6;
const MIN_REVIEW_KEYWORD_LENGTH = 2;
const MAX_REVIEW_KEYWORD_LENGTH = 32;
const LEAK_COVERAGE_RATIO = 0.8;
const FALLBACK_REVIEW_KEYWORDS = 3;

function normalizeForLeakCheck(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isAnswerLeak(term: string, answers: readonly string[]): boolean {
  const normalizedTerm = normalizeForLeakCheck(term);
  if (!normalizedTerm) return true;
  for (const answer of answers) {
    const normalizedAnswer = normalizeForLeakCheck(answer);
    if (!normalizedAnswer) continue;
    if (normalizedTerm === normalizedAnswer) return true;
    const minLeakLength = Math.ceil(
      normalizedAnswer.length * LEAK_COVERAGE_RATIO,
    );
    if (
      normalizedTerm.length >= minLeakLength &&
      normalizedAnswer.includes(normalizedTerm)
    )
      return true;
    if (
      normalizedAnswer.length >= 2 &&
      normalizedTerm.includes(normalizedAnswer)
    )
      return true;
  }
  return false;
}

export function gradeSchema(ids: readonly string[], recall = false) {
  return schema((root) => {
    const points = root.get('pointJudgments').list((point) => ({
      objectId: point.get('objectId').text(),
      verdict: point.get('verdict').choice('hit', 'partial', 'missed'),
      feedback: point.get('feedback').text(),
      verbatimCopyDetected: point.get('verbatimCopyDetected').flag(),
      evidenceAnchors: point.get('evidenceAnchors').list(anchor),
    }));
    const byId = new Map(points.map((point) => [point.objectId, point]));
    if (ids.length !== points.length || ids.some((id) => !byId.has(id)))
      throw new InvalidField(
        '$.pointJudgments',
        `exactly one judgment per objectId: ${ids.join(', ')}`,
      );
    const overallFeedback = root.get('overallFeedback').text();
    if (!overallFeedback || points.some((point) => !point.feedback))
      throw new InvalidField('$', 'nonempty feedback');
    const misconceptionObjectIds =
      recall && root.get('misconceptionObjectIds').value != null
        ? root.get('misconceptionObjectIds').list((entry) => entry.text())
        : [];
    if (misconceptionObjectIds.some((id) => !byId.has(id)))
      throw new InvalidField('$.misconceptionObjectIds', 'covered objects');
    return {
      overallFeedback,
      points: ids.map((id) => byId.get(id)!),
      misconceptionObjectIds,
    };
  });
}

export const hintSchema = schema((root) => {
  const text = root.get('text').text();
  if (!text) throw new InvalidField('$.text', 'nonempty explanation');
  return { text, evidenceAnchors: root.get('evidenceAnchors').list(anchor) };
});

export function reviewKeywordSchema(answers: string[], context: string[]) {
  return schema((root) => {
    const suggested = root.get('keywords').list((entry) => entry.text());
    if (
      suggested.length < MIN_REVIEW_KEYWORDS ||
      suggested.length > MAX_REVIEW_KEYWORDS
    )
      throw new InvalidField('$.keywords', '1 to 6 keyword hints');
    const seen = new Set<string>();
    const hints: string[] = [];
    for (const raw of suggested) {
      const term = raw.trim();
      const length = Array.from(term).length;
      if (
        length < MIN_REVIEW_KEYWORD_LENGTH ||
        length > MAX_REVIEW_KEYWORD_LENGTH ||
        !/[\p{L}\p{N}]/u.test(term)
      )
        throw new InvalidField(
          '$.keywords',
          'each keyword must be 2 to 32 characters',
        );
      if (isAnswerLeak(term, answers)) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push(term);
    }
    if (hints.length > 0) return hints;
    const fallback = extractCanonicalTerms({
      answerPoints: answers,
      objectStatements: context,
    })
      .filter((term) => !isAnswerLeak(term, answers))
      .slice(0, FALLBACK_REVIEW_KEYWORDS);
    if (fallback.length === 0)
      throw new InvalidField(
        '$.keywords',
        'at least one non-leaking keyword hint',
      );
    return fallback;
  });
}
