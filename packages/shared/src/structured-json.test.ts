import { it, expect } from 'vitest';
import {
  extractJsonFromModelText,
  parseStructuredModelOutput,
  splitLeadingFeedbackAndVerdict,
  VERDICT_FENCE_OPEN,
} from './structured-json.ts';

it('extracts raw, fenced and balanced JSON without editing strings', () => {
  expect(extractJsonFromModelText('null')).toEqual({
    ok: true,
    value: null,
    extractedFrom: 'raw',
  });
  expect(
    extractJsonFromModelText('before ```json\n{"text":",}",}\n``` after'),
  ).toEqual({ ok: true, value: { text: ',}' }, extractedFrom: 'fence' });
  expect(
    extractJsonFromModelText(
      String.raw`<think>{}</think> [note] output [{"value":"\"}]",},] end`,
    ),
  ).toEqual({ ok: true, value: [{ value: '"}]' }], extractedFrom: 'balanced' });
  for (const invalid of ['', '{', '[alert()]', '{invalid}', '[1,,]'])
    expect(extractJsonFromModelText(invalid).ok).toBe(false);
});

it('preserves validation paths for retry feedback', () => {
  const parse = (text: string) =>
    parseStructuredModelOutput<number>(text, (value) =>
      typeof value === 'number'
        ? { ok: true, value }
        : { ok: false, errors: [{ path: '$', message: 'expected number' }] },
    );
  expect(parse('1')).toEqual({ ok: true, value: 1, extractedFrom: 'raw' });
  expect(parse('[]')).toMatchObject({
    ok: false,
    validationErrors: [{ path: '$', message: 'expected number' }],
  });
  expect(parse('bad')).toMatchObject({
    ok: false,
    validationErrors: [{ path: '$' }],
  });
});

it('prefers a verdict fence after Markdown and unrelated code fences', () => {
  const text = [
    'You connected retrieval to durability.',
    '',
    '```js',
    'const example = true;',
    '```',
    '',
    VERDICT_FENCE_OPEN,
    '{"overallFeedback":"明白了","pointJudgments":[]}',
    '```',
  ].join('\n');
  expect(extractJsonFromModelText(text)).toEqual({
    ok: true,
    value: { overallFeedback: '明白了', pointJudgments: [] },
    extractedFrom: 'verdict-fence',
  });
  expect(splitLeadingFeedbackAndVerdict(text)).toEqual({
    feedback:
      'You connected retrieval to durability.\n\n```js\nconst example = true;\n```',
    verdictText: '{"overallFeedback":"明白了","pointJudgments":[]}',
  });
  expect(
    splitLeadingFeedbackAndVerdict(
      `Nice work.\n${VERDICT_FENCE_OPEN.slice(0, -1)}`,
    ),
  ).toEqual({ feedback: 'Nice work.', verdictText: '' });
  expect(
    splitLeadingFeedbackAndVerdict(
      `Nice work.\n${VERDICT_FENCE_OPEN}\n{"a":1}`,
    ),
  ).toEqual({
    feedback: 'Nice work.',
    verdictText: '{"a":1}',
  });
});

it('falls back when a verdict fence is malformed and keeps legacy formats', () => {
  const text = `${VERDICT_FENCE_OPEN}\n{invalid}\n\`\`\`\n\n{"value":2}`;
  expect(extractJsonFromModelText(text)).toEqual({
    ok: true,
    value: { value: 2 },
    extractedFrom: 'balanced',
  });
  expect(extractJsonFromModelText('```json\n{"value":3}\n```')).toMatchObject({
    extractedFrom: 'fence',
  });
  expect(extractJsonFromModelText('{"value":4}')).toMatchObject({
    extractedFrom: 'raw',
  });
});

