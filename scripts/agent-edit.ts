import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const usage = `node scripts/agent-edit.ts <command>
  read <path> [--from N] [--to N]                 1-based, inclusive
  replace <path> --old FILE --new FILE [--count N]  exact matches, default 1
  write <path> [--file FILE]                       create or overwrite
  patch [--file FILE]                              unified diff from repo root
  diff <path>...                                   unstaged Git diff, literal paths

Use - for stdin once. write and patch default to stdin.
node scripts/agent-edit.ts replace notes.md --old before.txt --new - < after.txt`;

function positive(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Expected a positive integer, got ${value}`);
  }
  return Number(value);
}

function input(file = '-') {
  if (file === '-' && process.stdin.isTTY) {
    throw new Error('Pipe input on stdin or supply a file');
  }
  return readFileSync(file === '-' ? 0 : file);
}

function replace(
  path: string,
  oldFile: string,
  newFile: string,
  count: number,
) {
  if (oldFile === '-' && newFile === '-') {
    throw new Error('Only one of --old and --new can use stdin');
  }
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const oldText = utf8.decode(input(oldFile));
  if (!oldText) throw new Error('--old must contain text');
  const newText = utf8.decode(input(newFile));
  const parts = utf8.decode(readFileSync(path)).split(oldText);
  if (parts.length - 1 !== count) {
    throw new Error(
      `${path}: expected ${count} matches, found ${parts.length - 1}`,
    );
  }
  writeFileSync(path, parts.join(newText));
}

function main([command, ...args]: string[]) {
  if (!command || command === '--help') return console.info(usage);
  const flags: Record<string, string[]> = {
    read: ['from', 'to'],
    replace: ['old', 'new', 'count'],
    write: ['file'],
    patch: ['file'],
    diff: [],
  };
  if (!Object.hasOwn(flags, command)) throw new Error(usage);
  const options: Record<string, { type: 'string' }> = {};
  for (const name of flags[command]!) options[name] = { type: 'string' };
  const { positionals: paths, values } = parseArgs({
    args,
    options,
    allowPositionals: true,
  });
  if (paths.some((path) => !path)) throw new Error(usage);
  if (command === 'diff') {
    if (!paths.length) throw new Error(usage);
    execFileSync(
      'git',
      [
        '--literal-pathspecs',
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--',
        ...paths,
      ],
      { stdio: 'inherit' },
    );
    return;
  }
  if (command === 'patch') {
    if (paths.length) throw new Error(usage);
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).slice(0, -1);
    execFileSync('git', ['apply', '--whitespace=nowarn', '-'], {
      cwd: root,
      input: input(values.file),
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    return;
  }
  const [path] = paths;
  if (!path || paths.length !== 1) throw new Error(usage);
  switch (command) {
    case 'read': {
      const from = positive(values.from ?? '1');
      const to = positive(values.to ?? String(Number.MAX_SAFE_INTEGER));
      if (to < from) throw new Error('--to must be at least --from');
      const lines = readFileSync(path, 'utf8').split(/(?<=\n)/);
      process.stdout.write(lines.slice(from - 1, to).join(''));
      break;
    }
    case 'replace':
      if (!values.old || !values.new) throw new Error(usage);
      replace(path, values.old, values.new, positive(values.count ?? '1'));
      break;
    case 'write':
      writeFileSync(path, input(values.file));
      break;
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
