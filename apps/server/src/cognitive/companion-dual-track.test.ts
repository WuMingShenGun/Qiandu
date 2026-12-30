import { describe, expect, it } from 'vitest';
import {
  LIGHT_CORE_IMPORTANCE,
  LIGHT_OPENING_MAX_SENTENCES,
  canStartTempCoachExplain,
  detectIntensityCommand,
  intensitySwitchNotice,
  isCoachExplainTrack,
  isLightCoreCluster,
  lightOpeningContent,
  looksLikeEscapeReveal,
  looksLikeIfThenSkip,
  resolveCompanionTrackMode,
  shouldSkipBeatPrediction,
  shouldSkipClusterChallenge,
  shouldSkipRescue,
} from './companion-dual-track.ts';

describe('companion dual-track oral intent rules', () => {
  it('detects oral light and standard intensity commands deterministically', () => {
    for (const phrase of [
      '今天累了',
      '太累了',
      '切轻度模式',
      '开启轻度模式',
      '少考我点',
      '我有点累了，切到轻度模式吧',
    ])
      expect(detectIntensityCommand(phrase), phrase).toBe('light');
    for (const phrase of [
      '恢复标准模式',
      '退出轻度模式',
      '切回标准',
      '关闭轻度模式',
    ])
      expect(detectIntensityCommand(phrase), phrase).toBe('standard');
    expect(detectIntensityCommand('先更新数据库再删除缓存')).toBeNull();
    expect(detectIntensityCommand('')).toBeNull();
    expect(
      detectIntensityCommand(
        '这是一段很长的回答，讲了旁路缓存先更新数据库再删除缓存再重试的完整机制，并不是在说今天累了或者要切换模式',
      ),
    ).toBeNull();
  });

  it('detects oral escape reveal phrases without hijacking real answers', () => {
    for (const phrase of [
      '直接揭底不用考我',
      '不用考我，直接讲完',
      '跳过考核',
      '跳过',
      '直接揭底',
      '别考我了，直接说答案',
      '直接讲完就行',
      '你直接讲吧',
      '好，直接讲吧',
      '直接讲完吧',
      '嗯，那就直接讲吧',
    ])
      expect(looksLikeEscapeReveal(phrase), phrase).toBe(true);
    for (const phrase of [
      '先更新数据库再删除缓存，避免并发读回填旧值',
      '我觉得这段在讲恢复策略',
      '',
      '如果下次遇到缓存脏读，我就先检查写库顺序',
      '我先讲一下我的理解：先更新数据库再删除缓存，避免旧值回填。',
      '我先讲讲我的理解',
      '书上直接讲了先写库再删缓存',
      '作者直接讲了这套机制',
      '直接讲一下先删缓存会怎样',
    ])
      expect(looksLikeEscapeReveal(phrase), phrase).toBe(false);
    for (const phrase of ['跳过', '跳过这一步', '跳过这一步！'])
      expect(looksLikeIfThenSkip(phrase), phrase).toBe(true);
    for (const phrase of [
      '跳过补救',
      '跳过考核',
      '如果遇到缓存问题我就先检查写库',
    ])
      expect(looksLikeIfThenSkip(phrase), phrase).toBe(false);
  });

  it('confirms intensity switches with reader-facing copy', () => {
    expect(intensitySwitchNotice('light')).toContain('轻度模式');
    expect(intensitySwitchNotice('standard')).toContain('标准模式');
    expect(intensitySwitchNotice('light')).not.toMatch(/FSRS|L1|L2|论点簇/);
  });
});

describe('companion light mode trimming rules', () => {
  it('renders at most three sentences for the light contradiction map', () => {
    const content = lightOpeningContent({
      coreQuestion: '你凭直觉觉得先删缓存安全吗？后面还有一句会被裁掉。',
      targetMisconception: '很多人以为先删缓存就万事大吉。另外一句也会被裁掉。',
    });
    const sentences = content
      .split(/[。！？!?\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    expect(sentences).toHaveLength(LIGHT_OPENING_MAX_SENTENCES);
    expect(content).toContain('你凭直觉觉得先删缓存安全吗？');
    expect(content).toContain('很多人以为先删缓存就万事大吉。');
    expect(content).not.toContain('后面还有一句');
    expect(content).toContain('轻度模式');
  });

  it('treats high-importance or highest-importance clusters as light cores', () => {
    expect(isLightCoreCluster(5, [3, 5])).toBe(true);
    expect(isLightCoreCluster(LIGHT_CORE_IMPORTANCE, [3, 5])).toBe(true);
    expect(isLightCoreCluster(4, [4, 5])).toBe(true);
    expect(isLightCoreCluster(3, [3, 5])).toBe(false);
    expect(isLightCoreCluster(3, [3, 2])).toBe(true);
    expect(isLightCoreCluster(2, [3, 2])).toBe(false);
    expect(shouldSkipClusterChallenge('light', 3, [3, 5])).toBe(true);
    expect(shouldSkipClusterChallenge('light', 5, [3, 5])).toBe(false);
    expect(shouldSkipClusterChallenge('standard', 3, [3, 5])).toBe(false);
    expect(shouldSkipBeatPrediction('light')).toBe(true);
    expect(shouldSkipBeatPrediction('standard')).toBe(false);
    expect(shouldSkipRescue('light')).toBe(true);
    expect(shouldSkipRescue('standard')).toBe(false);
  });
});

describe('companion dual-track state rules', () => {
  it('resolves the effective track from temporary override or durable mode', () => {
    expect(
      resolveCompanionTrackMode({
        trackMode: 'read_guided',
        tempTrackOverride: null,
      }),
    ).toBe('read_guided');
    expect(
      resolveCompanionTrackMode({
        trackMode: 'read_guided',
        tempTrackOverride: 'coach_explain',
      }),
    ).toBe('coach_explain');
    expect(
      resolveCompanionTrackMode({
        trackMode: 'coach_explain',
        tempTrackOverride: null,
      }),
    ).toBe('coach_explain');
    expect(
      isCoachExplainTrack({
        trackMode: 'read_guided',
        tempTrackOverride: 'coach_explain',
      }),
    ).toBe(true);
  });

  it('allows temporary coach explanation only on guided beats', () => {
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'read_guided',
          tempTrackOverride: null,
          phase: 'beat_reading',
        },
        true,
      ),
    ).toBe(true);
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'read_guided',
          tempTrackOverride: null,
          phase: 'beat_predict',
        },
        true,
      ),
    ).toBe(true);
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'read_guided',
          tempTrackOverride: null,
          phase: 'chapter_opening',
        },
        true,
      ),
    ).toBe(false);
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'read_guided',
          tempTrackOverride: 'coach_explain',
          phase: 'beat_reading',
        },
        true,
      ),
    ).toBe(false);
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'coach_explain',
          tempTrackOverride: null,
          phase: 'beat_reading',
        },
        true,
      ),
    ).toBe(false);
    expect(
      canStartTempCoachExplain(
        {
          trackMode: 'read_guided',
          tempTrackOverride: null,
          phase: 'beat_reading',
        },
        false,
      ),
    ).toBe(false);
  });
});
