import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runFlow } from './lib/flow.ts';

const roots: string[] = [];
const flowScript = resolve(import.meta.dirname, 'flow.ts');
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function runFlowProcess(repo: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolveProcess, rejectProcess) => {
      const env: NodeJS.ProcessEnv = {};
      for (const [name, value] of Object.entries(process.env))
        if (value !== undefined) env[name] = value;
      const child = spawn(process.execPath, [flowScript, ...args], {
        cwd: repo,
        env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk;
      });
      child.once('error', rejectProcess);
      child.once('close', (code) => resolveProcess({ code, stdout, stderr }));
    },
  );
}

async function waitForFile(path: string) {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), {
    timeout: 5000,
    interval: 25,
  });
}

function fixture(options: { perTicket?: boolean } = {}) {
  const perTicket = options.perTicket === true;
  for (const key of [
    'GIT_INDEX_FILE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_PREFIX',
  ])
    vi.stubEnv(key, undefined);
  const root = mkdtempSync(join(tmpdir(), 'qiandu-flow-'));
  roots.push(root);
  const repo = join(root, 'integration');
  const tree = join(root, 'child');
  const feature = join(repo, '.scratch', 'sample');
  mkdirSync(join(feature, 'issues'), { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(repo, 'init', '-b', 'integration');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.org');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  writeFileSync(join(repo, '.gitignore'), '.scratch/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'worktree', 'add', '-b', 'delivery', tree);
  writeFileSync(join(feature, 'spec.md'), 'sample');
  for (const [id, blocker] of [
    ['01', 'None'],
    ['02', '01: Sample'],
  ] as const) {
    writeFileSync(
      join(feature, 'issues', `${id}-sample.md`),
      `# Sample\n**Blocked by:** ${blocker}\n**Status:** ready-for-agent\n`,
    );
  }
  const cli = join(root, 'mock-orca');
  const skill = join(root, 'review.md');
  writeFileSync(skill, 'On top of whatever test baseline\n### 4. Dispatch');
  vi.stubEnv('QIANDU_REVIEW_SKILL', skill);
  vi.stubEnv('ORCA_CLI_COMMAND', cli);
  vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
  writeFileSync(
    join(root, 'pnpm'),
    `#!/bin/sh
test "$1" = check:full || exit 0
test -f .scratch/fail && exit 1
if test -f .scratch/pause; then
  touch .scratch/paused
  while test ! -f .scratch/resume; do sleep 0.02; done
fi
`,
    { mode: 0o700 },
  );
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const args=process.argv.slice(2);
const value=flag=>args[args.indexOf(flag)+1];
if(args[0]!=='orchestration'||value('--environment')!=='local'||!args.includes('--json'))process.exit(2);
const runId='run_demo';
const command=args[1];
let result;
if(command==='task-create'){
  result={taskId:'task_'+value('--spec-file').split('/').at(-1)};
}else if(command==='worker-start'){
  const expectedModel=process.env.EXPECT_MODEL||'test';
  const expectedEffort=process.env.EXPECT_EFFORT||'high';
  const expectedAgent=process.env.EXPECT_AGENT||'codex';
  if(value('--agent')!==expectedAgent || value('--model')!==expectedModel || value('--effort')!==expectedEffort)process.exit(3);
  const taskId=value('--task');
  if(process.env.FAIL_SECOND && taskId==='task_02-r1-dispatch.md') {console.log('unknown outcome');process.exit(1);}
  const placement=value('--worktree');
  let workspacePath=${JSON.stringify(tree)};
  if(placement==='current') workspacePath=${perTicket ? JSON.stringify(repo) : 'process.cwd()'};
  else if(placement.startsWith('path:')) workspacePath=placement.slice(5);
  else if(${perTicket} && placement==='new-child') {
    const name=value('--name');
    workspacePath=${JSON.stringify(root)}+'/'+name;
    require('node:child_process').execFileSync('git',['worktree','add','-b',name,workspacePath,value('--base-branch')],{cwd:${JSON.stringify(repo)},stdio:'ignore'});
  }
  result={taskId,dispatchId:'ctx_'+taskId,runId,state:'ready',workspace:'repo::'+workspacePath};
}else if(command==='worker-show'){
  const dispatchId=value('--dispatch');
  result={dispatchId,taskId:dispatchId.slice(4),runId,state:'succeeded'};
}else if(command==='worker-release')result={state:'released'};
else process.exit(4);
console.log(JSON.stringify({ok:true,result}));`,
    { mode: 0o700 },
  );
  const run = (...args: string[]) => runFlow(repo, ['sample', ...args]);
  const commit = (content: string) => {
    writeFileSync(join(tree, 'change.txt'), content);
    git(tree, 'add', 'change.txt');
    git(tree, 'commit', '-m', 'delivery');
    return git(tree, 'rev-parse', 'HEAD');
  };
  const init = async () => {
    await run('init', 'run_demo', 'sample', 'codex', 'test', 'high');
    for (const name of ['01', '02', '01-fix'])
      writeFileSync(join(feature, 'briefs', name + '.md'), 'Implement');
  };
  const report = (label: string, axis: string) =>
    join(feature, 'reviews', `${label}-${axis}.md`);
  return { root, repo, tree, feature, git, run, commit, init, report };
}

it('pins delivery, rejects stale evidence and resumes only the recorded failed integration check', async () => {
  const { repo, tree, feature, git, run, commit, init, report } = fixture();
  await init();
  await expect(run('dispatch', '02')).rejects.toThrow('Blocked by 01');
  await run('dispatch', '01');
  await expect(run('dispatch', '01')).rejects.toThrow('Fix requires');
  const tip = commit('review this');
  writeFileSync(join(feature, 'briefs/01.md'), 'Changed after dispatch');
  const dirty = join(tree, 'untracked');
  writeFileSync(dirty, 'unreviewed');
  await expect(run('accept', '01', tip)).rejects.toThrow('Dirty');
  rmSync(dirty);
  await expect(
    run('accept', '01', git(repo, 'rev-parse', 'HEAD')),
  ).rejects.toThrow('HEAD changed');
  await run('accept', '01', tip);
  expect(readFileSync(join(feature, 'reviews/01-r1.diff'), 'utf8')).toContain(
    '+review this',
  );
  await run('review', '01');
  expect(
    readFileSync(join(feature, 'briefs/01-r1-dispatch.md'), 'utf8'),
  ).toContain('docs/agents/README.md');
  const review = readFileSync(
    join(feature, 'briefs/01-r1-review-spec.md'),
    'utf8',
  );
  expect(review).toContain(join(feature, 'briefs/01-r1-dispatch.md'));
  expect(review).toContain(`Run pnpm check:review in ${tree}`);
  expect(review).toContain('docs/agents/README.md');
  await expect(run('review', '01')).rejects.toThrow('already started');
  for (const axis of ['spec', 'standards']) {
    writeFileSync(report('01-r1', axis), 'Evidence');
    await run('record', '01', axis, 'pass');
  }
  const spec = report('01-r1', 'spec');
  writeFileSync(spec, 'Different');
  await expect(run('integrate', '01')).rejects.toThrow('changed spec');
  writeFileSync(spec, 'Evidence');
  expect(await run('integrate', '01')).toMatchObject({ ready: tip });
  expect(git(repo, 'rev-parse', 'HEAD')).not.toBe(tip);
  const fail = join(repo, '.scratch', 'fail');
  writeFileSync(fail, '');
  await expect(run('integrate', '01', '--merge')).rejects.toThrow();
  expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(tip);
  await expect(run('integrate', '02', '--merge')).rejects.toThrow(
    'Pending verification for 01',
  );
  await expect(run('dispatch', '02')).rejects.toThrow('Blocked by 01');
  rmSync(fail);
  expect(await run('integrate', '01', '--merge')).toMatchObject({
    verified: true,
  });
  await expect(run('integrate', '01', '--merge')).rejects.toThrow(
    'Already integrated',
  );
  await run('dispatch', '02');
}, 15000);

it('validates every dependency before starting a batch and preserves partial receipts', async () => {
  const { feature, run, init } = fixture();
  await init();
  await expect(run('dispatch', '01,02')).rejects.toThrow('Blocked by 01');
  expect((await run('status')).tickets).toEqual({});
  writeFileSync(
    join(feature, 'issues/02-sample.md'),
    '**Blocked by:** None\n**Status:** ready-for-agent\n',
  );
  vi.stubEnv('FAIL_SECOND', '1');
  await expect(run('dispatch', '01,02')).rejects.toThrow('unknown outcome');
  const { tickets } = await run('status');
  expect(tickets['01'][0].worker.dispatchId).toBeTruthy();
  expect(tickets['02'][0].worker).toMatchObject({
    taskId: 'task_02-r1-dispatch.md',
    failure: expect.stringContaining('unknown outcome'),
  });
  await expect(run('dispatch', '02')).rejects.toThrow('Fix requires');
});

it('waits for both verdicts, limits fix reviews to the increment and checks delivery drift', async () => {
  const { run, commit, init, report, feature } = fixture();
  await init();
  await run('dispatch', '01');
  const base = commit('first');
  await run('accept', '01', base);
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'must fix');
  await run('record', '01', 'spec', 'block');
  await expect(run('dispatch', '01', '01-fix')).rejects.toThrow('Fix requires');
  writeFileSync(report('01-r1', 'standards'), 'pass');
  await run('record', '01', 'standards', 'pass');
  await expect(run('integrate', '01', '--merge')).rejects.toThrow(
    'spec approval',
  );
  await run('dispatch', '01', '01-fix');
  const tip = commit('second');
  expect(await run('accept', '01', tip)).toMatchObject({ base, tip });
  const dispatched = join(feature, 'briefs/01-r2-dispatch.md');
  const saved = readFileSync(dispatched);
  writeFileSync(dispatched, 'unreviewed replacement');
  await expect(run('review', '01')).rejects.toThrow('Changed dispatch brief');
  writeFileSync(dispatched, saved);
  expect(readFileSync(join(feature, 'reviews/01-r2.diff'), 'utf8')).toContain(
    '-first',
  );
  commit('third');
  await expect(run('review', '01')).rejects.toThrow('HEAD changed');
  expect(existsSync(join(feature, '.flow-lock'))).toBe(false);
}, 15000);

it('accepts Chinese blocker syntax and discovers Antigravity code-review skill fallback', async () => {
  const { feature, run, commit, init } = fixture();
  writeFileSync(
    join(feature, 'issues/01-sample.md'),
    '# Sample 01\n**Blocked by:** 无\n**Status:** ready-for-agent\n',
  );
  writeFileSync(
    join(feature, 'issues/02-sample.md'),
    '# Sample 02\n**Blocked by:** 01（第二批验收完成后开始）\n**Status:** ready-for-agent\n',
  );
  await init();
  await expect(run('dispatch', '02')).rejects.toThrow('Blocked by 01');
  await run('dispatch', '01');
  const tip = commit('chinese blockers');
  await run('accept', '01', tip);

  const fakeHome = mkdtempSync(join(tmpdir(), 'qiandu-flow-home-'));
  roots.push(fakeHome);
  const fallbackSkill = join(
    fakeHome,
    '.gemini/config/skills/code-review/SKILL.md',
  );
  mkdirSync(join(fakeHome, '.gemini/config/skills/code-review'), {
    recursive: true,
  });
  writeFileSync(
    fallbackSkill,
    'On top of whatever fallback baseline\n### 4. Dispatch',
  );
  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('QIANDU_REVIEW_SKILL', '');

  await run('review', '01');
  const standardsBrief = readFileSync(
    join(feature, 'briefs/01-r1-review-standards.md'),
    'utf8',
  );
  expect(standardsBrief).toContain('fallback baseline');
});

it('accepts parenthetical prose after None and 无 in Blocked by', async () => {
  const english = fixture();
  writeFileSync(
    join(english.feature, 'issues/01-sample.md'),
    '# Sample\n**Blocked by:** None (can start immediately)\n**Status:** ready-for-agent\n',
  );
  await english.init();
  await english.run('dispatch', '01');
  expect((await english.run('status')).tickets['01']).toHaveLength(1);

  const chinese = fixture();
  writeFileSync(
    join(chinese.feature, 'issues/01-sample.md'),
    '# Sample\n**Blocked by:** 无（可立即开始）\n**Status:** ready-for-agent\n',
  );
  await chinese.init();
  await chinese.run('dispatch', '01');
  expect((await chinese.run('status')).tickets['01']).toHaveLength(1);
});

it('resolves a real integration merge conflict through a fresh reviewed round', async () => {
  const { repo, tree, feature, git, run, commit, init, report } = fixture();
  await init();
  await run('dispatch', '01');
  const childTip = commit('child side');
  await run('accept', '01', childTip);
  await expect(run('resolve-conflict', '01')).rejects.toThrow(
    'No review dispatched',
  );
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'Evidence');
  writeFileSync(report('01-r1', 'standards'), 'Evidence');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  await expect(run('resolve-conflict', '01')).rejects.toThrow(
    'No merge conflict with integration',
  );

  writeFileSync(join(repo, 'change.txt'), 'integration side\n');
  git(repo, 'add', 'change.txt');
  git(repo, 'commit', '-m', 'integration change');
  const integrationHead = git(repo, 'rev-parse', 'HEAD');

  const round = await run('resolve-conflict', '01', '01-conflict');
  expect(round).toMatchObject({ label: '01-r2', base: childTip });
  const dispatchText = readFileSync(
    join(feature, 'briefs/01-r2-dispatch.md'),
    'utf8',
  );
  expect(dispatchText).toContain(integrationHead);
  expect(dispatchText).toContain('Merge integration branch integration at');
  expect(dispatchText).toContain('pnpm check:worker');
  expect(dispatchText).toContain('docs/agents/README.md');
  const conflictBrief = join(feature, 'briefs/01-conflict.md');
  expect(readFileSync(conflictBrief, 'utf8')).toContain(integrationHead);
  const { tickets } = await run('status');
  expect(tickets['01']).toHaveLength(2);
  expect(tickets['01'][1]).toMatchObject({
    label: '01-r2',
    base: childTip,
    brief: conflictBrief,
  });
  expect(tickets['01'][1].worker.workspace).toContain(tree);

  let mergeFailed = false;
  try {
    git(tree, 'merge', integrationHead);
  } catch {
    mergeFailed = true;
  }
  expect(mergeFailed).toBe(true);
  writeFileSync(join(tree, 'change.txt'), 'resolved both\n');
  git(tree, 'add', 'change.txt');
  git(tree, 'commit', '-m', 'resolve conflict');
  const mergeTip = git(tree, 'rev-parse', 'HEAD');
  expect(git(tree, 'rev-parse', 'HEAD^1')).toBe(childTip);
  expect(git(tree, 'rev-parse', 'HEAD^2')).toBe(integrationHead);

  expect(await run('accept', '01', mergeTip)).toMatchObject({
    base: childTip,
    tip: mergeTip,
  });
  expect(readFileSync(join(feature, 'reviews/01-r2.diff'), 'utf8')).toContain(
    '+resolved both',
  );

  await run('review', '01');
  expect(
    readFileSync(join(feature, 'briefs/01-r2-review-spec.md'), 'utf8'),
  ).toContain('docs/agents/README.md');
  writeFileSync(report('01-r2', 'spec'), 'Evidence');
  writeFileSync(report('01-r2', 'standards'), 'Evidence');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  expect(await run('integrate', '01')).toMatchObject({ ready: mergeTip });
  expect(await run('integrate', '01', '--merge')).toMatchObject({
    verified: true,
  });
}, 20000);

it('releases the flow lock during check:full so concurrent sibling updates survive integration verification', async () => {
  const { repo, feature, git, run, commit, init, report } = fixture();
  await init();
  await run('dispatch', '01');
  const tip = commit('ticket 01');
  await run('accept', '01', tip);
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'Evidence');
  writeFileSync(report('01-r1', 'standards'), 'Evidence');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  writeFileSync(
    join(feature, 'issues/02-sample.md'),
    '# Sample\n**Blocked by:** None\n**Status:** ready-for-agent\n',
  );
  writeFileSync(join(repo, '.scratch', 'pause'), '');
  const pending = runFlowProcess(repo, [
    'sample',
    'integrate',
    '01',
    '--merge',
  ]);
  try {
    await waitForFile(join(repo, '.scratch', 'paused'));
    expect(existsSync(join(feature, '.flow-lock'))).toBe(false);
    expect(existsSync(join(feature, '.integrate-lock'))).toBe(true);
    await run('dispatch', '02');
  } finally {
    writeFileSync(join(repo, '.scratch', 'resume'), '');
  }
  const result = await pending;
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ verified: true });
  const { tickets } = await run('status');
  expect(tickets['02']).toHaveLength(1);
  expect(tickets['01'][0]).toMatchObject({ verified: true });
  expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(tip);
  expect(existsSync(join(feature, '.flow-lock'))).toBe(false);
  expect(existsSync(join(feature, '.integrate-lock'))).toBe(false);
}, 20000);

it('serializes concurrent integrate calls through the integration lock', async () => {
  const { repo, feature, run, commit, init, report } = fixture();
  await init();
  await run('dispatch', '01');
  const tip = commit('ticket 01');
  await run('accept', '01', tip);
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'Evidence');
  writeFileSync(report('01-r1', 'standards'), 'Evidence');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  writeFileSync(join(repo, '.scratch', 'pause'), '');
  const pending = runFlowProcess(repo, [
    'sample',
    'integrate',
    '01',
    '--merge',
  ]);
  try {
    await waitForFile(join(repo, '.scratch', 'paused'));
    expect(existsSync(join(feature, '.integrate-lock'))).toBe(true);
    await expect(run('integrate', '01', '--merge')).rejects.toThrow();
  } finally {
    writeFileSync(join(repo, '.scratch', 'resume'), '');
  }
  const result = await pending;
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ verified: true });
  expect(existsSync(join(feature, '.flow-lock'))).toBe(false);
  expect(existsSync(join(feature, '.integrate-lock'))).toBe(false);
}, 20000);

it('cleans up recorded child worktrees, merged branches and archives after verified rounds', async () => {
  const { root, repo, feature, git, run, init, report } = fixture({
    perTicket: true,
  });
  await init();
  writeFileSync(
    join(feature, 'issues/02-sample.md'),
    '# Sample\n**Blocked by:** None\n**Status:** ready-for-agent\n',
  );
  await run('dispatch', '01');
  await run('dispatch', '02');
  for (const [id, file] of [
    ['01', 'one.txt'],
    ['02', 'two.txt'],
  ] as const) {
    const path = join(root, `sample-${id}`);
    writeFileSync(join(path, file), id);
    git(path, 'add', file);
    git(path, 'commit', '-m', `ticket ${id}`);
  }
  for (const id of ['01', '02'] as const) {
    const tip = git(join(root, `sample-${id}`), 'rev-parse', 'HEAD');
    await run('accept', id, tip);
    await run('review', id);
    writeFileSync(report(`${id}-r1`, 'spec'), 'Evidence');
    writeFileSync(report(`${id}-r1`, 'standards'), 'Evidence');
    await run('record', id, 'spec', 'pass');
    await run('record', id, 'standards', 'pass');
    expect(await run('integrate', id, '--merge')).toMatchObject({
      verified: true,
    });
  }
  const unrelated = join(root, 'unrelated');
  const unrecorded = join(root, 'sample-unrecorded');
  git(repo, 'worktree', 'add', '-b', 'unrelated', unrelated);
  git(repo, 'worktree', 'add', '-b', 'sample-unrecorded', unrecorded);
  const summary = await run('cleanup');
  expect(summary).toEqual({
    archived: true,
    removedWorktrees: [join(root, 'sample-01'), join(root, 'sample-02')],
    deletedBranches: ['sample-01', 'sample-02'],
  });
  expect(existsSync(join(root, 'sample-01'))).toBe(false);
  expect(existsSync(join(root, 'sample-02'))).toBe(false);
  expect(git(repo, 'branch', '--list', 'sample-01')).toBe('');
  expect(git(repo, 'branch', '--list', 'sample-02')).toBe('');
  expect(existsSync(join(repo, '.git'))).toBe(true);
  expect(existsSync(unrelated)).toBe(true);
  expect(existsSync(unrecorded)).toBe(true);
  expect(git(unrelated, 'rev-parse', '--show-toplevel')).toBe(unrelated);
  expect(git(repo, 'branch', '--show-current')).toBe('integration');
  expect((await run('status')).archived).toBe(true);
  await expect(run('dispatch', '01')).rejects.toThrow(
    'Archived run is read-only',
  );
  await expect(run('cleanup')).rejects.toThrow('Archived run is read-only');
}, 20000);

it('refuses cleanup while workers or reviewers are unreleased', async () => {
  const { root, run, git, init } = fixture({ perTicket: true });
  await init();
  await run('dispatch', '01');
  const worktree = join(root, 'sample-01');
  await expect(run('cleanup')).rejects.toThrow('Unreleased worker for 01');
  expect(existsSync(worktree)).toBe(true);
  writeFileSync(join(worktree, 'change.txt'), 'change');
  git(worktree, 'add', 'change.txt');
  git(worktree, 'commit', '-m', 'delivery');
  await run('accept', '01', git(worktree, 'rev-parse', 'HEAD'));
  await run('review', '01');
  await expect(run('cleanup')).rejects.toThrow('Unreleased standards');
  expect(existsSync(worktree)).toBe(true);
  expect((await run('status')).archived).toBeUndefined();
}, 15000);

it('refuses cleanup while a merged integration is unverified', async () => {
  const { repo, root, run, git, init, report } = fixture({ perTicket: true });
  await init();
  await run('dispatch', '01');
  const worktree = join(root, 'sample-01');
  writeFileSync(join(worktree, 'change.txt'), 'change');
  git(worktree, 'add', 'change.txt');
  git(worktree, 'commit', '-m', 'delivery');
  await run('accept', '01', git(worktree, 'rev-parse', 'HEAD'));
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'Evidence');
  writeFileSync(report('01-r1', 'standards'), 'Evidence');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  writeFileSync(join(repo, '.scratch', 'fail'), '');
  await expect(run('integrate', '01', '--merge')).rejects.toThrow();
  await expect(run('cleanup')).rejects.toThrow('Pending verification for 01');
  expect(existsSync(worktree)).toBe(true);
  expect((await run('status')).archived).toBeUndefined();
}, 15000);

it('dispatches, resolves conflicts and integrates a final-fix delivery without issue files', async () => {
  const { root, repo, feature, git, run, init, report } = fixture({
    perTicket: true,
  });
  await init();
  writeFileSync(join(feature, 'briefs/final-fix-brief.md'), 'Final fix work');
  const integrationBase = git(repo, 'rev-parse', 'HEAD');
  const [round] = await run('final-fix', 'final-fix-brief');
  expect(round).toMatchObject({ label: 'final-fix-r1', base: integrationBase });
  const worktree = join(root, 'sample-final-fix');
  expect(round.worker.workspace).toContain(worktree);
  expect(git(worktree, 'branch', '--show-current')).toBe('sample-final-fix');
  const dispatched = readFileSync(
    join(feature, 'briefs/final-fix-r1-dispatch.md'),
    'utf8',
  );
  expect(dispatched).toContain('Final fix work');
  expect(dispatched).toContain(join(feature, 'spec.md'));
  expect(dispatched).not.toContain('issues/');
  writeFileSync(join(worktree, 'final.txt'), 'final fix\n');
  git(worktree, 'add', 'final.txt');
  git(worktree, 'commit', '-m', 'final fix');
  const tip = git(worktree, 'rev-parse', 'HEAD');
  await expect(run('accept', 'final-fix', tip)).resolves.toMatchObject({ tip });
  expect(
    readFileSync(join(feature, 'reviews/final-fix-r1.diff'), 'utf8'),
  ).toContain('+final fix');
  await run('review', 'final-fix');
  const reviewBrief = readFileSync(
    join(feature, 'briefs/final-fix-r1-review-spec.md'),
    'utf8',
  );
  expect(reviewBrief).toContain(join(feature, 'spec.md'));
  expect(reviewBrief).not.toContain('undefined');
  writeFileSync(report('final-fix-r1', 'spec'), 'Evidence');
  writeFileSync(report('final-fix-r1', 'standards'), 'Evidence');
  await run('record', 'final-fix', 'spec', 'pass');
  await run('record', 'final-fix', 'standards', 'pass');

  writeFileSync(join(repo, 'final.txt'), 'integration side\n');
  git(repo, 'add', 'final.txt');
  git(repo, 'commit', '-m', 'integration change');
  const integrationHead = git(repo, 'rev-parse', 'HEAD');
  const conflict = await run('resolve-conflict', 'final-fix');
  expect(conflict).toMatchObject({ label: 'final-fix-r2', base: tip });
  const conflictDispatch = readFileSync(
    join(feature, 'briefs/final-fix-r2-dispatch.md'),
    'utf8',
  );
  expect(conflictDispatch).toContain(integrationHead);
  expect(conflictDispatch).toContain(join(feature, 'spec.md'));
  expect(conflictDispatch).not.toContain('issues/');
  expect(conflict.worker.workspace).toContain(worktree);
  let mergeFailed = false;
  try {
    git(worktree, 'merge', integrationHead);
  } catch {
    mergeFailed = true;
  }
  expect(mergeFailed).toBe(true);
  writeFileSync(join(worktree, 'final.txt'), 'resolved\n');
  git(worktree, 'add', 'final.txt');
  git(worktree, 'commit', '-m', 'resolve conflict');
  const mergeTip = git(worktree, 'rev-parse', 'HEAD');
  expect(git(worktree, 'rev-parse', 'HEAD^2')).toBe(integrationHead);
  await expect(run('accept', 'final-fix', mergeTip)).resolves.toMatchObject({
    base: tip,
    tip: mergeTip,
  });
  await run('review', 'final-fix');
  writeFileSync(report('final-fix-r2', 'spec'), 'Evidence');
  writeFileSync(report('final-fix-r2', 'standards'), 'Evidence');
  await run('record', 'final-fix', 'spec', 'pass');
  await run('record', 'final-fix', 'standards', 'pass');
  expect(await run('integrate', 'final-fix')).toMatchObject({
    ready: mergeTip,
    branch: 'integration',
  });
  expect(await run('integrate', 'final-fix', '--merge')).toMatchObject({
    verified: true,
  });
  expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(mergeTip);
  for (const issue of ['01-sample.md', '02-sample.md'])
    expect(readFileSync(join(feature, 'issues', issue), 'utf8')).toContain(
      '**Status:** ready-for-agent',
    );
  const { tickets } = await run('status');
  expect(tickets['final-fix']).toHaveLength(2);
  expect(tickets['final-fix'][1].verified).toBe(true);
}, 20000);

it('supports per-ticket --agent/--model/--effort overrides and persists model provenance per round', async () => {
  const { run, init } = fixture();
  await init();
  vi.stubEnv('EXPECT_AGENT', 'claude');
  vi.stubEnv('EXPECT_MODEL', 'auto/claude-opus-5-5[1m]');
  vi.stubEnv('EXPECT_EFFORT', 'max');
  const [round] = await run(
    'dispatch',
    '01',
    '--agent',
    'claude',
    '--model',
    'auto/claude-opus-5-5[1m]',
    '--effort',
    'max',
  );
  expect(round.worker).toMatchObject({
    agent: 'claude',
    model: 'auto/claude-opus-5-5[1m]',
    effort: 'max',
  });
  const state = await run('status');
  // Global defaults remain untouched while the round records the exact override.
  expect(state).toMatchObject({
    agent: 'codex',
    model: 'test',
    effort: 'high',
  });
  expect(state.tickets['01'][0].worker).toMatchObject({
    agent: 'claude',
    model: 'auto/claude-opus-5-5[1m]',
    effort: 'max',
  });
  await expect(
    run('integrate', '01', '--model', 'auto/claude-opus-5-5[1m]'),
  ).rejects.toThrow('Worker overrides');
});

it('rolls back an unverified integration merge and reopens the ticket for a reviewed fix round', async () => {
  const { repo, feature, git, run, commit, init, report } = fixture();
  await init();
  const baseHead = git(repo, 'rev-parse', 'HEAD');
  await run('dispatch', '01');
  const tip1 = commit('first attempt');
  await run('accept', '01', tip1);
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'pass');
  writeFileSync(report('01-r1', 'standards'), 'pass');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');

  const fail = join(repo, '.scratch', 'fail');
  writeFileSync(fail, '');
  await expect(run('integrate', '01', '--merge')).rejects.toThrow();
  const failedMerge = git(repo, 'rev-parse', 'HEAD');
  expect(failedMerge).not.toBe(baseHead);

  const rolled = await run('rollback', '01');
  expect(rolled).toEqual({
    rolledBack: failedMerge,
    restoredHead: baseHead,
    label: '01-r1',
  });
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseHead);
  expect(existsSync(join(feature, '.integrate-lock'))).toBe(false);

  // Original review verdicts remain honest and a new fix round can be dispatched immediately.
  const afterRollback = await run('status');
  expect(afterRollback.tickets['01'][0].merged).toBeUndefined();
  expect(afterRollback.tickets['01'][0].rolledBack).toBe(failedMerge);
  expect(afterRollback.tickets['01'][0].reviews.spec.verdict).toBe('pass');

  await run('dispatch', '01', '01-fix');
  const tip2 = commit('fixed attempt');
  await run('accept', '01', tip2);
  await run('review', '01');
  writeFileSync(report('01-r2', 'spec'), 'pass');
  writeFileSync(report('01-r2', 'standards'), 'pass');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  rmSync(fail);
  expect(await run('integrate', '01', '--merge')).toMatchObject({
    verified: true,
  });
}, 20000);

it('runs frozen install with stripped QIANDU env before check:full only when lockfile or manifest changes', async () => {
  const { root, repo, git, run, init, report } = fixture({ perTicket: true });
  const pnpmLog = join(repo, '.scratch', 'pnpm-calls.log');
  writeFileSync(
    join(root, 'pnpm'),
    `#!/bin/sh
echo "args=$* HUSKY=$HUSKY ELECTRON_SKIP_BINARY_DOWNLOAD=$ELECTRON_SKIP_BINARY_DOWNLOAD QIANDU_TEST_SECRET=$QIANDU_TEST_SECRET" >> ${JSON.stringify(pnpmLog)}
exit 0
`,
    { mode: 0o700 },
  );
  vi.stubEnv('QIANDU_TEST_SECRET', 'should-be-stripped');
  await init();

  // Ticket 01: normal source change (no lockfile/manifest change) -> skips install.
  await run('dispatch', '01');
  const tree01 = join(root, 'sample-01');
  writeFileSync(join(tree01, 'change.txt'), 'plain change');
  git(tree01, 'add', 'change.txt');
  git(tree01, 'commit', '-m', 'plain change');
  await run('accept', '01', git(tree01, 'rev-parse', 'HEAD'));
  await run('review', '01');
  writeFileSync(report('01-r1', 'spec'), 'pass');
  writeFileSync(report('01-r1', 'standards'), 'pass');
  await run('record', '01', 'spec', 'pass');
  await run('record', '01', 'standards', 'pass');
  expect(await run('integrate', '01', '--merge')).toMatchObject({
    verified: true,
  });
  const firstCalls = readFileSync(pnpmLog, 'utf8').trim().split('\n');
  expect(firstCalls).toHaveLength(1);
  expect(firstCalls[0]).toContain('args=check:full ');

  // Ticket 02: pnpm-lock.yaml changes -> runs frozen install with HUSKY=0 and ELECTRON_SKIP_BINARY_DOWNLOAD=1.
  writeFileSync(pnpmLog, '');
  await run('dispatch', '02');
  const tree02 = join(root, 'sample-02');
  writeFileSync(join(tree02, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(tree02, 'add', 'pnpm-lock.yaml');
  git(tree02, 'commit', '-m', 'lockfile update');
  await run('accept', '02', git(tree02, 'rev-parse', 'HEAD'));
  await run('review', '02');
  writeFileSync(report('02-r1', 'spec'), 'pass');
  writeFileSync(report('02-r1', 'standards'), 'pass');
  await run('record', '02', 'spec', 'pass');
  await run('record', '02', 'standards', 'pass');
  expect(await run('integrate', '02', '--merge')).toMatchObject({
    verified: true,
  });
  const secondCalls = readFileSync(pnpmLog, 'utf8').trim().split('\n');
  expect(secondCalls).toHaveLength(2);
  expect(secondCalls[0]).toBe(
    'args=install --frozen-lockfile --prefer-offline HUSKY=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1 QIANDU_TEST_SECRET=',
  );
  expect(secondCalls[1]).toContain('args=check:full ');
}, 20000);
