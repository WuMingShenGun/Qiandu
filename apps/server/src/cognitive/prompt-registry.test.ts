import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROMPT_REGISTRY,
  loadPromptTemplate,
  verifyPromptRegistry,
} from './prompt-registry.ts';

const bundledPromptsDir = resolve(import.meta.dirname, '../../prompts');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function copyPrompts(appRoot: string, layout: 'root' | 'apps'): string {
  const target =
    layout === 'root'
      ? join(appRoot, 'prompts')
      : join(appRoot, 'apps', 'server', 'prompts');
  cpSync(bundledPromptsDir, target, { recursive: true });
  return target;
}

function markPrompt(promptsDir: string, marker: string): void {
  appendFileSync(join(promptsDir, 'free-chat.v1.md'), `\n${marker}\n`, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('prompt registry directory resolution', () => {
  it('keeps default appRoot candidates: apps/server/prompts then prompts', () => {
    const rootLayout = makeTempDir('qiandu-prompts-root-');
    copyPrompts(rootLayout, 'root');
    expect(loadPromptTemplate(rootLayout, 'free-chat')).toContain(
      readFileSync(join(bundledPromptsDir, 'free-chat.v1.md'), 'utf8').trim(),
    );

    const appsLayout = makeTempDir('qiandu-prompts-apps-');
    copyPrompts(appsLayout, 'apps');
    expect(loadPromptTemplate(appsLayout, 'free-chat')).not.toBe('');
    verifyPromptRegistry(appsLayout);
  });

  it('prefers an explicit promptsDir argument over appRoot candidates and env', () => {
    const appRoot = makeTempDir('qiandu-prompts-explicit-root-');
    copyPrompts(appRoot, 'root');
    const explicitDir = join(
      makeTempDir('qiandu-prompts-explicit-'),
      'prompts',
    );
    cpSync(bundledPromptsDir, explicitDir, { recursive: true });
    markPrompt(explicitDir, 'EXPLICIT_PROMPTS_DIR_MARKER');

    const envDir = join(makeTempDir('qiandu-prompts-env-'), 'prompts');
    cpSync(bundledPromptsDir, envDir, { recursive: true });
    markPrompt(envDir, 'ENV_PROMPTS_DIR_MARKER');

    const previous = process.env.QIANDU_PROMPTS_DIR;
    process.env.QIANDU_PROMPTS_DIR = envDir;
    try {
      expect(loadPromptTemplate(appRoot, 'free-chat', explicitDir)).toContain(
        'EXPLICIT_PROMPTS_DIR_MARKER',
      );
      expect(loadPromptTemplate(appRoot, 'free-chat')).toContain(
        'ENV_PROMPTS_DIR_MARKER',
      );
    } finally {
      if (previous === undefined) delete process.env.QIANDU_PROMPTS_DIR;
      else process.env.QIANDU_PROMPTS_DIR = previous;
    }
  });

  it('resolves QIANDU_PROMPTS_DIR relative to appRoot and fails fast when an explicit directory is missing', () => {
    const appRoot = makeTempDir('qiandu-prompts-env-relative-');
    const envDir = join(appRoot, 'custom', 'prompts');
    cpSync(bundledPromptsDir, envDir, { recursive: true });
    markPrompt(envDir, 'RELATIVE_ENV_PROMPTS_MARKER');

    const previous = process.env.QIANDU_PROMPTS_DIR;
    process.env.QIANDU_PROMPTS_DIR = join('custom', 'prompts');
    try {
      expect(loadPromptTemplate(appRoot, 'free-chat')).toContain(
        'RELATIVE_ENV_PROMPTS_MARKER',
      );
    } finally {
      if (previous === undefined) delete process.env.QIANDU_PROMPTS_DIR;
      else process.env.QIANDU_PROMPTS_DIR = previous;
    }

    const missingDir = join(appRoot, 'missing-prompts');
    expect(() => loadPromptTemplate(appRoot, 'free-chat', missingDir)).toThrow(
      /Prompt directory not found.*missing-prompts/,
    );
    expect(() => verifyPromptRegistry(appRoot, missingDir)).toThrow(
      /Prompt directory not found.*missing-prompts/,
    );
  });

  it('registers every bundled prompt file including companion dialogue and Stage 2 companion lesson templates', () => {
    const bundledFiles = readdirSync(bundledPromptsDir).sort();
    const registeredFiles = PROMPT_REGISTRY.map(
      (entry) => entry.filename,
    ).sort();
    expect(bundledFiles).toEqual(registeredFiles);
    expect(PROMPT_REGISTRY).toHaveLength(42);
    for (const id of [
      'companion-coach',
      'companion-grade',
      'companion-interjection',
      'companion-milestone',
    ] as const) {
      expect(
        PROMPT_REGISTRY.find((entry) => entry.promptId === id),
      ).toMatchObject({
        promptId: id,
        promptVersion: 'v1',
        taskType: 'chat',
      });
    }
    for (const id of [
      'prep-companion-lesson',
      'prep-qc-companion-lesson',
    ] as const) {
      expect(
        PROMPT_REGISTRY.find((entry) => entry.promptId === id),
      ).toMatchObject({
        promptId: id,
        promptVersion: 'v1',
        filename: `${id}.v1.md`,
        taskType: 'prep',
      });
    }
  });
});
