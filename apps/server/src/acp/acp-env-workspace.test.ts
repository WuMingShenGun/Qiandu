import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_CHAT_AGENT_NAME,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
  type AcpDriver,
} from '@qiandu/shared';
import { createSecretCipher } from '../secrets/crypto.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  AcpEnvParseError,
  buildChildProcessEnv,
  decryptAcpEnv,
  encryptAcpEnv,
  parseAcpEnv,
} from './acp-env.ts';
import {
  BUILTIN_ACP_DRIVER_PRESETS,
  getAcpDriverPreset,
} from './acp-presets.ts';
import {
  clearManagedCredentials,
  ensureAuthHomeDir,
  prepareAcpWorkspace,
  pruneOrphanedAcpArtifacts,
  resolveAuthHome,
  tightenAuthHomePermissions,
} from './acp-workspace.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ACP presets, acp.env parser, and isolated workspace/authHome', () => {
  it('defines only the agy preset with chat-only defaults, maxConcurrency 4, and rejects legacy drivers', () => {
    expect(BUILTIN_ACP_DRIVER_PRESETS.map((p) => p.driver)).toEqual(['agy']);
    expect(BUILTIN_ACP_DRIVER_PRESETS).toHaveLength(1);

    const agy = getAcpDriverPreset('agy');
    expect(agy.command).toBe('agy');
    expect(agy.args).toEqual(['acp', '--agent', ACP_CHAT_AGENT_NAME]);
    expect(agy.defaultMaxConcurrency).toBe(
      DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
    );
    expect(agy.defaultIdleTimeoutMs).toBe(DEFAULT_ACP_IDLE_TIMEOUT_MS);
    expect(agy.pureChat).toBe(true);

    for (const legacyDriver of ['gemini-cli', 'custom-acp']) {
      expect(() => getAcpDriverPreset(legacyDriver as AcpDriver)).toThrow(
        /Unsupported ACP driver/,
      );
    }
  });

  it('parses acp.env comments, export prefix, quotes, literal ${VAR}, KEY= deletion, hash stability, and line-numbered syntax errors', () => {
    const parsed = parseAcpEnv(`
      # Proxy & auth overrides
      export HTTP_PROXY="http://127.0.0.1:7890"
      HTTPS_PROXY='http://127.0.0.1:7890'
      LITERAL_VAR=\${DO_NOT_EXPAND}
      QUOTED_LITERAL="\${STILL_LITERAL}"
      HASH_IN_SECRET=abc#123
      export_not_prefix=kept
      INHERITED_TO_DELETE=
      EMPTY_DOUBLE=""
    `);

    expect(parsed.set).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      LITERAL_VAR: '${DO_NOT_EXPAND}',
      QUOTED_LITERAL: '${STILL_LITERAL}',
      HASH_IN_SECRET: 'abc#123',
      export_not_prefix: 'kept',
      EMPTY_DOUBLE: '',
    });
    expect(parsed.unset).toEqual(['INHERITED_TO_DELETE']);
    expect(parsed.entries.INHERITED_TO_DELETE).toBeNull();
    expect(parsed.keys).toEqual([
      'EMPTY_DOUBLE',
      'HASH_IN_SECRET',
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'INHERITED_TO_DELETE',
      'LITERAL_VAR',
      'QUOTED_LITERAL',
      'export_not_prefix',
    ]);
    expect(parsed.hash).toMatch(/^[a-f0-9]{64}$/);

    // Same effective entries with different comments/spacing yield identical hash.
    const parsedReordered = parseAcpEnv(`
      HTTP_PROXY=http://127.0.0.1:7890
      HTTPS_PROXY=http://127.0.0.1:7890
      LITERAL_VAR=\${DO_NOT_EXPAND}
      QUOTED_LITERAL=\${STILL_LITERAL}
      HASH_IN_SECRET=abc#123
      export_not_prefix=kept
      INHERITED_TO_DELETE=
      EMPTY_DOUBLE=""
    `);
    expect(parsedReordered.hash).toBe(parsed.hash);

    // Changing one value changes hash.
    const parsedChanged = parseAcpEnv('HTTP_PROXY=http://127.0.0.1:8888');
    expect(parsedChanged.hash).not.toBe(parsed.hash);

    // Empty input produces empty hash and no entries.
    const emptyParsed = parseAcpEnv('  \n# only comment\n');
    expect(emptyParsed.entries).toEqual({});
    expect(emptyParsed.keys).toEqual([]);
    expect(emptyParsed.hash).toBe('');

    // Invalid syntax reports exact 1-based line number.
    let badKeyErr: unknown;
    try {
      parseAcpEnv('GOOD=1\n123BAD=2');
    } catch (err) {
      badKeyErr = err;
    }
    expect(badKeyErr).toBeInstanceOf(AcpEnvParseError);
    if (badKeyErr instanceof AcpEnvParseError) {
      expect(badKeyErr.line).toBe(2);
      expect(badKeyErr.message).toContain('Line 2');
    }

    let missingEqErr: unknown;
    try {
      parseAcpEnv('# ok\n\nNO_EQUALS_HERE');
    } catch (err) {
      missingEqErr = err;
    }
    expect(missingEqErr).toBeInstanceOf(AcpEnvParseError);
    if (missingEqErr instanceof AcpEnvParseError) {
      expect(missingEqErr.line).toBe(3);
    }

    let unclosedQuoteErr: unknown;
    try {
      parseAcpEnv('KEY="unclosed');
    } catch (err) {
      unclosedQuoteErr = err;
    }
    expect(unclosedQuoteErr).toBeInstanceOf(AcpEnvParseError);
    if (unclosedQuoteErr instanceof AcpEnvParseError) {
      expect(unclosedQuoteErr.line).toBe(1);
    }
  });

  it('builds isolated child process env with KEY= deletions without mutating baseEnv', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOST_SECRET: 'host-value',
      KEEP_ME: 'still-here',
    };
    const parsed = parseAcpEnv(`
      HOST_SECRET=
      CUSTOM_TOKEN=tok-123
      LITERAL=\${KEEP_ME}
    `);

    const childEnv = buildChildProcessEnv({
      baseEnv,
      parsedEnv: parsed,
      authHomeAbsPath: '/tmp/qiandu-auth-test',
      driver: 'agy',
    });

    expect(childEnv.HOST_SECRET).toBeUndefined();
    expect('HOST_SECRET' in childEnv).toBe(false);
    expect(childEnv.CUSTOM_TOKEN).toBe('tok-123');
    expect(childEnv.LITERAL).toBe('${KEEP_ME}');
    expect(childEnv.KEEP_ME).toBe('still-here');
    expect(childEnv.HOME).toBe('/tmp/qiandu-auth-test');
    expect(childEnv.AGY_HOME).toBe('/tmp/qiandu-auth-test');
    expect(childEnv.GEMINI_CLI_HOME).toBe('/tmp/qiandu-auth-test');
    expect(childEnv.XDG_CONFIG_HOME).toBe('/tmp/qiandu-auth-test/.config');
    // Host baseEnv is untouched.
    expect(baseEnv.HOST_SECRET).toBe('host-value');
  });

  it('enforces 0700/0600 permissions on managed authHome, never deletes external mounted dirs, and generates toolless workspaces', () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-ws-'));

    // Default managed authHome under <dataDir>/secrets/acp/<providerId>.
    const managed = resolveAuthHome({
      dataDir,
      providerId: 'agy-main',
    });
    expect(managed.storedPath).toBe('secrets/acp/agy-main');
    expect(managed.isManaged).toBe(true);
    expect(managed.isExternal).toBe(false);

    ensureAuthHomeDir(managed);
    const credFile = join(managed.absolutePath, 'credentials.json');
    writeFileSync(credFile, '{"token":"abc"}', { mode: 0o644 });
    tightenAuthHomePermissions(managed);

    if (process.platform !== 'win32') {
      expect(statSync(managed.absolutePath).mode & 0o777).toBe(0o700);
      expect(statSync(credFile).mode & 0o777).toBe(0o600);
    }

    // Clearing managed credentials removes credential files cleanly.
    const clearedManaged = clearManagedCredentials(managed, dataDir);
    expect(clearedManaged).toBe(true);
    expect(existsSync(credFile)).toBe(false);
    expect(existsSync(managed.absolutePath)).toBe(true);

    // External mounted host credential dir MUST NOT be deleted on logout!
    const externalDir = makeTempDir('qiandu-ext-creds-');
    const externalCred = join(externalDir, 'oauth.json');
    writeFileSync(externalCred, '{"keep":true}');
    const external = resolveAuthHome({
      dataDir,
      providerId: 'agy-ext',
      configuredAuthHome: externalDir,
    });
    expect(external.isManaged).toBe(false);
    expect(external.isExternal).toBe(true);

    const clearedExternal = clearManagedCredentials(external, dataDir);
    expect(clearedExternal).toBe(false);
    expect(existsSync(externalCred)).toBe(true);

    // Toolless workspace for agy generates qiandu-chat config with excludeDefaultComponents + tools: [] + mainAgent: true.
    const agyWs = prepareAcpWorkspace({
      dataDir,
      providerId: 'agy-main',
      driver: 'agy',
    });
    expect(agyWs.relativePath).toBe('derived/acp-workspace/agy-main');
    expect(agyWs.agentConfigPath).toBe(
      join(agyWs.absolutePath, '.agents', 'agents', 'qiandu-chat.json'),
    );
    const agentConfig = JSON.parse(
      readFileSync(agyWs.agentConfigPath, 'utf8'),
    ) as {
      name: string;
      excludeDefaultComponents: boolean;
      tools: unknown[];
      mainAgent: boolean;
    };
    expect(agentConfig).toMatchObject({
      name: 'qiandu-chat',
      excludeDefaultComponents: true,
      tools: [],
      mainAgent: true,
    });
    expect(
      JSON.parse(
        readFileSync(
          join(agyWs.absolutePath, '.gemini', 'agents', 'qiandu-chat.json'),
          'utf8',
        ),
      ),
    ).toEqual(agentConfig);
    // No legacy gemini-cli tool-disabling settings file is generated anymore.
    expect(
      existsSync(join(agyWs.absolutePath, '.gemini', 'settings.json')),
    ).toBe(false);

    // Legacy drivers are no longer accepted by workspace preparation.
    for (const legacyDriver of ['gemini-cli', 'custom-acp']) {
      expect(() =>
        prepareAcpWorkspace({
          dataDir,
          providerId: 'legacy-ws',
          driver: legacyDriver as AcpDriver,
        }),
      ).toThrow(/Unsupported ACP driver/);
    }
  });

  it('prunes orphaned managed ACP credential and workspace directories while preserving active providers and external targets', () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-acp-prune-'));

    const activeAuth = resolveAuthHome({
      dataDir,
      providerId: 'agy-active',
    });
    ensureAuthHomeDir(activeAuth);
    writeFileSync(
      join(activeAuth.absolutePath, 'credentials.json'),
      '{"active":true}',
    );
    const activeWs = prepareAcpWorkspace({
      dataDir,
      providerId: 'agy-active',
      driver: 'agy',
    });

    for (const staleId of ['gemini-legacy', 'custom-legacy']) {
      const staleAuth = resolveAuthHome({ dataDir, providerId: staleId });
      ensureAuthHomeDir(staleAuth);
      writeFileSync(
        join(staleAuth.absolutePath, 'credentials.json'),
        '{"stale":true}',
      );
      const staleWs = dataDir.resolveRelative(
        'derived',
        'acp-workspace',
        staleId,
      );
      mkdirSync(staleWs.absolutePath, { recursive: true });
      writeFileSync(join(staleWs.absolutePath, 'stale.txt'), 'stale');
    }

    const managedSecretsRoot = dataDir.resolveRelative(
      'secrets',
      'acp',
    ).absolutePath;
    const externalDir = makeTempDir('qiandu-acp-prune-ext-');
    const externalFile = join(externalDir, 'keep.txt');
    writeFileSync(externalFile, 'keep');
    const linkPath = join(managedSecretsRoot, 'symlink-alias');
    let symlinkCreated = false;
    try {
      symlinkSync(externalDir, linkPath, 'dir');
      symlinkCreated = true;
    } catch {
      // Symlink creation may require privileges on Windows; the target check below still runs.
    }
    const invalidDir = join(managedSecretsRoot, '.keep-me');
    mkdirSync(invalidDir, { recursive: true });
    writeFileSync(join(invalidDir, 'marker.txt'), 'keep');

    const result = pruneOrphanedAcpArtifacts(dataDir, new Set(['agy-active']));

    expect([...result.removedAuthHomes].sort()).toEqual([
      'custom-legacy',
      'gemini-legacy',
    ]);
    expect([...result.removedWorkspaces].sort()).toEqual([
      'custom-legacy',
      'gemini-legacy',
    ]);
    for (const staleId of ['gemini-legacy', 'custom-legacy']) {
      expect(existsSync(join(managedSecretsRoot, staleId))).toBe(false);
      expect(
        existsSync(join(dataDir.zonePath('derived'), 'acp-workspace', staleId)),
      ).toBe(false);
    }
    expect(
      readFileSync(join(activeAuth.absolutePath, 'credentials.json'), 'utf8'),
    ).toBe('{"active":true}');
    expect(existsSync(activeWs.agentConfigPath)).toBe(true);
    expect(readFileSync(externalFile, 'utf8')).toBe('keep');
    if (symlinkCreated) {
      expect(existsSync(linkPath)).toBe(true);
    }
    expect(existsSync(join(invalidDir, 'marker.txt'))).toBe(true);
  });

  it('skips non-directory and unreadable managed roots during best-effort cleanup without throwing', () => {
    const dataDir = initializeDataDir(
      makeTempDir('qiandu-acp-prune-unreadable-'),
    );
    const managedSecretsRoot = dataDir.resolveRelative(
      'secrets',
      'acp',
    ).absolutePath;
    const managedWorkspacesRoot = dataDir.resolveRelative(
      'derived',
      'acp-workspace',
    ).absolutePath;

    // A managed root replaced by a non-directory entry is skipped safely.
    mkdirSync(managedWorkspacesRoot, { recursive: true });
    rmSync(managedWorkspacesRoot, { recursive: true, force: true });
    writeFileSync(managedWorkspacesRoot, 'not-a-directory');
    expect(pruneOrphanedAcpArtifacts(dataDir, new Set())).toEqual({
      removedAuthHomes: [],
      removedWorkspaces: [],
    });
    expect(readFileSync(managedWorkspacesRoot, 'utf8')).toBe('not-a-directory');

    // An unreadable managed root directory (POSIX non-root) is skipped safely.
    const staleAuth = join(managedSecretsRoot, 'legacy-locked');
    mkdirSync(staleAuth, { recursive: true });
    writeFileSync(join(staleAuth, 'credentials.json'), '{"stale":true}');
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(managedSecretsRoot, 0o000);
      try {
        expect(pruneOrphanedAcpArtifacts(dataDir, new Set())).toEqual({
          removedAuthHomes: [],
          removedWorkspaces: [],
        });
      } finally {
        chmodSync(managedSecretsRoot, 0o700);
      }
      expect(existsSync(join(staleAuth, 'credentials.json'))).toBe(true);
    }
  });

  it('strips sensitive QIANDU_* server secrets from inherited process env before applying acp.env', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      QIANDU_MASTER_KEY: 'super-secret-master-key-hex',
      QIANDU_OWNER_PASSWORD: 'owner-password-123!',
      QIANDU_OWNER_USERNAME: 'owner-admin',
      QIANDU_SESSION_SECRET: 'sess-secret-999',
      QIANDU_API_TOKEN: 'api-token-888',
      QIANDU_CUSTOM_CREDENTIAL: 'cred-777',
      QIANDU_AUTH_MODE: 'password',
      NON_SECRET_HOST_VAR: 'keep-me',
    };

    const childEnv = buildChildProcessEnv({
      baseEnv,
      parsedEnv: parseAcpEnv('QIANDU_OWNER_USERNAME=explicit-child-override'),
      authHomeAbsPath: '/tmp/qiandu-auth-strip',
      driver: 'agy',
    });

    expect(childEnv.QIANDU_MASTER_KEY).toBeUndefined();
    expect(childEnv.QIANDU_OWNER_PASSWORD).toBeUndefined();
    expect(childEnv.QIANDU_SESSION_SECRET).toBeUndefined();
    expect(childEnv.QIANDU_API_TOKEN).toBeUndefined();
    expect(childEnv.QIANDU_CUSTOM_CREDENTIAL).toBeUndefined();
    expect(childEnv.QIANDU_AUTH_MODE).toBeUndefined();
    // Explicit acp.env entry applied AFTER stripping is preserved.
    expect(childEnv.QIANDU_OWNER_USERNAME).toBe('explicit-child-override');
    // Isolated auth home variable is still set for the child.
    expect(childEnv.QIANDU_ACP_AUTH_HOME).toBe('/tmp/qiandu-auth-strip');
    expect(childEnv.NON_SECRET_HOST_VAR).toBe('keep-me');
    // Host baseEnv is never mutated.
    expect(baseEnv.QIANDU_MASTER_KEY).toBe('super-secret-master-key-hex');
  });

  it('only registers sensitive acp.env values (>= 8 chars) and proxy URL credentials with SecretRedactor without bricking JSON tokens', () => {
    const cipher = createSecretCipher(Buffer.alloc(32, 7));
    const redactor = createSecretRedactor();
    const parsed = parseAcpEnv(`
      DEBUG=true
      FEATURE_FLAG=false
      EMPTY_LIKE=null
      NODE_ENV=production
      NO_PROXY=localhost,127.0.0.1
      SHORT_API_KEY=abc1234
      COMMON_API_KEY=localhost
      REAL_API_TOKEN=tok-live-secret-998877
      HTTP_PROXY=http://alice:proxy-pass-7788@127.0.0.1:7890
      HTTPS_PROXY=http://127.0.0.1:7890
    `);

    const encrypted = encryptAcpEnv('agy-redact', parsed, cipher, redactor);
    expect(encrypted).toBeTruthy();

    // JSON booleans/null/loopback MUST remain uncorrupted!
    const sampleJson = JSON.stringify({
      ok: true,
      enabled: true,
      disabled: false,
      accountLabel: null,
      host: 'localhost',
      ip: '127.0.0.1',
      env: 'production',
    });
    expect(redactor.redact(sampleJson)).toBe(sampleJson);
    expect(redactor.redactKnownSecrets(sampleJson)).toBe(sampleJson);
    expect(JSON.parse(redactor.redact(sampleJson))).toEqual(
      JSON.parse(sampleJson),
    );

    // Genuine sensitive values (>= 8 chars) & proxy credentials ARE redacted.
    expect(
      redactor.redactKnownSecrets('leak tok-live-secret-998877'),
    ).not.toContain('tok-live-secret-998877');
    expect(redactor.redactKnownSecrets('leak proxy-pass-7788')).not.toContain(
      'proxy-pass-7788',
    );
    expect(redactor.redactKnownSecrets('leak abc1234')).toContain('abc1234');

    // Fresh redactor via decryptAcpEnv obeys identical safe registration rules.
    const restartedRedactor = createSecretRedactor();
    decryptAcpEnv('agy-redact', encrypted, cipher, restartedRedactor);
    expect(restartedRedactor.redact(sampleJson)).toBe(sampleJson);
    expect(
      restartedRedactor.redactKnownSecrets('leak tok-live-secret-998877'),
    ).not.toContain('tok-live-secret-998877');
    expect(
      restartedRedactor.redactKnownSecrets('leak proxy-pass-7788'),
    ).not.toContain('proxy-pass-7788');
  });
});
