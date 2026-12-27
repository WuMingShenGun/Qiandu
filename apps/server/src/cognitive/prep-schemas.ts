import type { StructuredValidationError } from '@qiandu/shared';

export class InvalidField extends Error {
  readonly path: string;
  constructor(path: string, expected: string) {
    super(`Expected ${expected}`);
    this.path = path;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class Field {
  readonly value: unknown;
  readonly path: string;
  constructor(value: unknown, path = '$') {
    this.value = value;
    this.path = path;
  }
  get(key: string) {
    if (!record(this.value)) throw new InvalidField(this.path, 'object');
    return new Field(this.value[key], `${this.path}.${key}`);
  }
  list<Result>(read: (entry: Field) => Result): Result[] {
    if (!Array.isArray(this.value)) throw new InvalidField(this.path, 'array');
    return this.value.map((value: unknown, index) =>
      read(new Field(value, `${this.path}[${index}]`)),
    );
  }
  text() {
    if (typeof this.value !== 'string')
      throw new InvalidField(this.path, 'string');
    return this.value.trim();
  }
  optionalText() {
    return this.value == null ? null : this.text();
  }
  flag() {
    if (typeof this.value !== 'boolean')
      throw new InvalidField(this.path, 'boolean');
    return this.value;
  }
  positive(max = Number.MAX_SAFE_INTEGER) {
    if (
      typeof this.value !== 'number' ||
      !Number.isInteger(this.value) ||
      this.value < 1 ||
      this.value > max
    )
      throw new InvalidField(this.path, `integer from 1 to ${max}`);
    return this.value;
  }
  nonNegative(max = Number.MAX_SAFE_INTEGER) {
    if (
      typeof this.value !== 'number' ||
      !Number.isInteger(this.value) ||
      this.value < 0 ||
      this.value > max
    )
      throw new InvalidField(this.path, `integer from 0 to ${max}`);
    return this.value;
  }
  unitInterval() {
    if (
      typeof this.value !== 'number' ||
      !Number.isFinite(this.value) ||
      this.value < 0 ||
      this.value > 1
    )
      throw new InvalidField(this.path, 'number from 0 to 1');
    return this.value;
  }
  optionalUnitInterval() {
    return this.value == null ? null : this.unitInterval();
  }
  choice<Value extends string>(...choices: Value[]): Value {
    for (const choice of choices) if (this.value === choice) return choice;
    throw new InvalidField(this.path, choices.join(' or '));
  }
  optional<Result>(read: (field: Field) => Result): Result | null {
    return this.value == null ? null : read(this);
  }
}

export type Validator<Result> = (
  value: unknown,
) =>
  | { ok: true; value: Result }
  | { ok: false; errors: StructuredValidationError[] };

export function schema<Result>(
  read: (root: Field) => Result,
): Validator<Result> {
  return (value) => {
    try {
      return { ok: true, value: read(new Field(value)) };
    } catch (error) {
      if (!(error instanceof InvalidField)) throw error;
      return {
        ok: false,
        errors: [{ path: error.path, message: error.message }],
      };
    }
  };
}

export function anchor(field: Field) {
  return {
    physicalPage: field.get('physicalPage').positive(),
    quote: field.get('quote').text(),
  };
}

function edge(field: Field) {
  return {
    source: field.get('source').text(),
    target: field.get('target').text(),
    evidenceAnchor: anchor(field.get('evidenceAnchor')),
  };
}

function extraction(root: Field) {
  return {
    readingUnits: root.get('readingUnits').list((unit) => ({
      title: unit.get('title').optionalText(),
      startAnchor: anchor(unit.get('startAnchor')),
      endAnchor: anchor(unit.get('endAnchor')),
    })),
    objects: root.get('objects').list((object) => ({
      objectKey: object.get('objectKey').text(),
      objectType: object
        .get('objectType')
        .choice('claim', 'concept', 'relation'),
      statement: object.get('statement').text(),
      importance: object.get('importance').positive(5),
      anchors: object.get('anchors').list(anchor),
    })),
    edges: root.get('edges').list((item) => ({
      ...edge(item),
      edgeType: item
        .get('edgeType')
        .choice(
          'support',
          'causal',
          'example',
          'contrast',
          'dependency',
          'parallel',
        ),
    })),
  };
}

function structure(root: Field) {
  return {
    clusters: root.get('clusters').list((cluster) => ({
      clusterKey: cluster.get('clusterKey').text(),
      claim: cluster.get('claim').text(),
      importance: cluster.get('importance').positive(5),
      childObjectIds: cluster.get('childObjectIds').list((id) => id.text()),
      unitIds: cluster.get('unitIds').list((id) => id.text()),
      anchors: cluster.get('anchors').list(anchor),
    })),
    edges: root.get('edges').list((item) => ({
      ...edge(item),
      edgeType: item
        .get('edgeType')
        .choice('problem_answer', 'premise_conclusion', 'parallel', 'rebuttal'),
    })),
  };
}

function stanceField(field: Field) {
  const questionKey = field.get('questionKey').text();
  if (!questionKey)
    throw new InvalidField(field.get('questionKey').path, 'non-empty string');
  const stem = field.get('stem').text();
  if (!stem) throw new InvalidField(field.get('stem').path, 'non-empty string');
  const options = field.get('options').list((option) => {
    const key = option.get('key').choice('A', 'B', 'C');
    const label = option.get('label').text();
    if (!label)
      throw new InvalidField(option.get('label').path, 'non-empty string');
    return { key, label };
  });
  if (
    options.length !== 3 ||
    options[0]!.key !== 'A' ||
    options[1]!.key !== 'B' ||
    options[2]!.key !== 'C'
  )
    throw new InvalidField(
      field.get('options').path,
      'three options with keys A, B, C in order',
    );
  return { questionKey, stem, options };
}

function questions(root: Field) {
  return {
    questions: root.get('questions').list((question) => ({
      questionKey: question.get('questionKey').text(),
      questionType: question
        .get('questionType')
        .choice(
          'pre_reading',
          'cluster_checkpoint',
          'single_checkpoint',
          'variant',
        ),
      clusterKey: question.get('clusterKey').optionalText(),
      stem: question.get('stem').text(),
      answerPoints: question.get('answerPoints').list((point) => ({
        objectId: point.get('objectId').text(),
        text: point.get('text').text(),
      })),
      coverageObjectIds: question
        .get('coverageObjectIds')
        .list((id) => id.text()),
      evidenceAnchors: question.get('evidenceAnchors').list(anchor),
    })),
    stance: root.get('stance').optional(stanceField),
  };
}

export type Extraction = ReturnType<typeof extraction>;
export type Generation = ReturnType<typeof structure> &
  ReturnType<typeof questions>;
export const validateExtraction = schema(extraction);
export const validateStructure = schema((root) => ({
  ...structure(root),
  questions: [],
  stance: null,
}));
export const validateQuestions = schema((root) => ({
  ...questions(root),
  clusters: [],
  edges: [],
}));
export const validateVerdicts = schema((root) =>
  root.get('verdicts').list((verdict) => ({
    questionKey: verdict.get('questionKey').text(),
    answerableFromBook: verdict.get('answerableFromBook').flag(),
    noAnswerLeakage: verdict.get('noAnswerLeakage').flag(),
    guessableBeforeReading: verdict.get('guessableBeforeReading').flag(),
    textAnswerable: verdict.get('textAnswerable').flag(),
    reason: verdict.get('reason').optionalText(),
  })),
);
export const validateSectionClassification = schema((root) => ({
  sections: root.get('sections').list((section) => ({
    chapterIndex: section.get('chapterIndex').nonNegative(),
    kind: section
      .get('kind')
      .choice('content', 'front_matter', 'back_matter', 'toc'),
    confidence: section.get('confidence').optionalUnitInterval(),
  })),
}));

export const validateChapterRecognition = schema((root) => ({
  chapters: root.get('chapters').list((chapter) => ({
    title: chapter.get('title').text(),
    startPhysicalPage: chapter.get('startPhysicalPage').positive(),
    level:
      chapter.get('level').value == null ? 1 : chapter.get('level').positive(2),
  })),
}));
