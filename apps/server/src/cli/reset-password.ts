import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSystemClock, type Clock } from '@qiandu/shared';
import { createAuthService } from '../auth/auth-service.ts';
import { loadServerConfig } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';

interface ResetPasswordTokenCliOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly appRoot?: string;
  readonly clock?: Clock;
  readonly stdout?: (line: string) => void;
}

interface ResetPasswordTokenCliResult {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: string;
}

function resolveDefaultAppRoot(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const override = env.QIANDU_APP_ROOT?.trim();
  if (override) {
    return resolve(override);
  }
  // Module resides at <appRoot>/apps/server/{src|dist}/cli/reset-password.{ts|js}
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, '..', '..', '..', '..');
}

export function runResetPasswordTokenCli(
  options?: ResetPasswordTokenCliOptions,
): ResetPasswordTokenCliResult {
  const env = options?.env ?? process.env;
  const appRoot = options?.appRoot ?? resolveDefaultAppRoot(env);
  const clock = options?.clock ?? createSystemClock();
  const stdout = options?.stdout ?? ((line: string) => console.log(line));

  const config = loadServerConfig(env, appRoot);
  if (config.authMode !== 'password') {
    throw new Error(
      'Cannot issue password reset token when AUTH_MODE=none. Switch QIANDU_AUTH_MODE=password first.',
    );
  }

  const dataDir = initializeDataDir(config.dataDir);
  const handle = openDatabase({ dataDir, clock });

  try {
    const auth = createAuthService({
      db: handle.db,
      clock,
      authMode: config.authMode,
    });
    const issued = auth.createPasswordResetToken();

    stdout(
      `[qiandu] One-time password reset token (valid for 15 minutes, expires at ${issued.expiresAt}):`,
    );
    stdout(issued.token);

    return issued;
  } finally {
    handle.close();
  }
}

function isDirectCliExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  return resolve(entryPath) === resolve(fileURLToPath(import.meta.url));
}

if (isDirectCliExecution()) {
  try {
    runResetPasswordTokenCli();
  } catch (error) {
    const redactor = createSecretRedactor([
      ...(process.env.QIANDU_MASTER_KEY ? [process.env.QIANDU_MASTER_KEY] : []),
      ...(process.env.QIANDU_OWNER_PASSWORD
        ? [process.env.QIANDU_OWNER_PASSWORD]
        : []),
    ]);
    console.error(
      `[qiandu] failed to issue password reset token: ${redactor.redactError(error)}`,
    );
    process.exit(1);
  }
}
