import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { stripQianduEnv } from './child-env.ts';

const FINAL_FIX = 'final-fix';
const axes = ['standards', 'spec'] as const;
type Axis = (typeof axes)[number];
type Verdict = 'pass' | 'block';
interface Receipt {
  taskId?: string;
  dispatchId?: string;
  workspace?: string;
  agent?: string;
  model?: string;
  effort?: string;
  released?: boolean;
  failure?: string;
}
interface Review extends Receipt {
  verdict?: Verdict;
  reportHash?: string;
}
interface Round {
  label: string;
  brief: string;
  dispatchHash: string;
  base: string;
  worker: Receipt;
  tip?: string;
  diffHash?: string;
  reviews?: Record<Axis, Review>;
  merged?: string;
  rolledBack?: string;
  verified?: boolean;
}
interface WorkerOverrides {
  agent?: string;
  model?: string;
  effort?: string;
}
interface State {
  archived?: boolean;
  run: string;
  integration: string;
  prefix: string;
  agent: string;
  model?: string;
  effort?: string;
  tickets: Record<string, Round[]>;
}

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const read = (path: string) => readFileSync(path, 'utf8');
const hash = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const clean = (cwd: string) =>
  check(
    !git(cwd, 'status', '--porcelain', '--untracked-files=all'),
    `Dirty worktree: ${cwd}`,
  );
const sha = (cwd: string) => git(cwd, 'rev-parse', 'HEAD');
const branch = (cwd: string) => git(cwd, 'branch', '--show-current');
const validName = (name: string) => /^[a-z0-9][a-z0-9_-]*$/i.test(name);

async function orca(...args: string[]) {
  const binary =
    process.env.ORCA_CLI_COMMAND ||
    (process.env.ORCA_DEV_REPO_ROOT
      ? 'orca-dev'
      : process.platform === 'linux'
        ? 'orca-ide'
        : 'orca');
  const { stdout } = await promisify(execFile)(
    binary,
    ['orchestration', ...args, '--environment', 'local', '--json'],
    {
      env: stripQianduEnv(),
    },
  ).catch((error: Error & { stdout?: string; stderr?: string }) => {
    throw new Error(
      [error.stdout, error.stderr].filter(Boolean).join('\n') || error.message,
    );
  });
  const response = JSON.parse(stdout);
  check(response.ok && response.result, stdout);
  return response.result;
}

function issue(root: string, id: string) {
  check(/^\d{2,}$/.test(id), `Invalid ticket ${id}`);
  const matches = readdirSync(join(root, 'issues')).filter(
    (file) => file.startsWith(`${id}-`) && file.endsWith('.md'),
  );
  check(matches.length === 1, `Expected one issue for ${id}`);
  return join(root, 'issues', matches[0]!);
}

function checkBlockers(root: string, ticket: string, state: State) {
  const content = read(issue(root, ticket));
  check(
    /^\*\*Status:\*\* ready-for-agent\s*$/m.test(content),
    `Ticket ${ticket} is not ready-for-agent`,
  );
  const line = /^\*\*Blocked by:\*\*[ \t]*(.*)$/m.exec(content)?.[1]?.trim();
  check(line, 'Missing Blocked by line');
  if (/^(?:none|—|无)(?:\s*[（(][^）)]*[）)])?$/i.test(line)) return;
  const dependencies = line
    .split(/[,，](?=\s*\d{2,}\s*(?:[:：,，(（]|$))/)
    .map((item) => /^\s*(\d{2,})(?=\s*(?:[:：(（]|$))/.exec(item)?.[1]);
  for (const dependency of dependencies) {
    check(dependency, `Unrecognized dependency list: ${line}`);
    const prior = state.tickets[dependency]?.at(-1);
    check(
      prior
        ? prior.verified
        : /^\*\*Status:\*\* done\b/m.test(read(issue(root, dependency))),
      `Blocked by ${dependency}`,
    );
  }
}

function snapshot(root: string, tree: string, round: Round) {
  clean(tree);
  check(round.tip && sha(tree) === round.tip, 'Delivery HEAD changed');
  check(
    branch(tree) && branch(tree) !== branch(root),
    'Expected a separate delivery branch',
  );
  git(root, 'merge-base', '--is-ancestor', round.base, round.tip);
  git(root, 'diff', '--check', round.base, round.tip);
  const diff = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['diff', '--binary', '--no-ext-diff', ...args], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
    });
  const patch = diff(root, round.base, round.tip);
  check(
    patch.length && patch.equals(diff(tree, '--merge-base', round.base)),
    'Empty or mismatched delivery',
  );
  return patch;
}

