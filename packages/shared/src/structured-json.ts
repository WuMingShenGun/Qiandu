type ExtractionSource = 'raw' | 'verdict-fence' | 'fence' | 'balanced';

type StructuredJsonExtraction =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly extractedFrom: ExtractionSource;
    }
  | { readonly ok: false; readonly error: string };

function removeTrailingCommas(text: string): string {
  let result = '';
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' && !escaped) quoted = !quoted;
    if (!quoted && char === ',') {
      let next = index + 1;
      while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] === '}' || text[next] === ']') {
        escaped = false;
        continue;
      }
    }
    result += char;
    escaped = quoted && char === '\\' ? !escaped : false;
  }
  return result;
}

function* balancedCandidates(text: string): Generator<string> {
  let start = -1;
  let depth = 0;
  let quote = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (start < 0 && char !== '{' && char !== '[') continue;
    if (char === '"' && !escaped) quote = !quote;
    if (!quote && (char === '{' || char === '[')) {
      if (start < 0) start = index;
      depth++;
    }
    if (!quote && (char === '}' || char === ']')) {
      if (start < 0) continue;
      depth--;
      if (depth === 0) {
        yield text.slice(start, index + 1);
        start = -1;
      }
    }
    escaped = quote && char === '\\' ? !escaped : false;
  }
}

/**
 * Sentinel info-string of the trailing structured block that grading prompts
 * emit after their reader-facing Markdown.
 */
export const VERDICT_FENCE_OPEN = '```qiandu-verdict';

/**
 * Reader-facing status shown while the structured verdict JSON is being
 * validated and scheduled. Never includes any raw JSON fragment.
 */
export const VERDICT_FINALIZING_STATUS = '正在整理逐点判定与复习排期…';

/** Status while a failed structured output is corrected in a controlled retry. */
export const VERDICT_RETRY_STATUS = '正在重新核对逐点判定与复习排期…';

interface LeadingThoughtStrip {
  readonly body: string;
  readonly pending: boolean;
}

function stripLeadingThought(
  text: string,
  final: boolean,
): LeadingThoughtStrip {
  const closingTags = ['</think>', '</thinking>'] as const;
  const openingTags = ['<think>', '<thinking>'] as const;
  let index = 0;
  for (;;) {
    let next = index;
    while (next < text.length && /\s/.test(text[next]!)) next++;
    if (next >= text.length) {
      return final ? { body: '', pending: false } : { body: '', pending: true };
    }
    const rest = text.slice(next);
    const lowerRest = rest.toLowerCase();
    const openingIndex = openingTags.findIndex((tag) =>
      lowerRest.startsWith(tag),
    );
    if (openingIndex !== -1) {
      const open = openingTags[openingIndex]!;
      const close = closingTags[openingIndex]!;
      const closeAt = lowerRest.indexOf(close, open.length);
      if (closeAt === -1) return { body: '', pending: true };
      index = next + closeAt + close.length;
      continue;
    }
    const looksLikePartialOpen =
      rest.startsWith('<') &&
      openingTags.some((tag) => tag.startsWith(lowerRest));
    if (looksLikePartialOpen && !final) return { body: '', pending: true };
    return { body: rest, pending: false };
  }
}

interface FeedbackSplit {
  readonly feedback: string;
  readonly finalizing: boolean;
}

const VERDICT_FENCE_TAG = /^[ \t]*(?:qiandu-verdict|json)\b/i;
const PARTIAL_VERDICT_FENCE =
  /`{1,3}[ \t]*(?:q(?:i(?:a(?:n(?:d(?:u(?:-?(?:v(?:e(?:r(?:d(?:i(?:c(?:t)?)?)?)?)?)?)?)?)?)?)?)?)?|j(?:s(?:o(?:n)?)?)?)?$/i;

/** Offset of a verdict fence opener inside one line, or -1. */
function verdictFenceStart(line: string): number {
  for (
    let index = line.indexOf('```');
    index !== -1;
    index = line.indexOf('```', index + 1)
  )
    if (VERDICT_FENCE_TAG.test(line.slice(index + 3))) return index;
  return -1;
}

