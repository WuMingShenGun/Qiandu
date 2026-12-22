import { describe, expect, it } from 'vitest';
import {
  inferInitialModelTier,
  knownModelCapabilities,
  normalizeModelId,
  resolveModelCapabilities,
} from './model-capabilities.ts';

describe('Pi model capability resolver', () => {
  it('normalizes route, region, vendor, and alias variants', () => {
    expect(
      normalizeModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    ).toBe('claude-sonnet-4-5');
    expect(normalizeModelId('google/gemini-4-carbon')).toBe('gemini-4-carbon');
    expect(normalizeModelId('group/anthropic/claude-opus-5.5')).toBe(
      'claude-opus-5-5',
    );
    expect(normalizeModelId('MiniMax-M4')).toBe('minimax-m4');
    expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe(
      'claude-haiku-4-5',
    );
    expect(normalizeModelId('')).toBe('');
  });

  it.each([
    'claude-opus-5-5',
    'anthropic/claude-opus-5-5',
    'us.anthropic.claude-opus-5-5',
    'claude-opus-5.5',
    'claude-sonnet-5-5',
    'us.anthropic.claude-sonnet-5-5',
  ])('matches current Claude flagships offline for %s', (modelId) => {
    const resolved = resolveModelCapabilities(modelId);
    expect(resolved).not.toBeNull();
    expect(resolved).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      inputModalities: ['text', 'image'],
      family: 'claude',
    });
    expect(resolved?.reasoningLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(resolved?.costHint).toEqual(
      expect.objectContaining({
        inputPerMillion: expect.any(Number),
        outputPerMillion: expect.any(Number),
      }),
    );
  });

  it.each([
    ['gemini-4-neon', 65_536, ['low', 'medium', 'high', 'xhigh']],
    ['google/gemini-4-neon', 65_536, ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-carbon', 32_768, ['low', 'medium', 'high']],
    ['gemini-4-hydrogen', 65_536, ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-argon', 32_768, ['low', 'medium', 'high']],
    ['gemini-2.5-pro', 65_536, ['minimal', 'low', 'medium', 'high']],
  ])('matches Pi Gemini baseline %s offline', (modelId, maxOutput, levels) => {
    const resolved = resolveModelCapabilities(modelId);
    expect(resolved).not.toBeNull();
    expect(resolved).toMatchObject({
      contextWindow: 1_048_576,
      maxOutput,
      inputModalities: ['text', 'image'],
      family: 'gemini',
    });
    expect(resolved?.reasoningLevels).toEqual(levels);
  });

  it.each([
    'gemini-helium',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator-ultra',
  ])('matches AGY-only fallback model %s offline', (modelId) => {
    const resolved = resolveModelCapabilities(modelId);
    expect(resolved).not.toBeNull();
    expect(resolved).toMatchObject({
      contextWindow: 1_048_576,
      maxOutput: 65_536,
      inputModalities: ['text', 'image'],
      family: 'gemini',
    });
    expect(resolved?.reasoningLevels).toEqual(
      expect.arrayContaining(['low', 'medium', 'high']),
    );
  });

  it('preserves legacy compatible matches for existing HTTP catalog behavior', () => {
    expect(knownModelCapabilities('auto/minimax-m4')).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 262_144,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(knownModelCapabilities('gpt-4o')).toMatchObject({
      contextWindow: 128_000,
      maxOutput: 16_384,
      inputModalities: ['text', 'image'],
    });
    expect(knownModelCapabilities('chatgpt-4o-latest')).toMatchObject({
      contextWindow: 128_000,
      maxOutput: 16_384,
    });
    expect(knownModelCapabilities('claude-sonnet-4-20250514')).toMatchObject({
      contextWindow: 200_000,
      maxOutput: 8_192,
      inputModalities: ['text', 'image'],
    });
    expect(knownModelCapabilities('claude-3-5-sonnet-latest')).not.toBeNull();
    expect(knownModelCapabilities('gemini-1.5-pro')).toMatchObject({
      contextWindow: 1_000_000,
      maxOutput: 8_192,
      inputModalities: ['text', 'image'],
    });
    expect(knownModelCapabilities('gemini-2.0-flash-lite-001')).not.toBeNull();
    expect(knownModelCapabilities('vendor/MiniMax-M4')).not.toBeNull();
    expect(knownModelCapabilities('mystery-custom-model')).toBeNull();
  });

  it.each([
    ['gemini-helium', 'fast'],
    ['gemini-2.5-flash', 'fast'],
    ['claude-haiku-4-5', 'fast'],
    ['google/gemini-4-carbon', 'standard'],
    ['gemini-4-hydrogen', 'standard'],
    ['claude-sonnet-5-5', 'standard'],
    ['gemini-4-neon', 'deep'],
    ['claude-opus-5-5', 'deep'],
    ['gemini-pro-orchestrator-neon', 'deep'],
    ['gemini-pro-orchestrator', 'deep'],
    ['gemini-4-argon', 'standard'],
    ['agy-unknown-experimental-model', 'standard'],
  ])('infers initial catalog tier for %s as %s', (modelId, tier) => {
    expect(inferInitialModelTier(modelId)).toBe(tier);
  });
});