function reviewSkillPath() {
  if (process.env.QIANDU_REVIEW_SKILL) return process.env.QIANDU_REVIEW_SKILL;
  const candidates = [
    join(homedir(), '.codex/skills/code-review/SKILL.md'),
    join(homedir(), '.gemini/config/skills/code-review/SKILL.md'),
    join(homedir(), '.claude/skills/code-review/SKILL.md'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  check(
    found,
    `Missing code-review SKILL.md (set QIANDU_REVIEW_SKILL or install under ${candidates.join(', ')})`,
  );
  return found;
}

function reviewBaseline() {
  const skill = read(reviewSkillPath());
  const baseline = skill.match(/^On top of whatever[\s\S]*?(?=^### 4\.)/m)?.[0];
  check(baseline, 'Missing code-review smell baseline');
  return baseline;
}

function parseWorkerOverrides(rawArgs: string[]) {
  const positional: string[] = [];
  const overrides: WorkerOverrides = {};
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === '--agent' || arg === '--model' || arg === '--effort') {
      const value = rawArgs[i + 1];
      check(value && !value.startsWith('--'), `Missing value for ${arg}`);
      if (arg === '--agent') {
        check(validName(value), `Invalid agent name: ${value}`);
        overrides.agent = value;
      } else if (arg === '--model') {
        overrides.model = value;
      } else {
        overrides.effort = value;
      }
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { positional, overrides };
}

export async function runFlow(repo: string, args: string[]) {
  const { positional, overrides } = parseWorkerOverrides(args);
  const [
    feature = '',
    rawAction = '',
    rawTicket = '',
    rawOption = '',
    choice = '',
  ] = positional;
  check(validName(feature), 'Invalid feature name');
  let action = rawAction;
  let ticket = rawTicket;
  let option = rawOption;
  const hasOverrides = Boolean(
    overrides.agent || overrides.model || overrides.effort,
  );
  if (hasOverrides) {
    check(
      ['dispatch', FINAL_FIX, 'review', 'resolve-conflict'].includes(action),
      `Worker overrides (--agent/--model/--effort) are not valid for ${action || 'this action'}`,
    );
  }
  if (action === FINAL_FIX) {
    check(validName(ticket), 'Invalid brief name');
    option = ticket;
    ticket = FINAL_FIX;
    action = 'dispatch';
  }
  const root = join(repo, '.scratch', feature);
  const file = join(root, 'state.json');
  const agentGuidePath = join(repo, 'docs', 'agents', 'README.md');
  check(existsSync(join(root, 'spec.md')), `Missing ${root}/spec.md`);
  check(
    git(repo, 'rev-parse', '--show-toplevel') === repo,
    'Run from the repository root',
  );
  if (action === 'status') return JSON.parse(read(file));
  const flowLock = join(root, '.flow-lock');
  const integrateLock = join(root, '.integrate-lock');
  let flowHeld = false;
  const acquireFlow = () => {
    mkdirSync(flowLock);
    flowHeld = true;
  };
  const releaseFlow = () => {
    if (!flowHeld) return;
    rmSync(flowLock, { recursive: true, force: true });
    flowHeld = false;
  };
  const holdsIntegrateLock = action === 'integrate' || action === 'rollback';
  if (holdsIntegrateLock) mkdirSync(integrateLock);
  try {
    acquireFlow();
    if (action === 'init') {
      const [, , run = '', prefix = '', agent = '', model, effort] = positional;
      check(
        /^run_[\w-]+$/.test(run) &&
          validName(prefix) &&
          validName(agent) &&
          branch(repo),
        'Expected run, worktree prefix, agent and a checked out branch',
      );
      const initial: State = {
        run,
        prefix,
        integration: branch(repo),
        agent,
        model,
        effort,
        tickets: {},
      };
      for (const dir of ['briefs', 'reviews'])
        mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', {
        flag: 'wx',
      });
      return initial;
    }
    let state: State = JSON.parse(read(file));
    check(!state.archived, 'Archived run is read-only');
    check(
      branch(repo) === state.integration,
      'Not on configured integration branch',
    );
    const save = () => {
      const temp = join(flowLock, 'state.json');
      writeFileSync(temp, JSON.stringify(state, null, 2) + '\n');
      renameSync(temp, file);
    };
    if (action === 'cleanup') {
      for (const [id, rounds] of Object.entries(state.tickets)) {
        for (const round of rounds) {
          check(round.worker.released, `Unreleased worker for ${id}`);
          for (const [axis, review] of Object.entries(round.reviews ?? {}))
            check(review.released, `Unreleased ${axis} reviewer for ${id}`);
          check(
            !round.merged || round.verified,
            `Pending verification for ${id}`,
          );
        }
      }
      const recorded = new Set<string>();
      for (const rounds of Object.values(state.tickets))
        for (const round of rounds)
          for (const receipt of [
            round.worker,
            ...Object.values(round.reviews ?? {}),
          ]) {
            const path = receipt.workspace?.split('::').at(-1);
            if (!path) continue;
            const resolved = resolve(path);
            if (resolved === repo) continue;
            if (!basename(resolved).startsWith(`${state.prefix}-`)) continue;
            recorded.add(resolved);
          }
      const worktrees = new Map<string, string | undefined>();
      let entry: string | undefined;
      for (const line of git(repo, 'worktree', 'list', '--porcelain').split(
        '\n',
      )) {
        if (line.startsWith('worktree ')) {
          entry = resolve(line.slice('worktree '.length));
          worktrees.set(entry, undefined);
        } else if (line.startsWith('branch refs/heads/') && entry) {
          worktrees.set(entry, line.slice('branch refs/heads/'.length));
        }
      }
      const removedWorktrees: string[] = [];
      const deletedBranches: string[] = [];
      for (const path of [...recorded].sort()) {
        if (!worktrees.has(path)) continue;
        const childBranch = worktrees.get(path);
        if (existsSync(path)) {
          git(repo, 'worktree', 'remove', '--force', path);
          removedWorktrees.push(path);
        }
        if (childBranch && childBranch !== state.integration) {
          git(repo, 'branch', '-d', childBranch);
          deletedBranches.push(childBranch);
        }
      }
      git(repo, 'worktree', 'prune');
      state.archived = true;
      save();
      return { archived: true, removedWorktrees, deletedBranches };
    }
    const ids = action === 'dispatch' ? ticket.split(',') : [ticket];
    check(
      ids.length <= 4 &&
        new Set(ids).size === ids.length &&
        (ids.length === 1 || !option),
      'Use up to four distinct tickets with default briefs',
    );
    check(
      !(ids.includes(FINAL_FIX) && ids.length > 1),
      'Dispatch final-fix separately',
    );
    const issueFile = ids[0] === FINAL_FIX ? undefined : issue(root, ids[0]!);
    if (action === 'integrate') {
      check(
        !option || option === '--merge',
        'Expected integrate <ticket> [--merge]',
      );
      for (const [id, rounds] of Object.entries(state.tickets)) {
        const latest = rounds.at(-1);
        check(
          id === ticket || !latest?.merged || latest.verified,
          `Pending verification for ${id}`,
        );
      }
    }
    const current = state.tickets[ticket]?.at(-1);
    const worktree = (receipt: Receipt) => {
      const path = receipt.workspace?.split('::').at(-1);
      check(
        path &&
          resolve(path) !== repo &&
          git(path, 'rev-parse', '--show-toplevel') === path,
        'Missing child worktree',
      );
      check(
        git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') ===
          git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
        'Unexpected git repository',
      );
      return path;
    };
    const start = async (
      receipt: Receipt,
      title: string,
      brief: string,
      placement: string[],
    ) => {
      const runAgent = overrides.agent ?? state.agent;
      const runModel = overrides.model ?? state.model;
      const runEffort = overrides.effort ?? state.effort;
      receipt.agent = runAgent;
      if (runModel) receipt.model = runModel;
      if (runEffort) receipt.effort = runEffort;
      try {
        const task = await orca(
          'task-create',
          '--run',
          state.run,
          '--task-title',
          title,
          '--spec-file',
          brief,
        );
        check(task.taskId, 'Missing task ID');
        receipt.taskId = task.taskId;
        save();
        const worker = await orca(
          'worker-start',
          '--run',
          state.run,
          '--task',
          task.taskId,
          '--agent',
          runAgent,
          ...(runModel ? ['--model', runModel] : []),
          ...(runEffort ? ['--effort', runEffort] : []),
          '--worktree',
          ...placement,
        );
        receipt.dispatchId = worker.dispatchId;
        receipt.workspace = worker.workspace;
        save();
        check(
          worker.taskId === task.taskId &&
            worker.runId === state.run &&
            worker.dispatchId &&
            worker.state === 'ready',
          JSON.stringify(worker),
        );
      } catch (error) {
        receipt.failure =
          error instanceof Error ? error.message : String(error);
        save();
        throw error;
      }
    };
    const parallel = async (tasks: Promise<void>[]) => {
      const results = await Promise.allSettled(tasks);
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
    };
    const settle = async (receipt: Receipt) => {
      if (receipt.released) return;
      check(
        receipt.dispatchId,
        'Missing dispatch. Inspect the saved receipt and Orca recovery instructions.',
      );
      const worker = await orca(
        'worker-show',
        '--dispatch',
        receipt.dispatchId,
      );
      check(
        worker.state === 'succeeded' &&
          worker.taskId === receipt.taskId &&
          worker.runId === state.run &&
          worker.dispatchId === receipt.dispatchId,
        'Wait for a successful worker_done on this task',
      );
      const release = await orca(
        'worker-release',
        '--dispatch',
        receipt.dispatchId,
      );
      check(
        ['released', 'already_released'].includes(release.state),
        'Inspect release receipt',
      );
      receipt.released = true;
      save();
    };
    if (action === 'dispatch') {
      clean(repo);
      const pending = ids.map((id) => {
        if (id !== FINAL_FIX) checkBlockers(root, id, state);
        const rounds = (state.tickets[id] ??= []);
        const last = rounds.at(-1);
        const name = option || id;
        check(validName(name), 'Invalid brief name');
        const brief = join(root, 'briefs', `${name}.md`);
        const body = read(brief).trim();
        check(body, 'Empty brief');
        let base = sha(repo);
        let placement = [
          'new-child',
          '--name',
          `${state.prefix}-${id}`,
          '--base-branch',
          state.integration,
        ];
        if (last) {
          const reopenable =
            Boolean(last.rolledBack) ||
            (axes.every((axis) => last.reviews?.[axis].verdict) &&
              axes.some((axis) => last.reviews?.[axis].verdict === 'block'));
          check(
            last.tip &&
              reopenable &&
              option &&
              !rounds.some((previous) => previous.brief === brief),
            'Fix requires two verdicts with a blocker (or a rolled-back integration) and a new brief',
          );
          const tree = worktree(last.worker);
          snapshot(repo, tree, last);
          base = last.tip;
          placement = [`path:${tree}`];
        }
        const label = `${id}-r${rounds.length + 1}`;
        const spec = join(root, 'briefs', `${label}-dispatch.md`);
        check(!existsSync(spec), `Existing dispatch brief ${spec}`);
        const instructions =
          [
            `Base ${base}. ${
              id === FINAL_FIX
                ? `Read ${join(root, 'spec.md')}.`
                : `Read ${issue(root, id)} and ${join(root, 'spec.md')}.`
            } Use the tracked agent guide at ${agentGuidePath} and the integration guidance at ${join(repo, 'AGENTS.md')} if present.`,
            'Work only in the assigned child worktree. If dependencies are absent run pnpm install --frozen-lockfile. Verify with pnpm check:worker and report the committed SHA, evidence and limitations via worker_done. Do not merge or push.',
            'Use synthetic data, temporary SQLite and local stubs only. Keep tests off live services, real providers and user data.',
            body.replace(/\n?Placement: [^\n]+$/, ''),
            'Placement: this machine (local), the configured run is local.',
          ].join('\n\n') + '\n';
        const round: Round = {
          label,
          brief,
          dispatchHash: hash(instructions),
          base,
          worker: {},
        };
        rounds.push(round);
        const heading =
          id === FINAL_FIX ? name : read(issue(root, id)).split('\n')[0];
        return {
          round,
          placement,
          spec,
          instructions,
          title: `${feature} ${round.label} ${heading}`,
        };
      });
      for (const { spec, instructions } of pending)
        writeFileSync(spec, instructions, { flag: 'wx' });
      save();
      await parallel(
        pending.map(({ round, placement, title, spec }) =>
          start(round.worker, title, spec, placement),
        ),
      );
      return pending.map(({ round }) => round);
    }
    check(current, 'No dispatch for this ticket');
    const dispatched = join(root, 'briefs', `${current.label}-dispatch.md`);
    check(
      hash(read(dispatched)) === current.dispatchHash,
      'Changed dispatch brief',
    );
    const tree = worktree(current.worker);
    const patchFile = join(root, 'reviews', `${current.label}.diff`);
    const report = (axis: Axis) =>
      join(root, 'reviews', `${current.label}-${axis}.md`);
    if (action === 'accept') {
      check(
        !current.tip && /^[0-9a-f]{7,40}$/.test(option),
        'Expected a new delivery SHA',
      );
      const tip = git(tree, 'rev-parse', '--verify', `${option}^{commit}`);
      const patch = snapshot(repo, tree, { ...current, tip });
      await settle(current.worker);
      writeFileSync(patchFile, patch, { flag: 'wx' });
      current.tip = tip;
      current.diffHash = hash(patch);
      save();
      return current;
    }
    check(current.tip && current.diffHash, 'Accept the delivery first');
    check(
      hash(snapshot(repo, tree, current)) === current.diffHash &&
        hash(readFileSync(patchFile)) === current.diffHash,
      'Changed patch',
    );
    if (action === 'review') {
      check(
        !current.reviews,
        'Review already started. Inspect receipts before recovery.',
      );
      const commits = git(
        tree,
        'log',
        '--oneline',
        `${current.base}..${current.tip}`,
      );
      const baseline = reviewBaseline();
      const briefs = axes.map((axis) => {
        const path = join(root, 'briefs', `${current.label}-review-${axis}.md`);
        check(!existsSync(report(axis)), 'Report already exists');
        const instructions = [
          `Independent ${axis} review of ${current.tip} in ${tree}. Only write ${report(axis)}. No implementation edits, merges or subagents.`,
          `Verify git diff --merge-base ${current.base}, git ls-files --others --exclude-standard and ${patchFile}.`,
          commits,
          `Read ${[issueFile, join(root, 'spec.md'), dispatched]
            .filter((path): path is string => Boolean(path))
            .join(
              ', ',
            )}, any referenced prior reports, the tracked agent guide at ${agentGuidePath}, the integration AGENTS.md if present and the delivery CODING_STANDARDS.md.`,
          axis === 'standards'
            ? `Cite each violated rule and hunk. Separate judgement calls from written violations.\n${baseline}`
            : 'Cite the requirement for missing, incorrect or out-of-scope behavior.',
          `Run pnpm check:review in ${tree} with relevant test files and existing artifacts. Use temporary synthetic data and local stubs only. Report evidence, scope, severity, limitations and blockers via worker_done.`,
          'Placement: this machine (local), the configured run is local.',
        ];
        writeFileSync(path, instructions.join('\n') + '\n', { flag: 'wx' });
        return path;
      });
      const reviews = (current.reviews = { standards: {}, spec: {} });
      save();
      await parallel(
        axes.map((axis, index) =>
          start(
            reviews[axis],
            `${feature} ${current.label} ${axis}`,
            briefs[index]!,
            ['current'],
          ),
        ),
      );
      return reviews;
    }
    const reviews = current.reviews;
    check(reviews, 'No review dispatched');
    if (action === 'record') {
      check(
        (option === 'standards' || option === 'spec') &&
          (choice === 'pass' || choice === 'block'),
        'Expected standards|spec pass|block',
      );
      const receipt = reviews[option];
      const body = read(report(option));
      check(
        !receipt.verdict && body.trim(),
        'Already recorded or empty report',
      );
      await settle(receipt);
      receipt.reportHash = hash(body);
      receipt.verdict = choice;
      save();
      return receipt;
    }
    if (action === 'resolve-conflict') {
      if (option) check(validName(option), 'Invalid brief name');
      clean(repo);
      check(!current.verified && !current.merged, 'Already integrated');
      for (const axis of axes)
        check(
          reviews[axis].verdict === 'pass' &&
            reviews[axis].reportHash === hash(read(report(axis))),
          `Missing or changed ${axis} approval`,
        );
      let conflicted = false;
      try {
        git(repo, 'merge-tree', '--write-tree', 'HEAD', current.tip);
      } catch {
        conflicted = true;
      }
      check(conflicted, 'No merge conflict with integration');
      const integrationHead = sha(repo);
      const rounds = (state.tickets[ticket] ??= []);
      const label = `${ticket}-r${rounds.length + 1}`;
      const base = current.tip;
      const conflictBrief = join(
        root,
        'briefs',
        `${option || `${label}-conflict`}.md`,
      );
      check(
        !existsSync(conflictBrief),
        `Existing conflict brief ${conflictBrief}`,
      );
      const spec = join(root, 'briefs', `${label}-dispatch.md`);
      check(!existsSync(spec), `Existing dispatch brief ${spec}`);
      const conflictSummary = `Resolve the merge conflict for ticket ${ticket} in its existing child worktree. Merge integration branch ${state.integration} at ${integrationHead} into the child branch at ${base}, resolve every conflict cleanly without altering approved ticket behavior or dropping integration changes, run pnpm check:worker, commit the merge and report the new committed SHA, evidence and limitations via worker_done. Do not merge into ${state.integration} or push.`;
      const conflictBriefBody =
        [
          conflictSummary,
          'Use synthetic data, temporary SQLite and local stubs only. Keep tests off live services, real providers and user data.',
        ].join('\n\n') + '\n';
      const instructions =
        [
          `Base ${base}. ${
            ticket === FINAL_FIX
              ? `Read ${join(root, 'spec.md')}.`
              : `Read ${issue(root, ticket)} and ${join(root, 'spec.md')}.`
          } Use the tracked agent guide at ${agentGuidePath} and the integration guidance at ${join(repo, 'AGENTS.md')} if present.`,
          conflictSummary,
          'Use synthetic data, temporary SQLite and local stubs only. Keep tests off live services, real providers and user data.',
          'Placement: this machine (local), the configured run is local.',
        ].join('\n\n') + '\n';
      const round: Round = {
        label,
        brief: conflictBrief,
        dispatchHash: hash(instructions),
        base,
        worker: {},
      };
      rounds.push(round);
      writeFileSync(conflictBrief, conflictBriefBody, { flag: 'wx' });
      writeFileSync(spec, instructions, { flag: 'wx' });
      save();
      await start(
        round.worker,
        `${feature} ${round.label} ${
          ticket === FINAL_FIX
            ? ticket
            : read(issue(root, ticket)).split('\n')[0]
        }`,
        spec,
        [`path:${tree}`],
      );
      return round;
    }
    if (action === 'rollback') {
      check(!option, 'Unexpected option for rollback');
      clean(repo);
      check(
        current.merged && !current.verified,
        'Expected an unverified merge commit to roll back',
      );
      check(
        current.merged === sha(repo),
        'Can only roll back an unverified integration merge at HEAD',
      );
      check(
        git(repo, 'rev-parse', 'HEAD^2') === current.tip,
        'HEAD is not the recorded merge commit for this delivery',
      );
      const parent = git(repo, 'rev-parse', 'HEAD^1');
      const rolledBack = current.merged;
      git(repo, 'reset', '--hard', parent);
      delete current.merged;
      current.rolledBack = rolledBack;
      save();
      return { rolledBack, restoredHead: parent, label: current.label };
    }
    check(action === 'integrate', 'Unknown flow action');
    clean(repo);
    check(!current.verified, 'Already integrated');
    for (const axis of axes)
      check(
        reviews[axis].verdict === 'pass' &&
          reviews[axis].reportHash === hash(read(report(axis))),
        `Missing or changed ${axis} approval`,
      );
    if (!current.merged) {
      const expectedTree = git(
        repo,
        'merge-tree',
        '--write-tree',
        '--name-only',
        'HEAD',
        current.tip,
      );
      if (option !== '--merge')
        return { ready: current.tip, branch: state.integration };
      const parent = sha(repo);
      check(
        git(repo, 'merge-base', parent, current.tip) !== current.tip,
        'Already merged outside this flow',
      );
      git(
        repo,
        'merge',
        '--no-ff',
        current.tip,
        '-m',
        `merge: ${feature} ${ticket}`,
      );
      check(
        git(repo, 'rev-parse', 'HEAD^1') === parent &&
          git(repo, 'rev-parse', 'HEAD^2') === current.tip &&
          git(repo, 'rev-parse', 'HEAD^{tree}') === expectedTree,
        'Unexpected merge result',
      );
      current.merged = sha(repo);
      save();
    }
    check(
      current.merged === sha(repo) && option === '--merge',
      'Expected --merge on the recorded integration commit',
    );
    const changedFiles = git(repo, 'diff', '--name-only', 'HEAD^1', 'HEAD')
      .split('\n')
      .filter(Boolean);
    const needsInstall = changedFiles.some(
      (file) =>
        file === 'pnpm-lock.yaml' ||
        file === 'pnpm-workspace.yaml' ||
        file === 'package.json' ||
        file.endsWith('/package.json'),
    );
    releaseFlow();
    if (needsInstall) {
      execFileSync(
        'pnpm',
        ['install', '--frozen-lockfile', '--prefer-offline'],
        {
          cwd: repo,
          stdio: 'inherit',
          env: {
            ...stripQianduEnv(),
            HUSKY: '0',
            ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
          },
        },
      );
    }
    execFileSync('pnpm', ['check:full'], { cwd: repo, stdio: 'inherit' });
    acquireFlow();
    state = JSON.parse(read(file));
    const latest = state.tickets[ticket]?.at(-1);
    check(latest, 'Missing recorded delivery');
    check(latest.merged, 'Missing recorded merge');
    clean(repo);
    check(
      sha(repo) === latest.merged && branch(repo) === state.integration,
      'Integration HEAD changed during verification',
    );
    if (issueFile)
      writeFileSync(
        issueFile,
        read(issueFile).replace(
          /^\*\*Status:\*\* ready-for-agent[ \t]*$/m,
          '**Status:** done',
        ),
      );
    latest.verified = true;
    save();
    return latest;
  } finally {
    releaseFlow();
    if (holdsIntegrateLock)
      rmSync(integrateLock, { recursive: true, force: true });
  }
}