function safeFeedback(text: string, final: boolean): FeedbackSplit {
  const body = stripLeadingThought(text, final).body;
  if (body.length === 0) return { feedback: '', finalizing: false };
  if (body.startsWith('{') || body.startsWith('['))
    return { feedback: '', finalizing: true };
  let feedbackEnd = body.length;
  let finalizing = false;
  let lineStart = 0;
  while (lineStart <= body.length) {
    const newline = body.indexOf('\n', lineStart);
    const complete = newline !== -1;
    const lineEnd = complete ? newline : body.length;
    const line = body.slice(lineStart, lineEnd);
    const trimmed = line.trim();
    const fence = verdictFenceStart(line);
    if (fence !== -1) {
      finalizing = true;
      feedbackEnd = lineStart + fence;
      break;
    }
    // A later line that opens a JSON object is trailing bare JSON, never prose.
    if (trimmed.startsWith('{')) {
      feedbackEnd = lineStart;
      if (/^\{\s*"/.test(trimmed)) finalizing = true;
      break;
    }
    // An untagged fence is a verdict fence only when its body opens JSON.
    if (complete && trimmed === '```') {
      const rest = body.slice(newline + 1);
      const first = rest.search(/\S/);
      if (first === -1) {
        if (!final) {
          feedbackEnd = lineStart;
          break;
        }
      } else if (rest[first] === '{' || rest[first] === '[') {
        finalizing = true;
        feedbackEnd = lineStart;
        break;
      }
    }
    if (!complete) {
      // Indentation at the start of a line is held until its first character
      // shows whether the line opens a JSON object.
      if (!final && trimmed.length === 0) {
        feedbackEnd = lineStart;
        break;
      }
      // Hold back a line that could still grow into a fence opener. Once the
      // stream ends only a real three-backtick opener stays withheld, so an
      // ordinary line ending in inline code is never lost.
      const partial = PARTIAL_VERDICT_FENCE.exec(line);
      if (
        partial &&
        (!final || (trimmed !== '```' && partial[0].startsWith('```')))
      )
        feedbackEnd = lineStart + partial.index;
      break;
    }
    lineStart = newline + 1;
  }
  return { feedback: body.slice(0, feedbackEnd), finalizing };
}

interface VerdictStreamResult {
  readonly text: string;
  readonly finalizing: boolean;
  readonly enteredFinalizing: boolean;
}

interface VerdictStreamFilter {
  push(chunk: string): VerdictStreamResult;
  flush(): VerdictStreamResult;
  readonly finalizing: boolean;
}

/**
 * Stream-safe projection of structured grader output. Emits only the
 * reader-facing Markdown lead-in (stripping leading think blocks) and
 * withholds every partial or complete verdict fence, ```json block, and
 * pure-JSON response so raw structured data never reaches the client.
 */
export function createVerdictStreamFilter(): VerdictStreamFilter {
  let accumulated = '';
  let emitted = '';
  let finalizing = false;
  const apply = (final: boolean): VerdictStreamResult => {
    const next = safeFeedback(accumulated, final);
    let text = '';
    if (next.feedback.startsWith(emitted)) {
      text = next.feedback.slice(emitted.length);
      emitted = next.feedback;
    }
    const enteredFinalizing = !finalizing && next.finalizing;
    if (next.finalizing) finalizing = true;
    return { text, finalizing, enteredFinalizing };
  };
  return {
    push(chunk: string) {
      accumulated += chunk;
      return apply(false);
    },
    flush() {
      return apply(true);
    },
    get finalizing() {
      return finalizing;
    },
  };
}

interface VerdictFence {
  readonly open: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

function verdictFence(text: string): VerdictFence | null {
  let lineStart = 0;
  let opened: VerdictFence | null = null;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd).trim();
    if (opened) {
      if (line === '```') return { ...opened, bodyEnd: lineStart };
    } else if (line === VERDICT_FENCE_OPEN)
      opened = {
        open: lineStart,
        bodyStart: newline === -1 ? text.length : newline + 1,
        bodyEnd: text.length,
      };
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return opened;
}

/**
 * Splits streamed or complete model text into the reader-facing Markdown that
 * precedes the verdict fence and the structured block inside it. Text is
 * treated as a stream prefix: a trailing partial fence marker is withheld from
 * `feedback`, and an unterminated fence keeps everything after it in
 * `verdictText` so no raw JSON reaches the reader.
 */
export function splitLeadingFeedbackAndVerdict(text: string): {
  readonly feedback: string;
  readonly verdictText: string;
} {
  const body = stripLeadingThought(text, true).body;
  const fence = verdictFence(body);
  if (fence)
    return {
      feedback: body.slice(0, fence.open).trim(),
      verdictText: body.slice(fence.bodyStart, fence.bodyEnd).trim(),
    };
  const lineStart = body.lastIndexOf('\n') + 1;
  const marker = body.slice(lineStart).trimStart();
  const pending =
    marker.length > 0 &&
    marker.length < VERDICT_FENCE_OPEN.length &&
    VERDICT_FENCE_OPEN.startsWith(marker);
  const end = pending ? body.length - marker.length : body.length;
  return { feedback: body.slice(0, end).trim(), verdictText: '' };
}

function* candidates(text: string) {
  const answer = stripLeadingThought(text, true).body;
  const fence = verdictFence(answer);
  if (fence)
    yield {
      text: answer.slice(fence.bodyStart, fence.bodyEnd),
      source: 'verdict-fence',
    } as const;
  yield { text: answer, source: 'raw' } as const;
  for (const match of answer.matchAll(
    /```(?:json|qiandu-verdict)?\s*([\s\S]*?)```/gi,
  )) {
    yield { text: match[1]!, source: 'fence' } as const;
  }
  for (const part of balancedCandidates(answer)) {
    yield { text: part, source: 'balanced' } as const;
  }
}

export function extractJsonFromModelText(
  rawText: string,
): StructuredJsonExtraction {
  for (const candidate of candidates(rawText.trim())) {
    try {
      return {
        ok: true,
        value: JSON.parse(removeTrailingCommas(candidate.text)),
        extractedFrom: candidate.source,
      };
    } catch {
      continue;
    }
  }
  return { ok: false, error: 'Model output did not contain valid JSON.' };
}

export interface StructuredValidationError {
  readonly path: string;
  readonly message: string;
}
type StructuredValidationResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly extractedFrom: ExtractionSource;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly validationErrors: readonly StructuredValidationError[];
    };

export function parseStructuredModelOutput<T>(
  rawText: string,
  validate: (value: unknown) =>
    | { readonly ok: true; readonly value: T }
    | {
        readonly ok: false;
        readonly errors: readonly StructuredValidationError[];
      },
): StructuredValidationResult<T> {
  const extracted = extractJsonFromModelText(rawText);
  if (!extracted.ok)
    return {
      ok: false,
      error: extracted.error,
      validationErrors: [{ path: '$', message: extracted.error }],
    };
  const checked = validate(extracted.value);
  return checked.ok
    ? { ok: true, value: checked.value, extractedFrom: extracted.extractedFrom }
    : {
        ok: false,
        error: 'Structured model output failed validation.',
        validationErrors: checked.errors,
      };
}
