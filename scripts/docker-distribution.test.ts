import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stripQianduEnv } from './lib/child-env.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DOCKERFILE_PATH = join(REPO_ROOT, 'Dockerfile');
const DOCKERIGNORE_PATH = join(REPO_ROOT, '.dockerignore');
const ENTRYPOINT_PATH = join(REPO_ROOT, 'scripts', 'docker-entrypoint.sh');
const COMPOSE_PATH = join(REPO_ROOT, 'docker-compose.yml');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function buildSandboxEnv(
  binDir: string,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const base = stripQianduEnv(process.env);
  return {
    PATH: `${binDir}:${base.PATH ?? '/usr/bin:/bin'}`,
    ...extra,
  };
}

function setupEntrypointSandbox(options: { readonly fakeUid: string }): {
  sandboxRoot: string;
  binDir: string;
  dataDir: string;
  traceFile: string;
} {
  const sandboxRoot = createTempDir('qiandu-docker-ep-');
  const binDir = join(sandboxRoot, 'bin');
  const dataDir = join(sandboxRoot, 'data');
  const traceFile = join(sandboxRoot, 'trace.log');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(traceFile, '', 'utf8');

  writeExecutable(
    join(binDir, 'id'),
    `#!/bin/sh
if [ "\${1:-}" = "-u" ]; then
  printf '%s\\n' '${options.fakeUid}'
  exit 0
fi
exec /usr/bin/id "$@"
`,
  );

  writeExecutable(
    join(binDir, 'chown'),
    `#!/bin/sh
printf 'chown %s\\n' "$*" >> '${traceFile}'
exit 0
`,
  );

  writeExecutable(
    join(binDir, 'gosu'),
    `#!/bin/sh
printf 'gosu %s\\n' "$*" >> '${traceFile}'
exit 0
`,
  );

  writeExecutable(
    join(binDir, 'node'),
    `#!/bin/sh
printf 'node %s\\n' "$*" >> '${traceFile}'
exit 0
`,
  );

  return { sandboxRoot, binDir, dataDir, traceFile };
}

