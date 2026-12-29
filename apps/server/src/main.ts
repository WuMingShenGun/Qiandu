import { loadServerConfig, resolveAppRoot, type LogLevel } from './config.ts';
import { isLoopbackHost } from './http/host-safety.ts';
import { createQianduServer, type ServerLogger } from './http/server.ts';
import {
  createSecretRedactor,
  type SecretRedactor,
} from './secrets/redaction.ts';
import {
  createHostUpdateStore,
  parseHostUpdateStateMessage,
} from './system/host-update-store.ts';
import {
  createHostLanStore,
  parseHostLanStateMessage,
} from './system/host-lan-store.ts';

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

function sendIpcMessage(message: unknown): void {
  if (typeof process.send !== 'function') {
    return;
  }
  try {
    process.send(message);
  } catch {
    // Parent IPC channel is already closed; nothing left to notify.
  }
}

async function main(): Promise<void> {
  const appRoot = resolveAppRoot(import.meta.url);
  const config = loadServerConfig(process.env, appRoot);
  const logger = createConsoleLogger(config.logLevel);

  const capabilityCatalogRegistry =
    process.env.QIANDU_PI_CATALOG_REGISTRY_URL?.trim() ||
    'https://registry.npmjs.org';
  const hasIpc = typeof process.send === 'function';
  const hostUpdateStore = createHostUpdateStore();
  const hostLanStore = createHostLanStore();
  const server = createQianduServer({
    ...config,
    appRoot,
    logger,
    hostUpdateStore,
    hostLanStore,
    ...(hasIpc
      ? {
          migrationHooks: {
            beforeMigrations({ fromVersion, toVersion }) {
              sendIpcMessage({
                channel: 'qiandu:lifecycle',
                status: 'migrating',
                fromVersion,
                toVersion,
              });
            },
            afterMigrations({ fromVersion, toVersion }) {
              sendIpcMessage({
                channel: 'qiandu:lifecycle',
                status: 'migration_done',
                fromVersion,
                toVersion,
              });
            },
          },
        }
      : {}),
    capabilityCatalog: {
      registryUrl: capabilityCatalogRegistry,
      autoCheck: true,
    },
  });
  activeRedactor = server.getRedactor();

  let unsubscribeHostUpdateAction: (() => void) | null = null;
  let unsubscribeHostLanAction: (() => void) | null = null;
  let started = false;
  let shuttingDown = false;
  let pendingShutdownSignal: string | null = null;
  const performStop = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    unsubscribeHostUpdateAction?.();
    unsubscribeHostUpdateAction = null;
    unsubscribeHostLanAction?.();
    unsubscribeHostLanAction = null;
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
  const shutdown = (signal: string) => {
    if (shuttingDown || pendingShutdownSignal !== null) {
      return;
    }
    if (!started) {
      pendingShutdownSignal = signal;
      logger.info?.(
        `[qiandu] received ${signal} during startup; shutting down once start finishes...`,
      );
      return;
    }
    performStop(signal);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  if (hasIpc) {
    unsubscribeHostUpdateAction = hostUpdateStore.onAction((action) => {
      sendIpcMessage({ channel: 'qiandu:host-update-action', action });
    });
    unsubscribeHostLanAction = hostLanStore.onAction((request) => {
      sendIpcMessage({
        channel: 'qiandu:host-lan-action',
        action: request.action,
        ...(request.password !== undefined
          ? { password: request.password }
          : {}),
      });
    });
    process.on('message', (message: unknown) => {
      if (typeof message !== 'object' || message === null) {
        return;
      }
      if (
        'type' in message &&
        (message as { type?: unknown }).type === 'qiandu:shutdown'
      ) {
        shutdown('ipc:qiandu:shutdown');
        return;
      }
      if ('channel' in message) {
        const channel = (message as { channel?: unknown }).channel;
        if (channel === 'qiandu:host-update') {
          const parsed = parseHostUpdateStateMessage(message);
          if (parsed === null) {
            logger.warn(
              '[qiandu] ignoring invalid qiandu:host-update IPC payload',
            );
            return;
          }
          hostUpdateStore.set({
            ...parsed,
            message:
              typeof parsed.message === 'string'
                ? activeRedactor.redact(parsed.message)
                : null,
          });
          return;
        }
        if (channel === 'qiandu:host-lan') {
          const parsed = parseHostLanStateMessage(message);
          if (parsed === null) {
            logger.warn(
              '[qiandu] ignoring invalid qiandu:host-lan IPC payload',
            );
            return;
          }
          hostLanStore.set({
            ...parsed,
            lastError:
              typeof parsed.lastError === 'string'
                ? activeRedactor.redact(parsed.lastError)
                : null,
          });
          return;
        }
        if (channel === 'qiandu:request-loopback-pair-token') {
          const rawRequestId = (message as { requestId?: unknown }).requestId;
          const requestId =
            typeof rawRequestId === 'string' ? rawRequestId : undefined;
          const auth = server.getAuthService();
          const addr = server.getAddress();
          if (
            auth &&
            addr &&
            (config.authMode !== 'password' || auth.hasOwnerCredential())
          ) {
            const minted = auth.createLoopbackPairingToken();
            sendIpcMessage({
              channel: 'qiandu:loopback-pair-token',
              ...(requestId !== undefined ? { requestId } : {}),
              rawToken: minted.rawToken,
              pairingUrl: `${addr.url}/#pair=${minted.rawToken}`,
              expiresAtMs: minted.expiresAtMs,
            });
          } else {
            sendIpcMessage({
              channel: 'qiandu:loopback-pair-token',
              ...(requestId !== undefined ? { requestId } : {}),
              error: 'Owner credential is not initialized.',
            });
          }
          return;
        }
        logger.warn(
          `[qiandu] ignoring invalid IPC channel: ${String(channel)}`,
        );
      }
    });
    process.once('disconnect', () => shutdown('ipc:disconnect'));
  }

  const address = await server.start();
  started = true;
  if (pendingShutdownSignal !== null) {
    performStop(pendingShutdownSignal);
    return;
  }

  const db = server.getDatabase();
  const schemaVersion = db?.schemaVersion ?? 0;

  logger.info?.(
    activeRedactor.redact(
      `[qiandu] listening on ${address.url} (authMode=${config.authMode}, schemaVersion=${schemaVersion})`,
    ),
  );

  if (hasIpc) {
    sendIpcMessage({
      type: 'qiandu:ready',
      host: address.host,
      port: address.port,
      url: address.url,
      authMode: config.authMode,
      schemaVersion,
    });
    const auth = server.getAuthService();
    if (
      config.authMode === 'password' &&
      !isLoopbackHost(config.host) &&
      auth?.hasOwnerCredential()
    ) {
      const minted = auth.createLoopbackPairingToken();
      sendIpcMessage({
        channel: 'qiandu:loopback-pair-token',
        rawToken: minted.rawToken,
        pairingUrl: `${address.url}/#pair=${minted.rawToken}`,
        expiresAtMs: minted.expiresAtMs,
      });
    }
  }
}

main().catch((error: unknown) => {
  console.error(
    `[qiandu] failed to start: ${activeRedactor.redactError(error)}`,
  );
  process.exit(1);
});
