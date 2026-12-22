import { describe, expect, it } from 'vitest';
import { parseAcpUsageOutput } from './acp-usage.ts';

describe('parseAcpUsageOutput', () => {
  it('normalizes command.data.groups buckets with defensive defaults', () => {
    const groups = parseAcpUsageOutput(
      JSON.stringify({
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: ' Gemini Models ',
                description: ' Gemini quota ',
                buckets: [
                  {
                    window: '5h',
                    remaining_fraction: 0.82,
                    reset_time: '2026-12-19T15:00:00Z',
                    description: ' rolling ',
                  },
                  {
                    window: 'weekly',
                    remaining_fraction: 1.2,
                    reset_time: 1_765_000_000,
                  },
                  {
                    window: 'weekly',
                    remaining_fraction: -0.2,
                    reset_time: '1765000000000',
                    description: '   ',
                  },
                  { window: 'daily', remaining_fraction: 0.5 },
                  { window: '5h', remaining_fraction: 'bad' },
                ],
              },
              {
                buckets: [
                  {
                    window: '5h',
                    remaining_fraction: 0.4,
                    reset_time: 'not-a-date',
                  },
                ],
              },
              { name: 'Empty Group', buckets: [] },
              {
                name: 'Unknown Windows Only',
                buckets: [{ window: 'monthly', remaining_fraction: 0.3 }],
              },
            ],
          },
        },
      }),
    );

    expect(groups).toEqual([
      {
        name: 'Gemini Models',
        description: 'Gemini quota',
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.82,
            resetTime: '2026-12-19T15:00:00.000Z',
            description: 'rolling',
          },
          {
            window: 'weekly',
            remainingFraction: 1,
            resetTime: '2025-12-06T05:46:40.000Z',
            description: null,
          },
          {
            window: 'weekly',
            remainingFraction: 0,
            resetTime: '2025-12-06T05:46:40.000Z',
            description: null,
          },
        ],
      },
      {
        name: '模型分组 2',
        description: null,
        buckets: [
          {
            window: '5h',
            remainingFraction: 0.4,
            resetTime: null,
            description: null,
          },
        ],
      },
    ]);
  });

  it('rejects malformed or incomplete upstream payloads', () => {
    expect(() => parseAcpUsageOutput('not json')).toThrow();
    expect(() => parseAcpUsageOutput('{}')).toThrow();
    expect(() => parseAcpUsageOutput('{"command":{}}')).toThrow();
    expect(() =>
      parseAcpUsageOutput('{"command":{"data":{"groups":[]}}}'),
    ).toThrow();
    expect(() =>
      parseAcpUsageOutput(
        '{"command":{"data":{"groups":[{"name":"Empty","buckets":[]}]}}}',
      ),
    ).toThrow();
    expect(() =>
      parseAcpUsageOutput(
        '{"command":{"data":{"groups":[{"buckets":[{"window":"daily","remaining_fraction":1}]}]}}}',
      ),
    ).toThrow();
  });
});