it('streams every prefix without leaking the fence or raw JSON', () => {
  const text = `Good reasoning.\n\n${VERDICT_FENCE_OPEN}\n{"overallFeedback":"ok"}\n\`\`\``;
  const feedback = 'Good reasoning.';
  for (let end = 0; end <= text.length; end++) {
    const prefix = text.slice(0, end);
    const split = splitLeadingFeedbackAndVerdict(prefix);
    // Every prefix exposes the longest safe lead-in and nothing after it.
    expect(split.feedback, `prefix ${end}`).toBe(
      text.slice(0, Math.min(end, feedback.length)).trim(),
    );
    expect(split.feedback).not.toContain('```qiandu');
    expect(split.verdictText).not.toContain('```qiandu');
    expect(prefix).toContain(split.feedback);
    expect(
      prefix
        .slice(prefix.indexOf(split.feedback) + split.feedback.length)
        .trimStart()
        .startsWith('Good'),
    ).toBe(false);
  }
  // A bare closing fence before the verdict fence is ordinary Markdown.
  const ordinary = 'Look:\n```\nplain\n```\n';
  expect(splitLeadingFeedbackAndVerdict(ordinary)).toEqual({
    feedback: ordinary.trim(),
    verdictText: '',
  });
  expect(extractJsonFromModelText(text)).toMatchObject({
    extractedFrom: 'verdict-fence',
  });
});

import {
  createVerdictStreamFilter,
  VERDICT_FINALIZING_STATUS,
} from './structured-json.ts';

it('streams safe Markdown while withholding verdict fences and raw JSON', () => {
  const text = [
    'You connected retrieval to durability.',
    '',
    '```js',
    'const example = true;',
    '```',
    '',
    VERDICT_FENCE_OPEN,
    '{"overallFeedback":"明白了","pointJudgments":[]}',
    '```',
  ].join('\n');
  const filter = createVerdictStreamFilter();
  let streamed = '';
  let entered = 0;
  for (const char of text) {
    const result = filter.push(char);
    streamed += result.text;
    if (result.enteredFinalizing) entered++;
    expect(result.text).not.toContain('qiandu');
    expect(result.text).not.toContain('overallFeedback');
  }
  const flushed = filter.flush();
  streamed += flushed.text;
  expect(entered).toBe(1);
  expect(flushed.finalizing).toBe(true);
  expect(streamed.trim()).toBe(
    [
      'You connected retrieval to durability.',
      '',
      '```js',
      'const example = true;',
      '```',
    ].join('\n'),
  );
  expect(VERDICT_FINALIZING_STATUS).toBe('正在整理逐点判定与复习排期…');
});

it('withholds pure JSON and fenced JSON with no reader-facing text', () => {
  for (const text of [
    '{"overallFeedback":"ok","pointJudgments":[]}',
    '```json\n{"overallFeedback":"ok"}\n```',
  ]) {
    const filter = createVerdictStreamFilter();
    let streamed = '';
    let entered = 0;
    for (const char of text) {
      const result = filter.push(char);
      streamed += result.text;
      if (result.enteredFinalizing) entered++;
      expect(result.text).not.toContain('overallFeedback');
      expect(result.text).not.toContain('qiandu');
    }
    const flushed = filter.flush();
    streamed += flushed.text;
    expect(streamed).toBe('');
    expect(entered + (flushed.enteredFinalizing ? 1 : 0)).toBe(1);
    expect(flushed.finalizing).toBe(true);
  }
});

it('strips leading think blocks and never leaks partial tags while streaming', () => {
  for (const tag of ['think', 'thinking']) {
    const open = `<${tag}>`;
    const text = `${open}secret reasoning</${tag}>\n\nHello reader.`;
    const filter = createVerdictStreamFilter();
    let streamed = '';
    for (const char of text) {
      const result = filter.push(char);
      streamed += result.text;
      expect(streamed.toLowerCase()).not.toContain('secret');
      expect(streamed.toLowerCase()).not.toContain(`<${tag}`);
      expect(streamed.toLowerCase()).not.toContain('</');
    }
    const flushed = filter.flush();
    streamed += flushed.text;
    expect(streamed.trim()).toBe('Hello reader.');
    expect(streamed.toLowerCase()).not.toContain('secret');
  }
  const unclosed = createVerdictStreamFilter();
  expect(unclosed.push('<think>still thinking').text).toBe('');
  expect(unclosed.push(' more').text).toBe('');
  expect(unclosed.flush().text).toBe('');
  expect(
    splitLeadingFeedbackAndVerdict('<think>secret</think>\nHello'),
  ).toEqual({
    feedback: 'Hello',
    verdictText: '',
  });
});

