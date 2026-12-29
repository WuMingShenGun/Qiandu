import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';
import { runArchitectureGate } from './lib/architecture-gate.ts';

const tempDirs: string[] = [];

function writeFixtureFile(
  root: string,
  relPath: string,
  content: string,
): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function sha256(value: string): string {
  return createHash('sha256').update(value.toLowerCase()).digest('hex');
}

function createCleanFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-gate-'));
  tempDirs.push(root);

  writeFixtureFile(
    root,
    'LICENSE',
    'GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007\n',
  );
  writeFixtureFile(
    root,
    '.env.example',
    'QIANDU_HOST=127.0.0.1\nQIANDU_PORT=3721\n',
  );
  writeFixtureFile(
    root,
    '.gitignore',
    [
      '/.scratch/',
      '/AGENTS.md',
      '.env',
      '*.sqlite',
      '*.sqlite-journal',
      '/data/',
      '/secrets/',
    ].join('\n') + '\n',
  );
  writeFixtureFile(
    root,
    'package.json',
    JSON.stringify({ name: 'qiandu', packageManager: 'pnpm@11.7.0' }, null, 2),
  );
  writeFixtureFile(root, 'GLOSSARY.md', '# Qiandu\n');
  writeFixtureFile(root, 'docs/adr/0001-example.md', '# 0001: Example\n');
  writeFixtureFile(
    root,
    'packages/shared/src/index.ts',
    'export const APP = "qiandu";\n',
  );
  writeFixtureFile(
    root,
    'apps/server/src/main.ts',
    'import { createServer } from "node:http";\nexport { createServer };\nexport const serverRoot = 1;\n',
  );
  writeFixtureFile(
    root,
    'apps/web/src/App.tsx',
    'import { APP } from "@qiandu/shared";\nexport function App() { return APP; }\n',
  );
  writeFixtureFile(
    root,
    'apps/web/src/main.tsx',
    'import { App } from "./App.tsx";\nexport const webRoot = true;\nvoid App;\n',
  );

  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('static architecture and OSS hygiene gate', () => {
  it('passes a clean repository meeting all OSS and boundary invariants', () => {
    const root = createCleanFixtureRepo();
    const result = runArchitectureGate(root);

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('flags banned legacy codename tokens case-insensitively across identifier styles', () => {
    const root = createCleanFixtureRepo();
    const syntheticHash = sha256('oldcodename');
    writeFixtureFile(
      root,
      'apps/server/src/legacy.ts',
      [
        'export const a = "OldCodeName";',
        'export const b = "MY_OLDCODENAME_HOST";',
      ].join('\n'),
    );

    const result = runArchitectureGate(root, {
      extraForbiddenTokenHashes: [syntheticHash],
    });
    expect(result.ok).toBe(false);
    expect(
      result.violations.filter((v) => v.rule === 'no-legacy-codename'),
    ).toHaveLength(2);
  });

  it('flags personal absolute paths (Unix, macOS, Windows backslash/slash) and private intranet hosts', () => {
    const root = createCleanFixtureRepo();
    const unixHome = ['', 'home', 'alice', 'notes'].join('/');
    const macHome = ['', 'Users', 'bob', 'docs'].join('/');
    const winBackslash = ['D', 'Private', 'Vault']
      .join(':\\\\')
      .replace(':\\\\Vault', '\\\\Vault');
    const winForward = ['D:', 'Private', 'Vault'].join('/');
    const tsDomain = ['https://nas', 'tailnet', 'ts', 'net'].join('.');
    const localDomain = `http://${['nas', 'local'].join('.')}:3000`;
    const lanDomain = `http://${['router', 'lan'].join('.')}`;
    const internalDomain = `https://${['api', 'internal'].join('.')}`;
    const homeArpaDomain = `http://${['box', 'home', 'arpa'].join('.')}`;
    const lanIp = `http://${['192', '168', '1', '50'].join('.')}:3000`;

    writeFixtureFile(
      root,
      'apps/server/src/leak.ts',
      [
        `export const unixHome = "${unixHome}";`,
        `export const macHome = "${macHome}";`,
        `export const winBackslash = "${winBackslash}";`,
        `export const winForward = "${winForward}";`,
        `export const tsDomain = "${tsDomain}";`,
        `export const localDomain = "${localDomain}";`,
        `export const lanDomain = "${lanDomain}";`,
        `export const internalDomain = "${internalDomain}";`,
        `export const homeArpaDomain = "${homeArpaDomain}";`,
        `export const lanIp = "${lanIp}";`,
      ].join('\n'),
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);

    const privacyViolations = result.violations.filter(
      (v) => v.rule === 'no-private-paths-or-hosts',
    );
    expect(privacyViolations).toHaveLength(10);
  });

  it('blocks single-line, multi-line, dynamic, and comment-tricked forbidden imports in apps/web and packages/shared', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/src/bad-imports.ts',
      [
        'import fs from "node:fs";',
        'import {',
        '  join',
        '} from "path";',
        'export const lazy = () => import(',
        '  "electron"',
        ');',
        '// /* comment trick must not blind AST scan',
        'import Database from "better-sqlite3";',
        'const req = require(',
        '  "@qiandu/server"',
        ');',
        '// */',
        'export { fs, join, Database, req };',
      ].join('\n'),
    );
    writeFixtureFile(
      root,
      'packages/shared/src/bad-shared.ts',
      'import { DatabaseSync } from "node:sqlite";\nexport { DatabaseSync };\n',
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);

    const boundaryViolations = result.violations.filter(
      (v) => v.rule === 'pure-web-boundary',
    );
    expect(boundaryViolations).toHaveLength(6);
  });

  it('blocks isElectron runtime forks even behind comment tricks, and scans nested data/ or secrets/ source dirs', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/src/data/fork.ts',
      [
        '// /*',
        'export const mode = (globalThis as { isElectron?: boolean }).isElectron ? "desktop" : "web";',
        '// */',
      ].join('\n'),
    );
    writeFixtureFile(
      root,
      'apps/server/src/secrets/bad.ts',
      `export const leaked = "${['', 'home', 'alice', 'key'].join('/')}";\n`,
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.rule === 'no-electron-fork')).toBe(
      true,
    );
    expect(
      result.violations.some(
        (v) =>
          v.rule === 'no-private-paths-or-hosts' &&
          v.file === 'apps/server/src/secrets/bad.ts',
      ),
    ).toBe(true);
  });

  it('flags missing OSS baseline files, unpinned packageManager, or incomplete .gitignore', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(root, '.gitignore', 'node_modules/\n');
    writeFixtureFile(root, 'package.json', JSON.stringify({ name: 'qiandu' }));
    writeFixtureFile(root, 'LICENSE', 'MIT License\n');

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);

    const rules = new Set(result.violations.map((v) => v.rule));
    expect(rules.has('oss-baseline')).toBe(true);
    expect(rules.has('gitignore-hygiene')).toBe(true);
  });

  it('ignores excluded root paths like .scratch/, AGENTS.md, and /data/ during scans', () => {
    const root = createCleanFixtureRepo();
    const localHome = ['', 'home', 'privateuser', 'vault'].join('/');
    const localIp = ['192', '168', '1', '99'].join('.');
    writeFixtureFile(root, 'AGENTS.md', `Local vault: ${localHome}\n`);
    writeFixtureFile(
      root,
      '.scratch/draft.md',
      `Draft mentioning ${localIp}\n`,
    );
    writeFixtureFile(root, 'data/logs/runtime.log', `Runtime ${localIp}\n`);

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('flags .tsx files under apps/web/src/ with >= 500 lines (tsx-component-size)', () => {
    const root = createCleanFixtureRepo();
    const okLines = Array.from(
      { length: 499 },
      (_, i) => `// line ${i + 1}`,
    ).join('\n');
    writeFixtureFile(
      root,
      'apps/web/src/components/OkComponent.tsx',
      `${okLines}\n`,
    );
    expect(runArchitectureGate(root).ok).toBe(true);

    const tooManyLines = Array.from(
      { length: 500 },
      (_, i) => `// line ${i + 1}`,
    ).join('\n');
    writeFixtureFile(
      root,
      'apps/web/src/components/OversizedComponent.tsx',
      `${tooManyLines}\n`,
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    expect(
      result.violations.filter((v) => v.rule === 'tsx-component-size'),
    ).toEqual([
      expect.objectContaining({
        rule: 'tsx-component-size',
        file: 'apps/web/src/components/OversizedComponent.tsx',
      }),
    ]);
  });

  it('blocks window.confirm/alert/prompt and bare confirm/alert/prompt in apps/web/src/ (no-native-dialogs)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/src/components/SafeDialogs.tsx',
      [
        '// window.confirm("comment is fine")',
        'function Safe(props: { onConfirm: () => void }) {',
        '  const helper = { confirm: () => true, alert: () => {}, prompt: () => "" };',
        '  props.onConfirm();',
        '  helper.confirm();',
        '  return "confirm alert prompt";',
        '}',
        'void Safe;',
      ].join('\n'),
    );
    expect(runArchitectureGate(root).ok).toBe(true);

    writeFixtureFile(
      root,
      'apps/web/src/components/BadDialogs.tsx',
      [
        'export function Bad() {',
        '  if (window.confirm("delete?")) {',
        '    window.alert("deleted");',
        '  }',
        '  const a = window.prompt("name");',
        '  const b = globalThis.confirm("ok?");',
        '  const c = confirm("bare confirm");',
        '  alert("bare alert");',
        '  const d = prompt("bare prompt");',
        '  const e = self.confirm("self confirm");',
        '  const f = (window as Window).alert("as cast");',
        '  const g = (confirm)("paren bare");',
        '  const h = window!.prompt("non-null");',
        '  const i = window["confirm"]("bracket confirm");',
        '  const j = (globalThis as Record<string, (m: string) => void>)["alert"]!("as+bracket+nonnull");',
        '  const k = self[`prompt`]("template bracket");',
        '  return [a, b, c, d, e, f, g, h, i, j, k];',
        '}',
      ].join('\n'),
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    expect(
      result.violations.filter((v) => v.rule === 'no-native-dialogs'),
    ).toHaveLength(14);
  });

  it('bans camelCase/snake_case ratio anchor identifiers, string-literal keys, and bracket accesses across apps/ and packages/ (no-ratio-anchors)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'packages/shared/src/bad-anchor.ts',
      [
        'export interface LegacyAnchor { anchorRatio: number; "horizontalRatio": number; }',
        'export const snakeA = { anchor_ratio: 0.25, "horizontal_ratio": 0.5 };',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/bad-reader.ts',
      [
        'export const horizontalRatio = 0.5;',
        'export const obj = { "anchorRatio": 0.3 };',
        'export const val = (obj as Record<string, number>)["horizontalRatio"];',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/bad-note.ts',
      [
        'export function calc(anchorRatio: number, horizontal_ratio: number) {',
        '  const map: Record<string, number> = {};',
        '  return anchorRatio + horizontal_ratio + (map["anchor_ratio"] ?? 0);',
        '}',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    const ratioViolations = result.violations.filter(
      (v) => v.rule === 'no-ratio-anchors',
    );
    expect(ratioViolations).toHaveLength(12);
    expect(new Set(ratioViolations.map((v) => v.file))).toEqual(
      new Set([
        'packages/shared/src/bad-anchor.ts',
        'apps/web/src/bad-reader.ts',
        'apps/server/src/bad-note.ts',
      ]),
    );
  });

  it('flags unused exports with exact file, line, and symbol across scanned source trees (no-unused-exports)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/server/src/dead-server.ts',
      'export function neverImported() {\n  return 1;\n}\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/lib/dead-web.ts',
      'export type NeverUsedWebType = string;\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/dead-shared.ts',
      'export const NEVER_USED_SHARED = 1;\n',
    );
    writeFixtureFile(
      root,
      'scripts/lib/dead-script.ts',
      'export const neverUsedScript = 2;\n',
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-unused-exports',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'apps/server/src/dead-server.ts',
        line: 1,
        message: expect.stringContaining('neverImported'),
      }),
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'apps/web/src/lib/dead-web.ts',
        line: 1,
        message: expect.stringContaining('NeverUsedWebType'),
      }),
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'packages/shared/src/dead-shared.ts',
        line: 1,
        message: expect.stringContaining('NEVER_USED_SHARED'),
      }),
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'scripts/lib/dead-script.ts',
        line: 1,
        message: expect.stringContaining('neverUsedScript'),
      }),
    ]);
  });

  it('counts references from other files and tests, but not same-file-only use (no-unused-exports)', () => {
    const root = createCleanFixtureRepo();
    // selfOnly is read inside math.ts but never imported by another file.
    writeFixtureFile(
      root,
      'apps/server/src/math.ts',
      [
        'export const usedByTest = 1;',
        'export const usedByConsumer = 2;',
        'export const selfOnly = 3;',
        'function readSelf() { return selfOnly; }',
        'void readSelf;',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/math.test.ts',
      'import { usedByTest } from "./math.ts";\nvoid usedByTest;\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/math-consumer.ts',
      'import { usedByConsumer } from "./math.ts";\nvoid usedByConsumer;\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/shared-helper.ts',
      'export const testOnlyShared = 1;\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/index.ts',
      [
        'export const APP = "qiandu";',
        'export { testOnlyShared } from "./shared-helper.ts";',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/shared-helper.test.ts',
      'import { testOnlyShared } from "./shared-helper.ts";\nvoid testOnlyShared;\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-unused-exports',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'apps/server/src/math.ts',
        line: 3,
        message: expect.stringContaining('selfOnly'),
      }),
    ]);
  });

  it('resolves barrel re-exports through packages/shared/src/index.ts (no-unused-exports)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'packages/shared/src/barrel.ts',
      [
        'export const namedUsed = 1;',
        'export const namedDead = 2;',
        'export const testOnlyUsed = 3;',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/star-barrel.ts',
      ['export const starUsed = 4;', 'export const starDead = 5;'].join('\n') +
        '\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/index.ts',
      [
        'export const APP = "qiandu";',
        'export { namedUsed, namedDead, testOnlyUsed } from "./barrel.ts";',
        'export * from "./star-barrel.ts";',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/barrel.test.ts',
      'import { testOnlyUsed } from "./barrel.ts";\nvoid testOnlyUsed;\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/App.tsx',
      [
        'import { APP, namedUsed, starUsed } from "@qiandu/shared";',
        'export function App() { return [APP, namedUsed, starUsed].join(""); }',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-unused-exports',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'packages/shared/src/barrel.ts',
        line: 2,
        message: expect.stringContaining('namedDead'),
      }),
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'packages/shared/src/star-barrel.ts',
        line: 2,
        message: expect.stringContaining('starDead'),
      }),
    ]);
  });

  it('respects contract type names referenced by docs/p0-api-contract.md and apps/server/test (no-unused-exports)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'packages/shared/src/contracts.ts',
      [
        'export type SharedShape = { readonly ok: boolean };',
        'export interface TestMentionedRequest { readonly id: string; }',
        'export interface TrulyDeadCopy { readonly ok: boolean; }',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'packages/shared/src/index.ts',
      'export const APP = "qiandu";\nexport * from "./contracts.ts";\n',
    );
    writeFixtureFile(
      root,
      'docs/p0-api-contract.md',
      '# Contract\n\nThe `SharedShape` type is documented for clients.\n',
    );
    writeFixtureFile(
      root,
      'apps/server/test/endpoint-contracts.ts',
      "export const NAMES = ['TestMentionedRequest'] as const;\n",
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-unused-exports',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'packages/shared/src/contracts.ts',
        line: 3,
        message: expect.stringContaining('TrulyDeadCopy'),
      }),
    ]);
  });

  it('allows runtime entrypoint exports in apps/server/src/main.ts and apps/web/src/main.tsx', () => {
    const root = createCleanFixtureRepo();
    const result = runArchitectureGate(root);
    expect(
      result.violations.filter((v) => v.rule === 'no-unused-exports'),
    ).toEqual([]);
  });

  it('catches unused exports in apps/desktop/src while exempting apps/desktop/src/main.ts (no-unused-exports)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/desktop/src/main.ts',
      'export const desktopRoot = true;\n',
    );
    writeFixtureFile(
      root,
      'apps/desktop/src/portable-paths.ts',
      'export const UNUSED_DESKTOP_CONST = "x";\n',
    );

    const result = runArchitectureGate(root);
    expect(result.ok).toBe(false);
    expect(
      result.violations.filter((v) => v.rule === 'no-unused-exports'),
    ).toEqual([
      expect.objectContaining({
        rule: 'no-unused-exports',
        file: 'apps/desktop/src/portable-paths.ts',
        line: 1,
        message: expect.stringContaining('UNUSED_DESKTOP_CONST'),
      }),
    ]);
  });

  it('flags child_process spawns without filtered env (no-unfiltered-child-env)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/server/src/safe-spawn.ts',
      [
        'import { spawn, execFileSync } from "node:child_process";',
        'export function runSafe(env: NodeJS.ProcessEnv) {',
        '  spawn("tool", [], { env });',
        '  execFileSync("tool", [], { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QIANDU_"))) });',
        '}',
        'export function nonChildProcess() {',
        '  const local = { spawn: (_c: string) => undefined };',
        '  return local.spawn("ok");',
        '}',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/main.ts',
      [
        'import { runSafe, nonChildProcess } from "./safe-spawn.ts";',
        'export { runSafe, nonChildProcess };',
      ].join('\n') + '\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-unfiltered-child-env',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/server/src/unsafe-spawn.ts',
      [
        'import { spawn, spawnSync, execFile, execFileSync } from "node:child_process";',
        'export function runBad() {',
        '  spawn("tool", ["--arg"]);',
        '  spawnSync("tool", [], { encoding: "utf8" });',
        '  execFile("tool", [], { env: process.env }, () => undefined);',
        '  execFileSync("tool", { env: { ...process.env } });',
        '}',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/main.ts',
      [
        'import { runSafe, nonChildProcess } from "./safe-spawn.ts";',
        'import { runBad } from "./unsafe-spawn.ts";',
        'export { runSafe, nonChildProcess, runBad };',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-unfiltered-child-env',
    );
    expect(violations).toHaveLength(4);
    expect(violations.map((v) => v.line)).toEqual([3, 4, 5, 6]);
  });

  it('blocks new window/globalThis/self.fetch overrides in apps/web/test while allowing frozen legacy files (no-new-fetch-double-tests)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/test/notes-page-e2e.test.ts',
      'window.fetch = async () => new Response("ok");\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-new-fetch-double-tests',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/web/test/new-suite.test.ts',
      [
        'window.fetch = async () => new Response("ok");',
        'globalThis.fetch = async () => new Response("ok");',
        'self.fetch = async () => new Response("ok");',
        'window["fetch"] = async () => new Response("ok");',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-new-fetch-double-tests',
    );
    expect(violations).toHaveLength(4);
    expect(new Set(violations.map((v) => v.file))).toEqual(
      new Set(['apps/web/test/new-suite.test.ts']),
    );
  });

  it('blocks scattered direct process.env.QIANDU_* reads outside the config/entry boundary (no-scattered-qiandu-env)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/server/src/config.ts',
      'export const host = process.env.QIANDU_HOST;\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/main.ts',
      'import { host } from "./config.ts";\nexport { host };\nexport const url = process.env["QIANDU_PI_CATALOG_REGISTRY_URL"];\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-scattered-qiandu-env',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/server/src/some-service.ts',
      [
        'export const a = process.env.QIANDU_HOST;',
        'export const b = process.env["QIANDU_PORT"];',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/main.ts',
      'import { host } from "./config.ts";\nimport { a, b } from "./some-service.ts";\nexport { host, a, b };\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-scattered-qiandu-env',
    );
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.line)).toEqual([1, 2]);
  });

  it('flags mismatched workspace package.json versions or server APP_VERSION', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'package.json',
      JSON.stringify(
        { name: 'qiandu', version: '0.2.0', packageManager: 'pnpm@11.7.0' },
        null,
        2,
      ),
    );
    writeFixtureFile(
      root,
      'apps/desktop/package.json',
      JSON.stringify({ name: '@qiandu/desktop', version: '0.1.0' }, null, 2),
    );
    writeFixtureFile(
      root,
      'apps/server/src/config.ts',
      "export const APP_VERSION = '0.1.9';\n",
    );
    writeFixtureFile(
      root,
      'apps/server/src/main.ts',
      'import { APP_VERSION } from "./config.ts";\nexport { APP_VERSION };\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'version-sync',
    );
    expect(violations.map((v) => v.file)).toEqual([
      'apps/desktop/package.json',
      'apps/server/src/config.ts',
    ]);
  });

  it('flags PowerShell 5.1 Set-Content/Out-File -Encoding UTF8 in desktop and scripts', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/desktop/src/helper.ts',
      [
        'export const ps1 = [',
        "  'Set-Content -Path $out -Value $json -Encoding UTF8',",
        "  'Out-File -FilePath $out -Encoding utf8',",
        '].join("\\n");',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/desktop/src/main.ts',
      'import { ps1 } from "./helper.ts";\nexport { ps1 };\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-ps51-utf8-bom',
    );
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.line)).toEqual([2, 3]);
  });

  it('flags forbidden reader terms and raw book_not_authorized in apps/web/src while ignoring tests and property access (no-forbidden-reader-terms)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/src/components/good-types.ts',
      'export interface GoodProps { book_not_authorized: string; }\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/components/GoodPanel.tsx',
      'import type { GoodProps } from "./good-types.ts";\nexport function GoodPanel(r: GoodProps) { return r.book_not_authorized; }\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/components/GoodPanel.test.ts',
      'export const fixture = "能力表 论证簇 book_not_authorized";\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/App.tsx',
      [
        'import { APP } from "@qiandu/shared";',
        'import type { GoodProps } from "./components/good-types.ts";',
        'import { GoodPanel } from "./components/GoodPanel.tsx";',
        'export function App(r: GoodProps) { return [APP, GoodPanel(r)]; }',
      ].join('\n') + '\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-forbidden-reader-terms',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/web/src/components/BadTerms.tsx',
      [
        'export const a = "能力表";',
        'export const b = "论证簇";',
        'export const c = "book_not_authorized";',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/web/src/App.tsx',
      [
        'import { APP } from "@qiandu/shared";',
        'import { a, b, c } from "./components/BadTerms.tsx";',
        'export function App() { return [APP, a, b, c]; }',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const badTermViolations = result.violations.filter(
      (v) =>
        v.rule === 'no-forbidden-reader-terms' &&
        v.file === 'apps/web/src/components/BadTerms.tsx',
    );
    expect(badTermViolations).toEqual([
      expect.objectContaining({
        line: 1,
        message: expect.stringContaining('能力表'),
      }),
      expect.objectContaining({
        line: 2,
        message: expect.stringContaining('论证簇'),
      }),
      expect.objectContaining({
        line: 3,
        message: expect.stringContaining('book_not_authorized'),
      }),
    ]);
  });

  it('blocks new bare setTimeout sleeps in E2E scripts (including multi-line, missing reason, lib smoke, and legacy budget overflow)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'scripts/e2e-sample.ts',
      [
        'export async function wait() {',
        '  // e2e-sleep-ok: poll interval',
        '  await new Promise((r) => setTimeout(r, 25));',
        '  // e2e-sleep-ok:',
        '  await new Promise((r) => setTimeout(r, 30));',
        '  await new Promise((r) => setTimeout(',
        '    r,',
        '    100,',
        '  ));',
        '}',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'scripts/lib/custom-smoke.ts',
      'export async function smokeWait() { await new Promise((r) => setTimeout(r, 10)); }\n',
    );
    writeFixtureFile(
      root,
      'scripts/e2e-p0-smoke.ts',
      Array.from(
        { length: 7 },
        () => 'await new Promise((r) => setTimeout(r, 10));',
      ).join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-uncommented-e2e-sleep',
    );
    expect(violations).toEqual([
      expect.objectContaining({
        rule: 'no-uncommented-e2e-sleep',
        file: 'scripts/e2e-p0-smoke.ts',
        line: 7,
        message: expect.stringContaining('budget: 6'),
      }),
      expect.objectContaining({
        rule: 'no-uncommented-e2e-sleep',
        file: 'scripts/e2e-sample.ts',
        line: 5,
      }),
      expect.objectContaining({
        rule: 'no-uncommented-e2e-sleep',
        file: 'scripts/lib/custom-smoke.ts',
        line: 1,
      }),
    ]);

    writeFixtureFile(
      root,
      'scripts/e2e-sample.ts',
      [
        'export async function wait() {',
        '  // e2e-sleep-ok: poll interval',
        '  await new Promise((r) => setTimeout(r, 25));',
        '  await new Promise((r) => setTimeout(r, 30)); // e2e-sleep-ok: inline note',
        '}',
      ].join('\n') + '\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) =>
          v.rule === 'no-uncommented-e2e-sleep' &&
          v.file === 'scripts/e2e-sample.ts',
      ),
    ).toEqual([]);
  });

  it('blocks new inline JSX or virtual fixture template strings in apps/web/test while allowing legacy allowlist and typed .tsx fixtures (no-new-inline-jsx-test-fixtures)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'apps/web/test/dialogue-sidebar.test.ts',
      [
        "const fixture = `import { createRoot } from 'react-dom/client'; createRoot(document.body).render(<div />);`;",
        'export const plugin = {',
        "  resolveId(id: string) { if (id === '/fixture.tsx') return '/fixture.tsx'; },",
        '};',
        'void fixture;',
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/web/test/typed-fixture.test.ts',
      [
        'export const html = `<script type="module" src="/test/typed-fixture.tsx"></script>`;',
        'export const fooHtml = `<script type="module" src="/test/foo-fixture.tsx"></script>`;',
      ].join('\n') + '\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-new-inline-jsx-test-fixtures',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/web/test/bad-inline-fixture.test.ts',
      [
        "const fixture = `import { createRoot } from 'react-dom/client'; createRoot(document.body).render(<div />);`;",
        "const id = 'root';",
        "const code = 'console.log(1);';",
        'export const inlineHtml = `<script type="module">console.log(1);</script>`;',
        'export const interpolatedHtml = `<main></main><script type="module">${fixture}</script>`;',
        'export const interpolatedPrefixHtml = `<main id="${id}"></main><script type="module">${code}</script>`;',
        'export const plugin = {',
        "  resolveId(id: string) { if (id === '/fixture.tsx') return '/fixture.tsx'; },",
        '};',
      ].join('\n') + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-new-inline-jsx-test-fixtures',
    );
    expect(violations).toHaveLength(5);
    expect(new Set(violations.map((v) => v.file))).toEqual(
      new Set(['apps/web/test/bad-inline-fixture.test.ts']),
    );
  });

  it('blocks hardcoded current app version literals in app tests while allowing dynamic reads and synthetic versions (no-hardcoded-app-version-in-tests)', () => {
    const root = createCleanFixtureRepo();
    writeFixtureFile(
      root,
      'package.json',
      JSON.stringify(
        { name: 'qiandu', version: '1.2.3', packageManager: 'pnpm@11.7.0' },
        null,
        2,
      ),
    );
    writeFixtureFile(
      root,
      'apps/web/test/good-version.test.ts',
      [
        "const version = '9.8.7';",
        'export const dynamic = `v${version}`;',
        "export const synthetic = '当前版本 v9.8.7';",
        "export const neighborA = '1.2.30';",
        "export const neighborB = 'v1.2.3-beta.1';",
      ].join('\n') + '\n',
    );
    expect(
      runArchitectureGate(root).violations.filter(
        (v) => v.rule === 'no-hardcoded-app-version-in-tests',
      ),
    ).toEqual([]);

    writeFixtureFile(
      root,
      'apps/web/test/bad-version.test.ts',
      [
        "export const exact = '1.2.3';",
        "export const prefixed = 'v1.2.3';",
        "export const banner = '当前版本 v1.2.3';",
      ].join('\n') + '\n',
    );
    writeFixtureFile(
      root,
      'apps/server/src/bad-version.test.ts',
      ['export const templated = (label: string) => `${label} v1.2.3`;'].join(
        '\n',
      ) + '\n',
    );

    const result = runArchitectureGate(root);
    const violations = result.violations.filter(
      (v) => v.rule === 'no-hardcoded-app-version-in-tests',
    );
    expect(violations).toHaveLength(4);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      'apps/server/src/bad-version.test.ts:1',
      'apps/web/test/bad-version.test.ts:1',
      'apps/web/test/bad-version.test.ts:2',
      'apps/web/test/bad-version.test.ts:3',
    ]);
  });

  it('ESLint rule rejects nested setState inside updater callbacks and allows sibling/timer calls', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const eslint = new ESLint({ cwd: repoRoot });
    const filePath = join(
      repoRoot,
      'apps/web/src/components/__eslint_nested_setstate_probe.tsx',
    );

    const [badResult] = await eslint.lintText(
      [
        'export function Bad(setA: (fn: (prev: number) => number) => void, setB: (value: number) => void) {',
        '  setA((prev) => { setB(prev); return prev; });',
        '  setA((prev) => setB(prev) as unknown as number);',
        '  setA(function (prev) { if (prev > 0) { setB(prev); } return prev; });',
        '}',
      ].join('\n') + '\n',
      { filePath },
    );
    const badMatches = (badResult?.messages ?? []).filter(
      (msg) => msg.ruleId === 'no-restricted-syntax',
    );
    expect(badMatches).toHaveLength(3);

    const [goodResult] = await eslint.lintText(
      [
        'export function Good(setA: (value: number | ((prev: number) => number)) => void, setB: (value: number) => void) {',
        '  setA((prev) => prev + 1);',
        '  setB(2);',
        '  setTimeout(() => { setA(1); }, 100);',
        '}',
      ].join('\n') + '\n',
      { filePath },
    );
    const goodMatches = (goodResult?.messages ?? []).filter(
      (msg) => msg.ruleId === 'no-restricted-syntax',
    );
    expect(goodMatches).toEqual([]);
  });

  it('passes cleanly on the actual qiandu repository', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = runArchitectureGate(repoRoot);

    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedFiles).toBeGreaterThan(0);
  }, 30_000);
});
