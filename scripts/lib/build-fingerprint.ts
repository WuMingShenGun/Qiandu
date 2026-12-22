import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const projects = {
  shared: 'packages/shared',
  server: 'apps/server',
  web: 'apps/web',
};
type Project = keyof typeof projects;
const entries = {
  shared: 'index.js',
  server: 'http/server.js',
  web: 'index.html',
};
const manifest = 'qiandu-build.json';
const ignored = new Set(['node_modules', 'dist', 'coverage', '.vite']);

export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

// Frame each path and content hash separately. Checkout location, mtimes and
// permissions change when GitHub Actions transfers the three dist trees.
function tree(paths: string[], output?: Project) {
  const hash = createHash('sha256');
  function visit(path: string) {
    const absolute = resolve(root, path);
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        if (output) {
          if (path === projects[output] + '/dist' && name === manifest)
            continue;
        } else if (
          ignored.has(name) ||
          name.endsWith('.tsbuildinfo') ||
          (path === '.husky' && name === '_')
        )
          continue;
        visit(path + '/' + name);
      }
    } else if (stat.isFile()) {
      hash.update(
        JSON.stringify([
          path,
          output ? 0 : stat.mode & 0o111,
          digest(readFileSync(absolute)),
        ]),
      );
    } else throw new Error('Unsupported fingerprint input: ' + path);
  }
  for (const path of paths.sort()) visit(path);
  return hash.digest('hex');
}

const buildConfig = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'scripts/verify.ts',
  'scripts/lib/build-fingerprint.ts',
];

export function verificationInputs() {
  const paths = readdirSync(root).filter(
    (name) =>
      !['AGENTS.md', 'CLAUDE.md'].includes(name) &&
      (['apps', 'packages', 'scripts', 'docs', '.github', '.husky'].includes(
        name,
      ) ||
        /\.(?:md|json|ya?ml|[cm]?[jt]sx?)$/.test(name) ||
        ['.gitignore', '.npmrc', '.prettierrc', '.lintstagedrc'].includes(
          name,
        )),
  );
  return tree(paths);
}

function inputs(project: Project, shared: string) {
  const paths = [...buildConfig, projects[project]];
  for (const path of ['.npmrc', '.gitignore']) {
    if (existsSync(resolve(root, path))) paths.push(path);
  }
  if (project !== 'shared')
    paths.push(
      'scripts/check-build-artifacts.ts',
      'scripts/lib/build-artifacts-gate.ts',
    );
  const environment =
    project === 'web'
      ? Object.keys(process.env)
          .sort()
          .filter((name) => name === 'NODE_ENV' || name.startsWith('VITE_'))
          .map((name) => [name, process.env[name]])
      : [];
  return digest(
    JSON.stringify([
      tree(paths),
      shared,
      process.version,
      process.platform,
      process.arch,
      environment,
    ]),
  );
}

function outputHash(project: Project) {
  const dir = projects[project] + '/dist';
  const entry = dir + '/' + entries[project];
  if (!existsSync(resolve(root, entry)))
    throw new Error('Missing ' + entry + '. Run pnpm build.');
  return tree([dir], project);
}

function stamp(project: Project) {
  return resolve(root, projects[project], 'dist', manifest);
}

function verify(project: Project, shared = '') {
  const record = JSON.stringify({
    inputs: inputs(project, shared),
    output: outputHash(project),
  });
  if (
    !existsSync(stamp(project)) ||
    readFileSync(stamp(project), 'utf8') !== record
  )
    throw new Error(
      'Stale or missing build fingerprint for ' + project + '. Run pnpm build.',
    );
  return digest(record);
}

export function verifyArtifacts(apps: boolean) {
  const shared = verify('shared');
  if (!apps) return shared;
  return digest(shared + verify('server', shared) + verify('web', shared));
}

export function buildArtifacts(
  apps: boolean,
  run: (command: string, ...args: string[]) => void,
) {
  const shared = apps ? verify('shared') : '';
  const targets: Project[] = apps ? ['server', 'web'] : ['shared'];
  const snapshots = targets.map((project) => ({
    project,
    before: inputs(project, shared),
  }));
  for (const project of targets) {
    // tsc leaves outputs for deleted sources behind on incremental rebuilds.
    rmSync(resolve(root, projects[project], 'dist'), {
      recursive: true,
      force: true,
    });
    run('pnpm', '--filter', '@qiandu/' + project, 'build');
  }
  if (apps) run(process.execPath, 'scripts/check-build-artifacts.ts');
  if (apps && verify('shared') !== shared)
    throw new Error('Shared changed during build');
  for (const { project, before } of snapshots) {
    if (inputs(project, shared) !== before)
      throw new Error(project + ' changed during build');
    writeFileSync(
      stamp(project),
      JSON.stringify({ inputs: before, output: outputHash(project) }),
    );
  }
  verifyArtifacts(apps);
}