it('handles standalone code fences at stream boundaries', () => {
  const text = 'Look:\n```\nplain\n```';
  const filter = createVerdictStreamFilter();
  let streamed = '';
  let finalizing = false;
  for (const char of text) {
    const result = filter.push(char);
    streamed += result.text;
    finalizing = result.finalizing;
  }
  expect(finalizing).toBe(false);
  const flushed = filter.flush();
  streamed += flushed.text;
  expect(flushed.finalizing).toBe(false);
  expect(streamed).toBe(text);

  const prefix = createVerdictStreamFilter();
  const held = prefix.push('Nice work.\n```qiandu-ver');
  expect(held.text).toBe('Nice work.\n');
  expect(held.finalizing).toBe(false);
  const done = prefix.push('dict\n{"overallFeedback":"ok"}');
  expect(done.text).toBe('');
  expect(done.enteredFinalizing).toBe(true);
});

it('emits ordinary text when an incomplete marker turns out not to be a fence', () => {
  const filter = createVerdictStreamFilter();
  let streamed = '';
  streamed += filter.push('Try:\n```qiandu-note\nbody').text;
  // A completed non-marker line with the verdict prefix is ordinary Markdown.
  expect(streamed).toContain('```qiandu-note');
  streamed += filter.flush().text;
  expect(streamed).toContain('```qiandu-note');
});

it('withholds untagged JSON fences while ordinary code blocks still stream', () => {
  const streamed = (text: string) => {
    const filter = createVerdictStreamFilter();
    let output = '';
    let entered = 0;
    for (const char of text) {
      const result = filter.push(char);
      output += result.text;
      if (result.enteredFinalizing) entered++;
      expect(output).not.toContain('overallFeedback');
      expect(output).not.toContain('pointJudgments');
    }
    const flushed = filter.flush();
    output += flushed.text;
    if (flushed.enteredFinalizing) entered++;
    return { output, entered, finalizing: flushed.finalizing };
  };
  const json = streamed(
    '回答准确。\n```\n{"overallFeedback":"ok","pointJudgments":[]}\n```',
  );
  expect(json.output).toBe('回答准确。\n');
  expect(json.entered).toBe(1);
  expect(json.finalizing).toBe(true);
  const ordinary = streamed('Look:\n```\nplain text\n```\nDone.');
  expect(ordinary.output).toBe('Look:\n```\nplain text\n```\nDone.');
  expect(ordinary.entered).toBe(0);
  expect(ordinary.finalizing).toBe(false);
});

it('withholds mixed-case, spaced and inline verdict fences', () => {
  for (const text of [
    'Nice.\n```QIANDU-VERDICT\n{"overallFeedback":"ok"}\n```',
    'Nice.\n```Qiandu-Verdict\n{"overallFeedback":"ok"}\n```',
    'Nice.\n``` qiandu-verdict\n{"overallFeedback":"ok"}\n```',
    '回答很好。```qiandu-verdict\n{"overallFeedback":"ok"}\n```',
    '回答很好。```JSON\n{"overallFeedback":"ok"}\n```',
  ]) {
    const filter = createVerdictStreamFilter();
    let output = '';
    let entered = 0;
    for (const char of text) {
      const result = filter.push(char);
      output += result.text;
      if (result.enteredFinalizing) entered++;
      expect(output.toLowerCase()).not.toContain('qiandu-verdict');
      expect(output).not.toContain('overallFeedback');
    }
    const flushed = filter.flush();
    output += flushed.text;
    if (flushed.enteredFinalizing) entered++;
    expect(output, text).toBe(text.slice(0, text.indexOf('```')));
    expect(entered, text).toBe(1);
    expect(flushed.finalizing, text).toBe(true);
  }
});

it('withholds trailing bare JSON after prose', () => {
  const text = '回答准确。\n{"overallFeedback":"ok","pointJudgments":[]}';
  const filter = createVerdictStreamFilter();
  let output = '';
  let entered = 0;
  for (const char of text) {
    const result = filter.push(char);
    output += result.text;
    if (result.enteredFinalizing) entered++;
    expect(output).not.toContain('overallFeedback');
  }
  const flushed = filter.flush();
  output += flushed.text;
  expect(output).toBe('回答准确。\n');
  expect(entered + (flushed.enteredFinalizing ? 1 : 0)).toBe(1);
  expect(flushed.finalizing).toBe(true);
});

it('strips leading thinking blocks before extracting JSON', () => {
  expect(
    extractJsonFromModelText(
      '<thinking>weighing the answer</thinking>\n{"value":5}',
    ),
  ).toEqual({ ok: true, value: { value: 5 }, extractedFrom: 'raw' });
  expect(
    extractJsonFromModelText('<thinking>{"decoy":1}</thinking>\n{"value":6}'),
  ).toEqual({ ok: true, value: { value: 6 }, extractedFrom: 'raw' });
});

