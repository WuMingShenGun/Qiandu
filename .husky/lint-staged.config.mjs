import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const config = JSON.parse(
  readFileSync(new URL('../.lintstagedrc', import.meta.url), 'utf8'),
);
const [formatter, ...options] = config['*'].split(' ');

export default {
  '*': {
    title: 'Format and verify staged files',
    task: (paths, { log }) => {
      const files = paths.filter((path) => existsSync(path)).sort();
      if (files.length) {
        run('pnpm', ['exec', formatter, ...options, '--', ...files], log);
      }
      run(process.execPath, ['scripts/verify.ts', 'commit'], log);
    },
  },
};

function run(command, args, log) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.stdout?.trim()) log(result.stdout.trim());
  if (result.stderr?.trim()) log(result.stderr.trim());
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' failed');
}
