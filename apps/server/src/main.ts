import { loadServerConfig, resolveAppRoot, type LogLevel } from './config.ts';
import { createQianduServer, type ServerLogger } from './http/server.ts';
import {
  createSecretRedactor,
  type SecretRedactor,
} from './secrets/redaction.ts';

const LOG_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function createConsoleLogger(logLevel: LogLevel): ServerLogger {
  const minPriority = LOG_PRIORITY[logLevel];
  return {
    debug(message: string) {
      if (minPriority <= LOG_PRIORITY.debug) {
        console.debug(message);
      }
    },
    info(message: string) {
      if (minPriority <= LOG_PRIORITY.info) {
        console.info(message);
      }
    },
    warn(message: string) {
      if (minPriority <= LOG_PRIORITY.warn) {
        console.warn(message);
      }
    },
    error(message: string) {
      console.error(message);
    },
  };
}

function createEnvBootstrapRedactor(
  env: Readonly<Record<string, string | undefined>>,
): SecretRedactor {
  return createSecretRedactor([
    ...(env.QIANDU_MASTER_KEY ? [env.QIANDU_MASTER_KEY] : []),
    ...(env.QIANDU_OWNER_PASSWORD ? [env.QIANDU_OWNER_PASSWORD] : []),
  ]);
}

let activeRedactor: SecretRedactor = createEnvBootstrapRedactor(process.env);

async function main(): Promise<void> {
  const appRoot = resolveAppRoot(import.meta.url);
  const config = loadServerConfig(process.env, appRoot);
  const logger = createConsoleLogger(config.logLevel);

  const capabilityCatalogRegistry =
    process.env.QIANDU_PI_CATALOG_REGISTRY_URL?.trim() ||
    'https://registry.npmjs.org';
  const server = createQianduServer({
    ...config,
    logger,
    capabilityCatalog: {
      registryUrl: capabilityCatalogRegistry,
      autoCheck: true,
    },
  });
  activeRedactor = server.getRedactor();

  const address = await server.start();
  const db = server.getDatabase();

  logger.info?.(
    activeRedactor.redact(
      `[qiandu] listening on ${address.url} (authMode=${config.authMode}, schemaVersion=${db?.schemaVersion ?? 0})`,
    ),
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info?.(`[qiandu] received ${signal}, shutting down...`);
    void server.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error(
          `[qiandu] error during shutdown: ${activeRedactor.redactError(error)}`,
        );
        process.exit(1);
      },
    );
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(
    `[qiandu] failed to start: ${activeRedactor.redactError(error)}`,
  );
  process.exit(1);
});