function readTrace(traceFile: string): string[] {
  return readFileSync(traceFile, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Docker distribution static compliance', () => {
  it('defines a multi-stage Dockerfile with required runtime packages and no final USER node', () => {
    expect(existsSync(DOCKERFILE_PATH)).toBe(true);
    const content = readFileSync(DOCKERFILE_PATH, 'utf8');

    expect(content).toMatch(/^FROM node:24-bookworm-slim AS builder$/m);
    expect(content).toMatch(/^FROM node:24-bookworm-slim AS runtime$/m);
    expect(content).toContain('ELECTRON_SKIP_BINARY_DOWNLOAD=1');
    expect(content).toContain('corepack prepare pnpm@11.7.0 --activate');
    expect(content).toContain('pnpm install --frozen-lockfile');
    expect(content).toContain('poppler-utils');
    expect(content).toContain('fonts-noto-cjk');
    expect(content).toContain('gosu');
    expect(content).toContain('ca-certificates');
    expect(content).toContain('QIANDU_HOST=0.0.0.0');
    expect(content).toContain('QIANDU_PORT=3721');
    expect(content).toContain('QIANDU_DATA_DIR=/data');
    expect(content).toContain('QIANDU_AUTH_MODE=password');
    expect(content).toContain('QIANDU_WEB_DIST_DIR=/app/apps/web/dist');
    expect(content).toContain('QIANDU_PROMPTS_DIR=/app/apps/server/prompts');
    expect(content).toContain(
      'QIANDU_PDFJS_ASSETS_DIR=/app/apps/web/dist/pdfjs',
    );
    expect(content).toContain('EXPOSE 3721');
    expect(content).toContain('chmod -R a+rX');
    expect(content).toContain('/v1/health');
    expect(content).toContain(
      'ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]',
    );
    expect(content).not.toMatch(/^\s*USER\s+/m);
  });

  it('ignores heavy and sensitive files in .dockerignore while keeping apps/desktop/package.json', () => {
    expect(existsSync(DOCKERIGNORE_PATH)).toBe(true);
    const lines = readFileSync(DOCKERIGNORE_PATH, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    expect(lines).toContain('.git');
    expect(lines).toContain('.scratch');
    expect(lines).toContain('**/node_modules');
    expect(lines).toContain('**/dist');
    expect(lines).toContain('data/');
    expect(lines).toContain('apps/desktop/src');
    expect(lines).toContain('apps/desktop/dist');
    expect(lines).toContain('apps/desktop/release');
    expect(lines).not.toContain('apps/desktop');
    expect(lines).not.toContain('apps/desktop/');
    expect(lines).not.toContain('apps/desktop/package.json');
  });

  it('ships docker-entrypoint.sh without UTF-8 BOM, with pure LF endings, executable mode, and valid POSIX syntax', () => {
    expect(existsSync(ENTRYPOINT_PATH)).toBe(true);
    const raw = readFileSync(ENTRYPOINT_PATH);
    expect(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(
      false,
    );
    const text = raw.toString('utf8');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text.includes('\r')).toBe(false);

    if (process.platform !== 'win32') {
      const mode = statSync(ENTRYPOINT_PATH).mode & 0o777;
      expect(mode & 0o100).toBe(0o100);

      const syntax = spawnSync('sh', ['-n', ENTRYPOINT_PATH], {
        env: stripQianduEnv(process.env),
        encoding: 'utf8',
      });
      expect(syntax.status).toBe(0);
      expect(syntax.stderr).toBe('');
    }

    const gitStage = spawnSync(
      'git',
      ['ls-files', '--stage', 'scripts/docker-entrypoint.sh'],
      {
        cwd: REPO_ROOT,
        env: stripQianduEnv(process.env),
        encoding: 'utf8',
      },
    );
    if (gitStage.status === 0 && gitStage.stdout.trim().length > 0) {
      expect(gitStage.stdout.trim().startsWith('100755 ')).toBe(true);
    }
  });

  it('configures docker-compose.yml with password auth, PUID/PGID, /data volume, and /v1/health healthcheck', () => {
    expect(existsSync(COMPOSE_PATH)).toBe(true);
    const content = readFileSync(COMPOSE_PATH, 'utf8');

    expect(content).toContain('${QIANDU_PORT:-3721}:3721');
    expect(content).toContain('./data:/data');
    expect(content).toMatch(/PUID:\s*['"]\$\{PUID:-1000\}['"]/);
    expect(content).toMatch(/PGID:\s*['"]\$\{PGID:-1000\}['"]/);
    expect(content).toMatch(/QIANDU_AUTH_MODE:\s*['"]password['"]/);
    expect(content).toContain('restart: unless-stopped');
    expect(content).toContain('healthcheck:');
    expect(content).toContain('/v1/health');
  });
});

describe.skipIf(process.platform === 'win32')(
  'scripts/docker-entrypoint.sh sandbox behavior',
  () => {
    const expectedSubdirs = ['db', 'books', 'derived', 'secrets', 'logs'];

    it('initializes /data with 0700 secrets, chowns to 1000:1000, and execs gosu when started as root', () => {
      const { binDir, dataDir, traceFile } = setupEntrypointSandbox({
        fakeUid: '0',
      });

      const result = spawnSync('sh', [ENTRYPOINT_PATH, '--probe-arg'], {
        env: buildSandboxEnv(binDir, { QIANDU_DATA_DIR: dataDir }),
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      for (const sub of expectedSubdirs) {
        expect(existsSync(join(dataDir, sub))).toBe(true);
      }
      expect(statSync(join(dataDir, 'secrets')).mode & 0o777).toBe(0o700);
      expect(readTrace(traceFile)).toEqual([
        `chown -R 1000:1000 ${dataDir}`,
        'gosu 1000:1000 node apps/server/dist/main.js --probe-arg',
      ]);
    });

    it('honors custom numeric PUID and PGID when dropping privileges from root', () => {
      const { binDir, dataDir, traceFile } = setupEntrypointSandbox({
        fakeUid: '0',
      });

      const result = spawnSync('sh', [ENTRYPOINT_PATH], {
        env: buildSandboxEnv(binDir, {
          QIANDU_DATA_DIR: dataDir,
          PUID: '1026',
          PGID: '100',
        }),
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(readTrace(traceFile)).toEqual([
        `chown -R 1026:100 ${dataDir}`,
        'gosu 1026:100 node apps/server/dist/main.js',
      ]);
    });

    it('skips chown and gosu when already running as a non-root user', () => {
      const { binDir, dataDir, traceFile } = setupEntrypointSandbox({
        fakeUid: '1000',
      });

      const result = spawnSync('sh', [ENTRYPOINT_PATH, '--non-root-arg'], {
        env: buildSandboxEnv(binDir, { QIANDU_DATA_DIR: dataDir }),
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      for (const sub of expectedSubdirs) {
        expect(existsSync(join(dataDir, sub))).toBe(true);
      }
      expect(statSync(join(dataDir, 'secrets')).mode & 0o777).toBe(0o700);
      expect(readTrace(traceFile)).toEqual([
        'node apps/server/dist/main.js --non-root-arg',
      ]);
    });

    it.each([
      ['0', '1000'],
      ['1000', '0'],
      ['abc', '1000'],
      ['1000', '-1'],
      ['1000;id', '1000'],
      ['0100', '1000'],
    ])(
      'rejects invalid PUID=%s PGID=%s before touching dataDir or launching node',
      (puid, pgid) => {
        const { binDir, dataDir, traceFile } = setupEntrypointSandbox({
          fakeUid: '0',
        });

        const result = spawnSync('sh', [ENTRYPOINT_PATH], {
          env: buildSandboxEnv(binDir, {
            QIANDU_DATA_DIR: dataDir,
            PUID: puid,
            PGID: pgid,
          }),
          encoding: 'utf8',
        });

        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/PUID|PGID/);
        expect(existsSync(dataDir)).toBe(false);
        expect(readTrace(traceFile)).toEqual([]);
      },
    );
  },
);
