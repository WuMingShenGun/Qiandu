const QIANDU_ENV_KEY = /^QIANDU_/i;

/**
 * Builds the environment for third-party child processes (pnpm, electron-builder)
 * without inheriting any QIANDU_* server configuration or secrets.
 */
export function stripQianduEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !QIANDU_ENV_KEY.test(name)),
  );
}
