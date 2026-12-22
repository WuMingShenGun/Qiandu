import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';

const cli = join(import.meta.dirname, 'agent-edit.ts');
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'agent-edit-'));
  return () => rmSync(cwd, { recursive: true, force: true });
});

function cleanGitEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
}

function run(args: string[], input = '', status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: cleanGitEnv(),
  });
  expect(result.status, result.stderr).toBe(status);
  return result;
}

function read(path: string) {
  return readFileSync(join(cwd, path), 'utf8');
}

test('write and inclusive reads preserve whitespace and unterminated lines', () => {
  const raw = '\uFEFF甲\r\n\r\n 乙 \r\n尾';
  run(['write', 'a b'], raw);
  run(['write', 'copy', '--file', 'a b']);
  expect(read('copy')).toBe(raw);
  expect(run(['read', 'copy', '--from', '2', '--to', '3']).stdout).toBe(
    '\r\n 乙 \r\n',
  );
  expect(run(['read', 'copy', '--from', '4']).stdout).toBe('尾');
  run(['read', 'copy', '--from', '2', '--to', '1'], '', 1);
});

test('replace asserts the count before writing and treats both inputs literally', () => {
  const old = '.*\r\n';
  const next = '$&$1\\中文';
  const original = '\uFEFF' + old.repeat(2);
  writeFileSync(join(cwd, 'target'), original);
  writeFileSync(join(cwd, 'old'), old);
  const args = ['replace', 'target', '--old', 'old', '--new', '-'];
  expect(run(args, next, 1).stderr).toContain('found 2');
  run([...args, '--count', '0'], next, 1);
  expect(read('target')).toBe(original);
  run([...args, '--count', '2'], next);
  expect(read('target')).toBe('\uFEFF' + next.repeat(2));
  run(['replace', 'target', '--old', '-', '--new', 'old'], next.repeat(2));
  expect(read('target')).toBe('\uFEFF' + old);
});

test('patch rejects partial changes and diff requires explicit literal paths', () => {
  execFileSync('git', ['init', '-q'], { cwd, env: cleanGitEnv() });
  writeFileSync(join(cwd, 'a[1]'), 'one\n');
  writeFileSync(join(cwd, 'a1'), 'two\n');
  execFileSync('git', ['add', 'a[1]', 'a1'], {
    cwd,
    env: cleanGitEnv(),
  });
  const first = '--- a/a[1]\n+++ b/a[1]\n@@ -1 +1 @@\n-one\n+first\n';
  const second = '--- a/a1\n+++ b/a1\n@@ -1 +1 @@\n-two\n+second\n';
  run(['patch'], first + second.replace('-two', '-missing'), 1);
  expect(read('a[1]')).toBe('one\n');
  run(['patch'], first);
  writeFileSync(join(cwd, 'change.patch'), second);
  run(['patch', '--file', 'change.patch']);
  expect(read('a1')).toBe('second\n');
  expect(run(['diff'], '', 1).stdout).toBe('');
  const diff = run(['diff', 'a[1]']).stdout;
  expect(diff).toContain('+first');
  expect(diff).not.toContain('+second');
});
