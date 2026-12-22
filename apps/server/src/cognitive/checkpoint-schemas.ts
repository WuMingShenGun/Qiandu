import { anchor, InvalidField, schema } from './prep-schemas.ts';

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
    const hints = new Set<string>();
    const usable = (term: string) =>
      term.length >= 2 &&
      term.length <= 24 &&
      /[\p{L}\p{N}]/u.test(term) &&
      !answers.includes(term);
    // Prefer the answer itself. An atomic answer may need clues from its
    // supporting statement or verified quotation to avoid giving it away.
    for (const sources of [answers, context]) {
      for (const term of suggested) {
        if (usable(term) && sources.some((source) => source.includes(term)))
          hints.add(term);
      }
      if (hints.size >= 2) break;
      const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
      for (const source of sources) {
        for (const { segment, isWordLike } of segmenter.segment(source)) {
          if (isWordLike && usable(segment)) hints.add(segment);
        }
      }
      if (hints.size >= 2) break;
    }
    if (hints.size < 2)
      throw new InvalidField(
        '$.keywords',
        'two distinct grounded keyword hints',
      );
    return [...hints].slice(0, 4);
  });
}