it('flushes ordinary lines ending in inline code and keeps partial fences withheld', () => {
  for (const text of [
    'Use the `key` to recall.',
    'Use the `key`',
    'Two ticks `` stay ordinary',
  ]) {
    const filter = createVerdictStreamFilter();
    let streamed = '';
    for (const char of text) streamed += filter.push(char).text;
    const flushed = filter.flush();
    streamed += flushed.text;
    expect(streamed, text).toBe(text);
    expect(flushed.finalizing, text).toBe(false);
  }
  const held = createVerdictStreamFilter();
  let output = held.push('Nice work.\n```qiandu').text;
  const flushed = held.flush();
  output += flushed.text;
  expect(output).toBe('Nice work.\n');
  expect(flushed.finalizing).toBe(false);
});

it('withholds indented trailing bare JSON after prose', () => {
  const text = '回答准确。\n  {"overallFeedback":"ok","pointJudgments":[]}';
  const filter = createVerdictStreamFilter();
  let output = '';
  let entered = 0;
  for (const char of text) {
    const result = filter.push(char);
    output += result.text;
    if (result.enteredFinalizing) entered++;
    expect(output).not.toContain('overallFeedback');
  }
  const flushed = filter.flush();
  output += flushed.text;
  expect(output).toBe('回答准确。\n');
  expect(entered + (flushed.enteredFinalizing ? 1 : 0)).toBe(1);
  expect(flushed.finalizing).toBe(true);
});

it('differential invariant: every parser-accepted verdict shape leaks zero JSON under 1-char streaming', () => {
  const payload =
    '{"overallFeedback":"SENTINEL_FEEDBACK","pointJudgments":[{"id":"p1","verdict":"correct"}]}';
  const shapes = [
    payload,
    `\`\`\`json\n${payload}\n\`\`\``,
    `\`\`\`JSON\n${payload}\n\`\`\``,
    `\`\`\`\n${payload}\n\`\`\``,
    `${VERDICT_FENCE_OPEN}\n${payload}\n\`\`\``,
    `回答很好。\n\n${VERDICT_FENCE_OPEN}\n${payload}\n\`\`\``,
    `回答很好。\n\`\`\`QIANDU-VERDICT\n${payload}\n\`\`\``,
    `回答很好。\n\`\`\` qiandu-verdict\n${payload}\n\`\`\``,
    `回答很好。\`\`\`qiandu-verdict\n${payload}\n\`\`\``,
    `回答很好。\n\`\`\`\n${payload}\n\`\`\``,
    `回答很好。\n${payload}`,
    `回答很好。\n  ${payload}`,
    `<think>internal</think>\n回答很好。\n${VERDICT_FENCE_OPEN}\n${payload}\n\`\`\``,
    `<thinking>internal</thinking>\n${payload}`,
  ];

  for (const raw of shapes) {
    const parsed = extractJsonFromModelText(raw);
    expect(parsed.ok, `parser must accept shape: ${raw}`).toBe(true);
    if (parsed.ok) {
      expect(parsed.value, `parsed value for: ${raw}`).toEqual(
        JSON.parse(payload),
      );
    }

    const filter = createVerdictStreamFilter();
    let streamed = '';
    for (const char of raw) {
      const step = filter.push(char);
      streamed += step.text;
      expect(streamed, `leaked JSON mid-stream for: ${raw}`).not.toContain(
        'SENTINEL_FEEDBACK',
      );
      expect(streamed, `leaked key mid-stream for: ${raw}`).not.toContain(
        'pointJudgments',
      );
    }
    const flushed = filter.flush();
    streamed += flushed.text;
    expect(streamed, `leaked JSON on flush for: ${raw}`).not.toContain(
      'SENTINEL_FEEDBACK',
    );
    expect(streamed, `leaked key on flush for: ${raw}`).not.toContain(
      'pointJudgments',
    );
    expect(
      streamed.toLowerCase(),
      `leaked fence tag for: ${raw}`,
    ).not.toContain('qiandu-verdict');
    expect(flushed.finalizing, `must enter finalizing for: ${raw}`).toBe(true);
  }
});
