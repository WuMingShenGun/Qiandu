import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from 'node:https';
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  API_ROUTES,
  BACKUP_API_ROUTES,
  createSystemClock,
  type ApiErrorBody,
  type Clock,
  type LocalPpocrTier,
  type LocalPpocrTierManifest,
  type PurgeExpiredBooksResponse,
} from '@qiandu/shared';
import { executeAcpModelCall } from '../acp/acp-adapter.ts';
import {
  createAcpAuthService,
  type AcpAuthService,
} from '../acp/acp-auth-service.ts';
import type { LoginInvocationResolver } from '../acp/acp-login-runner.ts';
import type { UsageInvocationResolver } from '../acp/acp-usage.ts';
import {
  createAcpProcessManager,
  type AcpProcessManager,
} from '../acp/acp-process-manager.ts';
import {
  AuthServiceError,
  createAuthService,
  type AuthService,
} from '../auth/auth-service.ts';
import {
  CapabilitiesBookNotFoundError,
  createCapabilitiesService,
  type CapabilitiesService,
} from '../capabilities/capabilities-service.ts';
import { APP_VERSION, resolveAppRoot, type ServerConfig } from '../config.ts';
import {
  createCognitiveArchetypeService,
  type CognitiveArchetypeService,
} from '../cognitive/cognitive-archetype-service.ts';
import {
  createPrepOrchestrator,
  type PrepOrchestrator,
} from '../cognitive/prep-orchestrator.ts';
import { verifyPromptRegistry } from '../cognitive/prompt-registry.ts';
import {
  createReflectiveEntryService,
  type ReflectiveEntryService,
} from '../cognitive/reflective-entry-service.ts';
import { createChatService, type ChatService } from '../chat/chat-service.ts';
import {
  createCompanionService,
  type CompanionService,
} from '../cognitive/companion-service.ts';
import {
  BackupRestoreError,
  createBackupRestoreService,
  type BackupRestoreService,
  type BackupRestoreTestHooks,
} from '../backup/backup-restore-service.ts';
import {
  openDatabase,
  type DatabaseMigration,
  type QianduDatabase,
  withImmediateTransaction,
} from '../db/database.ts';
import {
  createDatabaseHolder,
  type DatabaseHolder,
} from '../db/database-holder.ts';
import { LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import {
  createParseJobQueue,
  type ParseJobQueue,
  type ParseQueueHooks,
} from '../jobs/parse-job-queue.ts';
import { createSseHub, type SseHub } from '../jobs/sse-hub.ts';
import {
  LibraryServiceError,
  createBookService,
  type BookService,
} from '../library/book-service.ts';
import {
  isFragmentedUnhierarchicalOutline,
  mergeFragmentedFlatChapters,
} from '../library/chapter-granularity.ts';
import {
  parseEpubBuffer,
  persistParsedEpubBook,
} from '../library/epub-parser.ts';
import { recognizeBookChaptersWithAi } from '../cognitive/chapter-recognition.ts';
import { rebuildBookPageBlocks } from '../library/pdf-reflow-builder.ts';
import { createRegionCropService } from '../notes/region-crop-service.ts';
import type { rasterizePdfPage } from '../ocr/pdf-rasterizer.ts';
import { createNoteService, type NoteService } from '../notes/note-service.ts';
import {
  createOfflineSyncService,
  type OfflineSyncService,
} from '../offline/offline-sync-service.ts';
import {
  createNoteBackgroundAiService,
  type NoteBackgroundAiService,
} from '../notes/note-background-ai-service.ts';
import {
  createHybridRetrievalService,
  type HybridRetrievalService,
} from '../retrieval/hybrid-retrieval.ts';
import {
  createEmbeddingService,
  type EmbeddingService,
} from '../retrieval/embedding-index.ts';
import { createEmbeddingRouter } from './embedding-router.ts';
import { createWebSearchRouter } from './web-search-router.ts';
import {
  createWebSearchService,
  type WebSearchService,
} from '../retrieval/web-search.ts';
import {
  createCapabilityCatalogService,
  type CapabilityCatalogService,
} from '../models/capability-catalog-service.ts';
import {
  createModelCatalogService,
  type ModelCatalogService,
} from '../models/catalog-service.ts';
import { knownModelCapabilities } from '../models/model-capabilities.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  createModelGatewayService,
  type ModelGatewayService,
  type SleepFn,
} from '../models/gateway-service.ts';
import {
  createProtocolProbeService,
  type ProtocolProbeService,
} from '../models/probe-service.ts';
import { createLocalPpocrAdapter } from '../ocr/local-ppocr-adapter.ts';
import {
  createLocalPpocrModelManager,
  type LocalPpocrModelManager,
} from '../ocr/local-ppocr-model-manager.ts';
import {
  OcrServiceError,
  createOcrConfigService,
  type OcrConfigService,
} from '../ocr/ocr-config-service.ts';
import type { OcrEngine, OcrEngineRegistry } from '../ocr/ocr-engine.ts';
import { createMinerUAdapter } from '../ocr/mineru-adapter.ts';
import { createPaddleOcrAdapter } from '../ocr/paddleocr-adapter.ts';
import { createVisionOcrAdapter } from '../ocr/vision-ocr-adapter.ts';
import { createSecretCipher, type SecretCipher } from '../secrets/crypto.ts';
import {
  loadOrCreateMasterKey,
  type MasterKeyHandle,
} from '../secrets/master-key.ts';
import {
  createLocalTlsCa,
  type LocalTlsCa,
  type LocalTlsCaOptions,
} from '../secrets/local-tls-ca.ts';
import {
  createSecretRedactor,
  type SecretRedactor,
} from '../secrets/redaction.ts';
import { initializeDataDir, type DataDirLayout } from '../storage/data-dir.ts';
import {
  createHostUpdateStore,
  type HostUpdateStore,
} from '../system/host-update-store.ts';
import {
  createHostLanStore,
  type HostLanStore,
} from '../system/host-lan-store.ts';
import { createAcpRouter } from './acp-router.ts';
import { createApiRouter } from './api-router.ts';
import { isLoopbackHost } from './host-safety.ts';
import { JsonBodyError } from './json-body.ts';
import {
  createUsageAnalyticsService,
  type UsageAnalyticsService,
} from '../models/usage-analytics-service.ts';
import { createModelsRouter } from './models-router.ts';

export interface ServerLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type QianduServerOptions = Pick<
  ServerConfig,
  | 'host'
  | 'port'
  | 'dataDir'
  | 'webDistDir'
  | 'authMode'
  | 'promptsDir'
  | 'pdfjsAssetsDir'
  | 'pdftoppmPath'
  | 'localOcrBinPath'
  | 'localOcrModelDir'
> & {
  readonly appVersion?: string;
  readonly appRoot?: string;
  readonly httpCloseGraceMs?: number;
  readonly clock?: Clock;
  readonly migrations?: readonly DatabaseMigration[];
  readonly migrationHooks?: {
    beforeMigrations?(info: { fromVersion: number; toVersion: number }): void;
    afterMigrations?(info: { fromVersion: number; toVersion: number }): void;
  };
  readonly hostUpdateStore?: HostUpdateStore;
  readonly hostLanStore?: HostLanStore;
  readonly masterKey?: string;
  readonly ownerUsername?: string;
  readonly ownerPassword?: string;
  readonly externalHttpsUrl?: string;
  readonly localTlsCa?: Omit<LocalTlsCaOptions, 'dataDir'>;
  readonly sessionTtlMs?: number;
  readonly logger?: ServerLogger;
  readonly extraRedactedSecrets?: readonly string[];
  readonly maxUploadBytes?: number;
  readonly maxBackupUploadBytes?: number;
  readonly backupTestHooks?: BackupRestoreTestHooks;
  readonly parseQueueHooks?: ParseQueueHooks;
  readonly regionRasterizer?: typeof rasterizePdfPage;
  readonly noteAiDebounceMs?: number;
  readonly ocrEngine?: OcrEngine;
  readonly ocrEngines?: OcrEngineRegistry;
  readonly localPpocrManifest?: Readonly<
    Record<LocalPpocrTier, LocalPpocrTierManifest>
  >;
  readonly purgeSweepIntervalMs?: number;
  readonly acpUsageRefreshIntervalMs?: number;
  readonly gateway?: {
    readonly defaultTimeoutMs?: number;
    readonly maxRetries?: number;
    readonly baseRetryDelayMs?: number;
    readonly maxRetryDelayMs?: number;
    readonly sleep?: SleepFn;
    readonly defaultTaskTypeLimit?: number;
    readonly probeTimeoutMs?: number;
  };
  readonly acp?: {
    readonly idleSweepIntervalMs?: number;
    readonly killGraceMs?: number;
    readonly initializeTimeoutMs?: number;
    readonly loginSessionTtlMs?: number;
    readonly resolveLoginInvocation?: LoginInvocationResolver;
    readonly usageTimeoutMs?: number;
    readonly resolveUsageInvocation?: UsageInvocationResolver;
  };
  readonly capabilityCatalog?: {
    readonly registryUrl?: string;
    readonly autoCheck?: boolean;
    readonly checkIntervalMs?: number;
    readonly staleAfterMs?: number;
    readonly requestTimeoutMs?: number;
  };
};

export interface ServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface MasterKeyMeta {
  readonly source: 'env' | 'file';
  readonly keyRelativePath?: string;
}

export interface QianduServer {
  start(): Promise<ServerAddress>;
  stop(): Promise<void>;
  getAddress(): ServerAddress | null;
  getDataDir(): DataDirLayout | null;
  getDatabase(): QianduDatabase | null;
  getClock(): Clock;
  getSecretCipher(): SecretCipher | null;
  getMasterKeyMeta(): MasterKeyMeta | null;
  getRedactor(): SecretRedactor;
  getBookService(): BookService | null;
  getParseJobQueue(): ParseJobQueue | null;
  getPrepOrchestrator(): PrepOrchestrator | null;
  getOcrConfigService(): OcrConfigService | null;
  getNoteService(): NoteService | null;
  getGatewayService(): ModelGatewayService | null;
  getHybridRetrievalService(): HybridRetrievalService | null;
  getWebSearchService(): WebSearchService | null;
  getAcpProcessManager(): AcpProcessManager | null;
  getCapabilityCatalogService(): CapabilityCatalogService | null;
  getHostUpdateStore(): HostUpdateStore;
  getHostLanStore(): HostLanStore;
  getAuthService(): AuthService | null;
  getBackupRestoreService(): BackupRestoreService | null;
  sweepIdleAcpProcesses(): Promise<string[]>;
  purgeExpiredBooks(): PurgeExpiredBooksResponse;
}

export const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.icc': 'application/vnd.iccprofile',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const MIME_TYPES = STATIC_MIME_TYPES;

const DEFAULT_PURGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_ACP_USAGE_REFRESH_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes
const DEFAULT_HTTP_CLOSE_GRACE_MS = 1000;

function closeMuxServer(
  muxServer: NetServer,
  plainHttpServer: Server | null,
  tlsServer: HttpsServer | null,
  sockets: Set<Socket>,
  idleHttpSockets: Set<Socket>,
  graceMs: number,
): Promise<void> {
  return new Promise<void>((resolveClose, rejectClose) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const settle = (error?: Error | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }
      if (error) {
        rejectClose(error);
      } else {
        resolveClose();
      }
    };

    muxServer.close((error) => {
      settle(error);
    });
    // Sockets are handed to plainHttpServer/tlsServer via emit('connection'),
    // so Node never initializes server[kConnections] and closeIdleConnections()
    // on those sub-servers is a no-op. Destroy tracked idle HTTP/TLS sockets
    // directly while allowing in-flight requests and stalled sockets up to
    // graceMs to finish cleanly.
    plainHttpServer?.closeIdleConnections?.();
    tlsServer?.closeIdleConnections?.();
    for (const socket of idleHttpSockets) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    idleHttpSockets.clear();
    const closeRemainingConnections = (): void => {
      plainHttpServer?.closeAllConnections?.();
      tlsServer?.closeAllConnections?.();
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
    };
    if (graceMs <= 0) {
      closeRemainingConnections();
    } else {
      graceTimer = setTimeout(closeRemainingConnections, graceMs);
      graceTimer.unref?.();
    }
  });
}

const DEFAULT_LOGGER: ServerLogger = {
  debug: (msg) => console.debug(msg),
  info: (msg) => console.info(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

function isOutsideBase(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function sendJsonRaw(
  res: ServerResponse,
  statusCode: number,
  body: string,
  options?: {
    readonly headOnly?: boolean;
    readonly extraHeaders?: OutgoingHttpHeaders;
  },
): void {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(options?.extraHeaders ?? {}),
  });
  if (options?.headOnly) {
    res.end();
    return;
  }
  res.end(body);
}

function verifyRealPathInsideRoot(
  realWebDistRoot: string,
  candidatePath: string,
): { status: 'ok'; filePath: string } | { status: 'forbidden' } {
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidatePath);
  } catch {
    return { status: 'forbidden' };
  }

  if (isOutsideBase(realWebDistRoot, realCandidate)) {
    return { status: 'forbidden' };
  }
  return { status: 'ok', filePath: realCandidate };
}

function resolveSafeStaticFile(
  webDistRoot: string,
  rawPathname: string,
):
  | { status: 'ok'; filePath: string }
  | { status: 'forbidden' }
  | { status: 'missing' } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { status: 'forbidden' };
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    return { status: 'forbidden' };
  }

  const segments = decoded.split('/');
  if (segments.some((segment) => segment === '..')) {
    return { status: 'forbidden' };
  }

  const stripped = decoded.replace(/^\/+/, '');
  const requestedPath = stripped === '' ? 'index.html' : stripped;
  const candidate = resolve(webDistRoot, requestedPath);
  if (isOutsideBase(webDistRoot, candidate)) {
    return { status: 'forbidden' };
  }

  if (!existsSync(webDistRoot)) {
    return { status: 'missing' };
  }
  const realWebDistRoot = realpathSync(webDistRoot);

  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return verifyRealPathInsideRoot(realWebDistRoot, candidate);
  }

  // SPA navigation fallback for routes without a file extension.
  if (extname(requestedPath) === '') {
    const indexPath = resolve(webDistRoot, 'index.html');
    if (existsSync(indexPath) && statSync(indexPath).isFile()) {
      return verifyRealPathInsideRoot(realWebDistRoot, indexPath);
    }
  }

  return { status: 'missing' };
}

function serveStaticAsset(
  res: ServerResponse,
  webDistRoot: string,
  pathname: string,
  headOnly: boolean,
): void {
  const resolution = resolveSafeStaticFile(webDistRoot, pathname);
  if (resolution.status === 'forbidden') {
    res.writeHead(403, {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    res.end(headOnly ? undefined : 'Forbidden');
    return;
  }

  if (resolution.status === 'missing') {
    const hasIndex = existsSync(resolve(webDistRoot, 'index.html'));
    const statusCode = hasIndex ? 404 : 503;
    const message = hasIndex
      ? 'Not Found'
      : 'Web frontend bundle not built yet. Run "pnpm build" first.';
    res.writeHead(statusCode, {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    res.end(headOnly ? undefined : message);
    return;
  }

  const ext = extname(resolution.filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const content = readFileSync(resolution.filePath);
  const cacheControl =
    ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';

  res.writeHead(200, {
    'content-type': contentType,
    'content-length': content.byteLength,
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(content);
}

export function createQianduServer(options: QianduServerOptions): QianduServer {
  const clock = options.clock ?? createSystemClock();
  const appVersion = options.appVersion ?? APP_VERSION;
  const appRoot = options.appRoot ?? resolveAppRoot();
  const httpCloseGraceMs = Math.max(
    0,
    options.httpCloseGraceMs ?? DEFAULT_HTTP_CLOSE_GRACE_MS,
  );
  const webDistRoot = resolve(options.webDistDir);
  const hostUpdateStore = options.hostUpdateStore ?? createHostUpdateStore();
  const hostLanStore = options.hostLanStore ?? createHostLanStore();
  const rawLogger = options.logger ?? DEFAULT_LOGGER;
  const redactor = createSecretRedactor(options.extraRedactedSecrets);

  redactor.register(options.masterKey);
  redactor.register(options.ownerPassword);

  const logger: ServerLogger = {
    debug: (message) => rawLogger.debug?.(redactor.redact(message)),
    info: (message) => rawLogger.info?.(redactor.redact(message)),
    warn: (message) => rawLogger.warn(redactor.redact(message)),
    error: (message) => rawLogger.error(redactor.redact(message)),
  };

  let httpServer: Server | null = null;
  let httpsServer: HttpsServer | null = null;
  let muxServer: NetServer | null = null;
  const muxSockets = new Set<Socket>();
  const idleHttpSockets = new Set<Socket>();
  const activeSocketRequests = new Map<Socket, number>();
  const trackedHttpSockets = new WeakSet<Socket>();
  let isStopping = false;
  let localTlsCa: LocalTlsCa | null = null;
  let dataDir: DataDirLayout | null = null;
  let database: QianduDatabase | null = null;
  let dbHolder: DatabaseHolder | null = null;
  let backupRestoreService: BackupRestoreService | null = null;
  let activeNonRestoreRequests = 0;
  const drainWaiters: Array<() => void> = [];
  let authService: AuthService | null = null;
  let capabilitiesService: CapabilitiesService | null = null;
  let bookService: BookService | null = null;
  let sseHub: SseHub | null = null;
  let parseJobQueue: ParseJobQueue | null = null;
  let cognitiveArchetypeService: CognitiveArchetypeService | null = null;
  let prepOrchestrator: PrepOrchestrator | null = null;
  let reflectiveEntryService: ReflectiveEntryService | null = null;
  let chatService: ChatService | null = null;
  let companionService: CompanionService | null = null;
  let catalogService: ModelCatalogService | null = null;
  let capabilityCatalogService: CapabilityCatalogService | null = null;
  let probeService: ProtocolProbeService | null = null;
  let gatewayService: ModelGatewayService | null = null;
  let usageAnalyticsService: UsageAnalyticsService | null = null;
  let ocrConfigService: OcrConfigService | null = null;
  let localPpocrModelManager: LocalPpocrModelManager | null = null;
  let noteService: NoteService | null = null;
  let noteBackground: NoteBackgroundAiService | null = null;
  let offlineSyncService: OfflineSyncService | null = null;
  let retrieval: HybridRetrievalService | null = null;
  let embedding: EmbeddingService | null = null;
  let webSearch: WebSearchService | null = null;
  let acpProcessManager: AcpProcessManager | null = null;
  let acpAuthService: AcpAuthService | null = null;
  let masterKeyHandle: MasterKeyHandle | null = null;
  let secretCipher: SecretCipher | null = null;
  let boundAddress: ServerAddress | null = null;
  let purgeSweepTimer: ReturnType<typeof setInterval> | null = null;
  let acpUsageRefreshTimer: ReturnType<typeof setInterval> | null = null;

  function stopPurgeSweepTimer(): void {
    if (purgeSweepTimer !== null) {
      clearInterval(purgeSweepTimer);
      purgeSweepTimer = null;
    }
  }

  function stopAcpUsageRefreshTimer(): void {
    if (acpUsageRefreshTimer !== null) {
      clearInterval(acpUsageRefreshTimer);
      acpUsageRefreshTimer = null;
    }
  }

  function sendJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    opts?: {
      readonly headOnly?: boolean;
      readonly extraHeaders?: OutgoingHttpHeaders;
      readonly redactMode?: 'full' | 'known-only';
    },
  ): void {
    const body = JSON.stringify(payload, (_field, value: unknown) => {
      if (typeof value !== 'string') return value;
      return opts?.redactMode === 'known-only'
        ? redactor.redactKnownSecrets(value)
        : redactor.redact(value);
    });
    sendJsonRaw(res, statusCode, body, opts);
  }

  function sendError(
    res: ServerResponse,
    statusCode: number,
    body: ApiErrorBody,
    opts?: {
      readonly headOnly?: boolean;
      readonly extraHeaders?: OutgoingHttpHeaders;
    },
  ): void {
    const safeBody: ApiErrorBody = {
      error: {
        ...body.error,
        message: redactor.redact(body.error.message),
      },
    };
    sendJson(res, statusCode, safeBody, opts);
  }

  function sendDomainError(
    res: ServerResponse,
    error: unknown,
    headOnly: boolean,
  ): void {
    if (res.headersSent) {
      logger.error(
        `[qiandu] request failed after headers sent: ${redactor.redactError(error)}`,
      );
      if (!res.destroyed) {
        res.destroy(error instanceof Error ? error : undefined);
      }
      return;
    }

    if (error instanceof AuthServiceError) {
      const extraHeaders: OutgoingHttpHeaders = {};
      if (error.retryAfterSeconds !== undefined) {
        extraHeaders['retry-after'] = String(error.retryAfterSeconds);
      }
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: error.code,
            category: 'auth',
            message: error.message,
            retryable: error.retryable,
            ...(error.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
            ...(error.lockedUntil !== undefined
              ? { lockedUntil: error.lockedUntil }
              : {}),
          },
        },
        { headOnly, extraHeaders },
      );
      return;
    }

    if (error instanceof CapabilitiesBookNotFoundError) {
      sendError(
        res,
        404,
        {
          error: {
            code: 'NOT_FOUND',
            category: 'network',
            message: error.message,
            retryable: false,
          },
        },
        { headOnly },
      );
      return;
    }

    if (error instanceof LibraryServiceError) {
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: error.code,
            category: error.category,
            message: error.message,
            retryable: error.retryable,
            ...(error.reason !== undefined ? { reason: error.reason } : {}),
          },
        },
        { headOnly },
      );
      return;
    }

    if (error instanceof ModelServiceError) {
      const extraHeaders: OutgoingHttpHeaders = {};
      if (error.retryAfterSeconds !== undefined) {
        extraHeaders['retry-after'] = String(error.retryAfterSeconds);
      }
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: error.code,
            category: error.category,
            message: error.message,
            retryable: error.retryable,
            ...(error.requestId !== undefined
              ? { requestId: error.requestId }
              : {}),
            ...(error.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
            ...(error.canSwitchModel !== undefined
              ? { canSwitchModel: error.canSwitchModel }
              : {}),
            ...(error.reason ? { reason: error.reason } : {}),
          },
        },
        { headOnly, extraHeaders },
      );
      return;
    }

    if (error instanceof OcrServiceError) {
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: error.code,
            category: error.category,
            message: error.message,
            retryable: error.retryable,
          },
        },
        { headOnly },
      );
      return;
    }

    if (error instanceof BackupRestoreError) {
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: error.code,
            category: error.category,
            message: error.message,
            retryable: error.retryable,
          },
        },
        { headOnly },
      );
      return;
    }

    if (error instanceof JsonBodyError) {
      sendError(
        res,
        error.statusCode,
        {
          error: {
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: error.message,
            retryable: false,
          },
        },
        { headOnly },
      );
      return;
    }

    logger.error(`[qiandu] request failed: ${redactor.redactError(error)}`);
    sendError(
      res,
      500,
      {
        error: {
          code: 'INTERNAL_ERROR',
          category: 'network',
          message: 'Internal server error.',
          retryable: false,
        },
      },
      { headOnly },
    );
  }

  const handleModelsRoute = createModelsRouter({
    getCatalogService: () => catalogService,
    getCapabilityCatalogService: () => capabilityCatalogService,
    getProbeService: () => probeService,
    getGatewayService: () => gatewayService,
    getUsageAnalyticsService: () => usageAnalyticsService,
    deleteAcpProvider: (providerId) =>
      acpAuthService
        ? acpAuthService.deleteProvider(providerId)
        : Promise.resolve(catalogService?.deleteProvider(providerId) ?? false),
    redactor,
    respond: { sendJson, sendError },
  });

  const handleAcpRoute = createAcpRouter({
    getAcpAuthService: () => acpAuthService,
    respond: { sendJson, sendError },
  });

  const embeddingRoute = createEmbeddingRouter(() => embedding, {
    sendJson,
    sendError,
  });
  const searchRoute = createWebSearchRouter(() => webSearch, {
    sendJson,
    sendError,
  });
  const handleApiRequest = createApiRouter({
    handleRetrievalRoute: async (...args) =>
      (await embeddingRoute(...args)) || searchRoute(...args),
    appVersion,
    authMode: options.authMode,
    clock,
    getSchemaVersion: () => database?.schemaVersion ?? 0,
    getSessionContext: () => (database ? { db: database.db, clock } : null),
    getLearningRuntime: () =>
      database && gatewayService
        ? {
            db: database.db,
            clock,
            appRoot,
            promptsDir: options.promptsDir,
            gateway: gatewayService,
          }
        : null,
    getAuthService: () => authService,
    getCapabilitiesService: () => capabilitiesService,
    getBookService: () => bookService,
    getParseJobQueue: () => parseJobQueue,
    getPrepOrchestrator: () => prepOrchestrator,
    getReflectiveEntryService: () => reflectiveEntryService,
    getChatService: () => chatService,
    getCompanionService: () => companionService,
    getSseHub: () => sseHub,
    getOcrConfigService: () => ocrConfigService,
    getLocalPpocrModelManager: () => localPpocrModelManager,
    getNoteService: () => noteService,
    getOfflineSyncService: () => offlineSyncService,
    getExportContext: () =>
      database && dataDir ? { db: database.db, dataDir, clock } : null,
    getHostUpdateStore: () => hostUpdateStore,
    getHostLanStore: () => hostLanStore,
    logInfo: (message) => logger.info?.(message),
    getBackupRestoreService: () => backupRestoreService,
    maxBackupUploadBytes: options.maxBackupUploadBytes,
    getLocalTlsCa: () => localTlsCa,
    getTlsStatusContext: () => ({
      port: boundAddress?.port ?? options.port,
      externalHttpsOrigin: options.externalHttpsUrl ?? null,
      host: options.host,
    }),
    maxUploadBytes: options.maxUploadBytes,
    handleModelsRoute,
    handleAcpRoute,
    respond: {
      sendJson,
      sendError,
      redactSse: (text) => redactor.redactKnownSecrets(text),
    },
  });

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const headOnly = method === 'HEAD';
    const rawUrl = req.url ?? '/';

    // Preserve raw percent-encoded path segments before URL normalization collapses "..".
    const rawPathPart = rawUrl.split('?')[0] ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      sendError(
        res,
        400,
        {
          error: {
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: 'Malformed request URL.',
            retryable: false,
          },
        },
        { headOnly },
      );
      return;
    }

    const pathname = url.pathname;

    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      const exemptFromDrain =
        pathname === API_ROUTES.health ||
        pathname === BACKUP_API_ROUTES.restoreStatus ||
        pathname === BACKUP_API_ROUTES.restoreBackup;
      if (!exemptFromDrain) {
        activeNonRestoreRequests += 1;
      }
      try {
        await handleApiRequest(
          req,
          res,
          method,
          pathname,
          url.searchParams,
          headOnly,
        );
      } catch (error) {
        sendDomainError(res, error, headOnly);
      } finally {
        if (!exemptFromDrain) {
          activeNonRestoreRequests = Math.max(0, activeNonRestoreRequests - 1);
          if (activeNonRestoreRequests === 0) {
            while (drainWaiters.length > 0) {
              drainWaiters.shift()!();
            }
          }
        }
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      });
      res.end('Method Not Allowed');
      return;
    }

    serveStaticAsset(res, webDistRoot, rawPathPart, headOnly);
  }

  function waitForActiveRequestsToDrain(timeoutMs = 5000): Promise<boolean> {
    if (activeNonRestoreRequests === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolveDrain) => {
      const timer = setTimeout(() => {
        const idx = drainWaiters.indexOf(onDrained);
        if (idx >= 0) {
          drainWaiters.splice(idx, 1);
        }
        resolveDrain(activeNonRestoreRequests === 0);
      }, timeoutMs);
      timer.unref?.();
      const onDrained = () => {
        clearTimeout(timer);
        resolveDrain(true);
      };
      drainWaiters.push(onDrained);
    });
  }

  async function quiesceRuntimeServices(): Promise<void> {
    stopPurgeSweepTimer();
    stopAcpUsageRefreshTimer();
    const catalogToStop = capabilityCatalogService;
    capabilityCatalogService = null;
    if (catalogToStop !== null) {
      await catalogToStop.stop();
    }
    await noteService?.regions?.shutdown();
    await noteBackground?.stop();
    noteBackground = null;
    webSearch?.stop();
    await embedding?.stop();
    embedding = null;
    webSearch = null;
    await reflectiveEntryService?.shutdown();
    reflectiveEntryService = null;
    await cognitiveArchetypeService?.shutdown();
    cognitiveArchetypeService = null;
    chatService?.shutdown();
    chatService = null;
    companionService?.shutdown();
    companionService = null;
    await prepOrchestrator?.shutdown();
    prepOrchestrator = null;

    const hubToClose = sseHub;
    const acpAuthToStop = acpAuthService;
    const acpProcToStop = acpProcessManager;
    const queueToStop = parseJobQueue;
    const localOcrToStop = localPpocrModelManager;

    sseHub = null;
    acpAuthService = null;
    acpProcessManager = null;
    parseJobQueue = null;
    localPpocrModelManager = null;

    if (hubToClose !== null) {
      hubToClose.closeAll();
    }
    if (localOcrToStop !== null) {
      await localOcrToStop.shutdown().catch(() => undefined);
    }
    if (acpAuthToStop !== null) {
      await acpAuthToStop.shutdown().catch(() => undefined);
    }
    if (acpProcToStop !== null) {
      await acpProcToStop.shutdownAll().catch(() => undefined);
    }
    if (queueToStop !== null) {
      await queueToStop.shutdown().catch(() => undefined);
    }
  }

  function clearServiceReferences(): void {
    authService = null;
    capabilitiesService = null;
    bookService = null;
    noteService = null;
    offlineSyncService = null;
    retrieval = null;
    parseJobQueue = null;
    ocrConfigService = null;
    localPpocrModelManager = null;
    sseHub = null;
    catalogService = null;
    capabilityCatalogService = null;
    probeService = null;
    gatewayService = null;
    usageAnalyticsService = null;
    acpAuthService = null;
    acpProcessManager = null;
  }

  function closeDatabaseHandle(): void {
    const dbToClose = database;
    clearServiceReferences();
    database = null;
    if (dbToClose !== null) {
      dbToClose.close();
    }
  }

  async function resetRuntimeState(): Promise<void> {
    await quiesceRuntimeServices();
    httpServer = null;
    httpsServer = null;
    muxServer = null;
    muxSockets.clear();
    idleHttpSockets.clear();
    activeSocketRequests.clear();
    isStopping = false;
    boundAddress = null;
    localTlsCa?.detachHttpsServer();
    localTlsCa = null;
    backupRestoreService = null;
    secretCipher = null;
    masterKeyHandle = null;
    dbHolder = null;
    closeDatabaseHandle();
  }

  async function start(): Promise<ServerAddress> {
    if (muxServer !== null && boundAddress !== null) {
      return boundAddress;
    }

    try {
      verifyPromptRegistry(appRoot, options.promptsDir);
      dataDir = initializeDataDir(options.dataDir);
      masterKeyHandle = loadOrCreateMasterKey({
        dataDir,
        envMasterKey: options.masterKey,
      });
      redactor.register(masterKeyHandle.key.toString('hex'));
      redactor.register(masterKeyHandle.key.toString('base64'));
      redactor.register(masterKeyHandle.key.toString('base64url'));
      secretCipher = createSecretCipher(masterKeyHandle.key);
      localTlsCa = createLocalTlsCa({
        dataDir,
        ...options.localTlsCa,
        onLeafKeyRotated: (leafKeyPem) => {
          redactor.register(leafKeyPem);
          options.localTlsCa?.onLeafKeyRotated?.(leafKeyPem);
        },
      });
      const initialTlsState = await localTlsCa.ensureFreshLeafCertificate();
      redactor.register(initialTlsState.leafKeyPem);

      database = openDatabase({
        dataDir,
        clock,
        migrations: options.migrations,
        hooks: options.migrationHooks,
      });

      backupRestoreService = createBackupRestoreService({
        appVersion,
        latestSchemaVersion: LATEST_SCHEMA_VERSION,
        clock,
        runtime: {
          getDataDir: () => dataDir,
          getDatabase: () => database,
          quiesceAndDrain: async () => {
            await quiesceRuntimeServices();
            const drained = await waitForActiveRequestsToDrain(5000);
            if (!drained) {
              throw new BackupRestoreError({
                statusCode: 503,
                code: 'MAINTENANCE_RESTORING',
                message:
                  'Active requests did not drain in time for backup restore.',
                retryable: true,
              });
            }
          },
          closeDatabase: () => {
            closeDatabaseHandle();
          },
          openAndMigrateDatabase: () => {
            if (!dataDir) {
              throw new Error('Data directory is not initialized.');
            }
            return openDatabase({
              dataDir,
              clock,
              migrations: options.migrations,
              hooks: options.migrationHooks,
            });
          },
          mountServices: (openedDb) => {
            mountRuntimeServices(openedDb);
          },
          resumeAfterFailedRestore: (restoredDb) => {
            mountRuntimeServices(restoredDb);
          },
        },
        testHooks: options.backupTestHooks,
      });

      function mountRuntimeServices(openedDb: QianduDatabase): void {
        if (!dataDir || !secretCipher) {
          throw new Error('Server runtime storage/cipher is not initialized.');
        }
        database = openedDb;
        if (dbHolder === null) {
          dbHolder = createDatabaseHolder(openedDb.db);
        } else {
          dbHolder.swap(openedDb.db);
        }

        authService = createAuthService({
          db: database.db,
          clock,
          authMode: options.authMode,
          sessionTtlMs: options.sessionTtlMs,
        });

        catalogService = createModelCatalogService({
          db: database.db,
          clock,
          cipher: secretCipher,
          redactor,
          resolveModelCapabilities: (modelId) =>
            capabilityCatalogService?.resolveCapabilities(modelId) ??
            knownModelCapabilities(modelId),
          onBeforeProviderDelete: (provider) => {
            if (provider.kind === 'acp') {
              void acpAuthService
                ?.cleanupProviderResources(provider.id)
                .catch(() => undefined);
            }
          },
          onProviderDeleted: (providerId) => {
            void acpProcessManager
              ?.stopProvider(providerId)
              .catch(() => undefined);
          },
        });

        const envRegistryUrl =
          process.env.QIANDU_PI_CATALOG_REGISTRY_URL?.trim() || undefined;
        const catalogRegistryUrl =
          options.capabilityCatalog?.registryUrl ?? envRegistryUrl;
        capabilityCatalogService = createCapabilityCatalogService({
          dataDir: dataDir.rootDir,
          clock,
          ...(catalogRegistryUrl !== undefined
            ? { registryUrl: catalogRegistryUrl }
            : {}),
          autoCheck:
            options.capabilityCatalog?.autoCheck ??
            catalogRegistryUrl !== undefined,
          ...(options.capabilityCatalog?.checkIntervalMs !== undefined
            ? { checkIntervalMs: options.capabilityCatalog.checkIntervalMs }
            : {}),
          ...(options.capabilityCatalog?.staleAfterMs !== undefined
            ? { staleAfterMs: options.capabilityCatalog.staleAfterMs }
            : {}),
          ...(options.capabilityCatalog?.requestTimeoutMs !== undefined
            ? { requestTimeoutMs: options.capabilityCatalog.requestTimeoutMs }
            : {}),
          logger,
          onCatalogUpdated: () =>
            catalogService?.recomputeModelCapabilities() ?? 0,
        });

        capabilitiesService = createCapabilitiesService({
          db: database.db,
          clock,
          authMode: options.authMode,
          listConfiguredModels: () =>
            catalogService?.listCapabilityModels() ?? [],
          getOcrEngineStatus: (kind) =>
            ocrConfigService?.getEngineStatus(kind) ?? {
              configured: false,
              isLocal: kind === 'local_ppocr',
            },
        });

        probeService = createProtocolProbeService({
          catalogService,
          clock,
          redactor,
          defaultTimeoutMs: options.gateway?.probeTimeoutMs,
        });

        acpProcessManager = createAcpProcessManager({
          dataDir,
          clock,
          redactor,
          resolveSpec: (providerId) =>
            acpAuthService?.getRuntimeSpec(providerId) ?? null,
          idleSweepIntervalMs: options.acp?.idleSweepIntervalMs,
          killGraceMs: options.acp?.killGraceMs,
          initializeTimeoutMs: options.acp?.initializeTimeoutMs,
          onAuthError: (providerId) => {
            acpAuthService?.markAuthError(providerId);
          },
        });

        acpAuthService = createAcpAuthService({
          db: database.db,
          dataDir,
          clock,
          cipher: secretCipher,
          redactor,
          catalogService,
          getProcessManager: () => acpProcessManager!,
          loginSessionTtlMs: options.acp?.loginSessionTtlMs,
          killGraceMs: options.acp?.killGraceMs,
          resolveLoginInvocation: options.acp?.resolveLoginInvocation,
          usageTimeoutMs: options.acp?.usageTimeoutMs,
          resolveUsageInvocation: options.acp?.resolveUsageInvocation,
        });

        gatewayService = createModelGatewayService({
          db: database.db,
          catalogService,
          clock,
          redactor,
          acpExecutor: {
            execute: (callOpts) =>
              executeAcpModelCall({
                processManager: acpProcessManager!,
                providerId: callOpts.providerId,
                modelId: callOpts.modelId,
                messages: callOpts.messages,
                reasoningLevel: callOpts.reasoningLevel,
                beforeSend: callOpts.beforeSend,
                singleAttempt: callOpts.singleAttempt,
                idleTimeoutMs: callOpts.idleTimeoutMs,
                hardTimeoutMs: callOpts.hardTimeoutMs,
                signal: callOpts.signal,
                onEvent: callOpts.onEvent,
              }),
          },
          isAiEnabled: () =>
            capabilitiesService?.readRuntimeSettings().aiEnabled ?? true,
          defaultTimeoutMs: options.gateway?.defaultTimeoutMs,
          maxRetries: options.gateway?.maxRetries,
          baseRetryDelayMs: options.gateway?.baseRetryDelayMs,
          maxRetryDelayMs: options.gateway?.maxRetryDelayMs,
          sleep: options.gateway?.sleep,
          defaultTaskTypeLimit: options.gateway?.defaultTaskTypeLimit,
          taskTypeLimits: { prep: 10 },
        });

        usageAnalyticsService = createUsageAnalyticsService({
          db: database.db,
          clock,
          redactor,
        });

        localPpocrModelManager = createLocalPpocrModelManager({
          dataDir,
          appRoot,
          localOcrBinPath: options.localOcrBinPath,
          localOcrModelDir: options.localOcrModelDir,
          clock,
          redactor,
          ...(options.localPpocrManifest
            ? { manifest: options.localPpocrManifest }
            : {}),
        });
        const ocrEngines: OcrEngineRegistry = {
          paddleocr: createPaddleOcrAdapter(),
          mineru: createMinerUAdapter(),
          local_ppocr: createLocalPpocrAdapter({
            modelManager: localPpocrModelManager,
            tempDir: dataDir.resolveRelative('derived', 'ocr-tmp').absolutePath,
          }),
          vision: createVisionOcrAdapter({
            gateway: gatewayService,
            catalogService,
            appRoot,
            promptsDir: options.promptsDir,
          }),
          ...(options.ocrEngine
            ? { [options.ocrEngine.kind]: options.ocrEngine }
            : {}),
          ...options.ocrEngines,
        };
        const ocrEngine = options.ocrEngine ?? ocrEngines.paddleocr!;
        ocrConfigService = createOcrConfigService({
          db: database.db,
          clock,
          secretCipher,
          redactor,
          ocrEngine,
          ocrEngines,
        });
        ocrConfigService.registerSavedSecrets();
        ocrConfigService.applyFreshInstallDefault(
          localPpocrModelManager.isBundledSmallReady(),
        );

        bookService = createBookService({
          db: database.db,
          dataDir,
          clock,
          pdfjsAssetsDir: options.pdfjsAssetsDir,
        });

        const retrievalDeps = {
          db: database.db,
          clock,
          cipher: secretCipher,
          redactor,
          logger,
        };
        embedding = createEmbeddingService(retrievalDeps);
        webSearch = createWebSearchService(retrievalDeps);
        retrieval = createHybridRetrievalService(database.db, clock, embedding);
        noteBackground = createNoteBackgroundAiService({
          db: database.db,
          clock,
          dataDir,
          appRoot,
          promptsDir: options.promptsDir,
          pdftoppmPath: options.pdftoppmPath,
          books: bookService,
          gateway: gatewayService,
          retrieval,
          debounceMs: options.noteAiDebounceMs,
        });
        noteService = createNoteService({
          db: database.db,
          clock,
          background: noteBackground,
          regions: createRegionCropService({
            db: database.db,
            dataDir,
            appRoot,
            books: bookService,
            gateway: gatewayService,
            pdftoppmPath: options.pdftoppmPath,
            promptsDir: options.promptsDir,
            rasterize: options.regionRasterizer,
            logger,
          }),
        });
        offlineSyncService = createOfflineSyncService({
          db: database.db,
          clock,
          bookService,
          noteBackground,
        });
        embedding.resume();

        sseHub = createSseHub({
          clock,
          redact: (text) => redactor.redact(text),
        });

        cognitiveArchetypeService = createCognitiveArchetypeService({
          db: database.db,
          clock,
          gateway: gatewayService,
          appRoot,
          promptsDir: options.promptsDir,
          logger,
        });

        prepOrchestrator = createPrepOrchestrator({
          capabilities: capabilitiesService,
          db: database.db,
          books: bookService,
          gateway: gatewayService,
          clock,
          sseHub,
          appRoot,
          promptsDir: options.promptsDir,
          archetypeService: cognitiveArchetypeService,
        });
        reflectiveEntryService = createReflectiveEntryService({
          db: database.db,
          books: bookService,
          gateway: gatewayService,
          clock,
          appRoot,
          promptsDir: options.promptsDir,
        });
        chatService = createChatService({
          retrieval,
          webSearch,
          db: database.db,
          clock,
          gateway: gatewayService,
          notes: noteService,
          appRoot,
          promptsDir: options.promptsDir,
        });
        companionService = createCompanionService(
          {
            db: database.db,
            clock,
            gateway: gatewayService,
            appRoot,
            promptsDir: options.promptsDir,
          },
          retrieval ? { retrieval } : {},
        );
        const userParseQueueHooks = options.parseQueueHooks;
        function indexFinishedBook(bookId: string) {
          try {
            retrieval?.indexBook(bookId);
          } catch {
            logger.warn('原文索引更新失败，将在下次检索时重试。');
          }
        }
        const composedParseQueueHooks: ParseQueueHooks = {
          ...userParseQueueHooks,
          onParseFinished: async (ctx) => {
            try {
              indexFinishedBook(ctx.bookId);
              const formatRow = database
                ? (database.db
                    .prepare('SELECT file_format FROM books WHERE id = ?')
                    .get(ctx.bookId) as
                    { readonly file_format?: string } | undefined)
                : undefined;
              const isEpub = formatRow?.file_format === 'epub';
              if (!isEpub) {
                try {
                  if (database) {
                    rebuildBookPageBlocks(database.db, ctx.bookId, {
                      layer: 'native',
                      updatedAt: clock.toIsoString(),
                    });
                  }
                } catch (reflowErr) {
                  logger.warn(
                    `重排块构建失败，首次打开重排模式时将按需回填：${reflowErr instanceof Error ? reflowErr.message : String(reflowErr)}`,
                  );
                }
                if (bookService) {
                  try {
                    await bookService.recomputeBookCropMargins(ctx.bookId);
                  } catch (cropErr) {
                    logger.warn(
                      `裁白边分析失败，阅读时可手动重试计算：${cropErr instanceof Error ? cropErr.message : String(cropErr)}`,
                    );
                  }
                }
              }
              if (cognitiveArchetypeService) {
                await cognitiveArchetypeService.inferBookArchetypeIfNeeded(
                  ctx.bookId,
                );
              }
              prepOrchestrator?.autoEnqueue(ctx.bookId);
            } finally {
              await userParseQueueHooks?.onParseFinished?.(ctx);
            }
          },
          onOcrFinished: (ctx) => {
            try {
              indexFinishedBook(ctx.bookId);
              try {
                if (database) {
                  rebuildBookPageBlocks(database.db, ctx.bookId, {
                    layer: ctx.layerType,
                    updatedAt: clock.toIsoString(),
                  });
                }
              } catch (reflowErr) {
                logger.warn(
                  `OCR 重排块构建失败，首次打开重排模式时将按需回填：${reflowErr instanceof Error ? reflowErr.message : String(reflowErr)}`,
                );
              }
              noteService?.relocateBookNotes(ctx.bookId, ctx.layerType);
              prepOrchestrator?.resumeQueued();
            } finally {
              userParseQueueHooks?.onOcrFinished?.(ctx);
            }
          },
        };

        parseJobQueue = createParseJobQueue({
          db: database.db,
          clock,
          bookService,
          sseHub,
          dataDir,
          capabilitiesService,
          ocrConfigService,
          ocrEngine,
          ocrEngines,
          redactor,
          hooks: composedParseQueueHooks,
          epubParseHandler: async ({ jobId, bookId, signal }) => {
            if (signal.aborted || !database || !bookService || !dataDir) {
              return;
            }
            const db = database.db;
            const startedAt = clock.toIsoString();
            db.prepare(
              `UPDATE books
             SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parsing' END,
                 updated_at = ?
             WHERE id = ? AND deleted_at IS NULL`,
            ).run(startedAt, bookId);
            db.prepare(
              `UPDATE async_jobs
             SET status = 'running',
                 stage = 'parse',
                 progress_percent = MAX(10, progress_percent),
                 started_at = COALESCE(started_at, ?),
                 updated_at = ?
             WHERE id = ?`,
            ).run(startedAt, startedAt, jobId);
            if (parseJobQueue && sseHub) {
              sseHub.publish(parseJobQueue.getJobSnapshot(jobId).job);
            }

            const epubBytes = bookService.readActiveBookPdfBytes(bookId);
            if (signal.aborted) {
              return;
            }

            const parsedEpub = parseEpubBuffer(epubBytes, {
              onSpineProgress: (processedSpines, totalSpines) => {
                if (signal.aborted) {
                  return;
                }
                const ratio =
                  totalSpines > 0
                    ? Math.max(0, Math.min(1, processedSpines / totalSpines))
                    : 1;
                const pct = 10 + Math.round(ratio * 75);
                db.prepare(
                  `UPDATE async_jobs
                 SET progress_percent = ?,
                     processed_pages = ?,
                     total_pages = ?,
                     updated_at = ?
                 WHERE id = ?`,
                ).run(
                  pct,
                  processedSpines,
                  totalSpines,
                  clock.toIsoString(),
                  jobId,
                );
                if (parseJobQueue && sseHub) {
                  sseHub.publish(parseJobQueue.getJobSnapshot(jobId).job);
                }
              },
            });

            if (signal.aborted) {
              return;
            }

            let resolvedEpubChapters = parsedEpub.chapters;
            if (
              parsedEpub.chapterSource === 'outline' &&
              isFragmentedUnhierarchicalOutline(
                parsedEpub.chapters,
                parsedEpub.pages.length,
              )
            ) {
              const bookTitleRow = db
                .prepare('SELECT title FROM books WHERE id = ?')
                .get(bookId) as { readonly title: string } | undefined;
              const aiResult = await recognizeBookChaptersWithAi({
                db,
                gateway: gatewayService ?? undefined,
                appRoot,
                promptsDir: options.promptsDir,
                bookId,
                bookTitle:
                  bookTitleRow?.title ?? parsedEpub.metadata.title ?? '正文',
                pages: parsedEpub.pages,
                deterministicReport: {
                  chapters: [...parsedEpub.chapters],
                  method: 'outline',
                  outlineRejectedAsJunk: false,
                  tocPages: [],
                  tocVerifiedCount: 0,
                },
                signal,
              });
              if (signal.aborted) {
                return;
              }
              resolvedEpubChapters =
                aiResult.status === 'applied'
                  ? aiResult.chapters
                  : mergeFragmentedFlatChapters(
                      parsedEpub.chapters,
                      parsedEpub.pages.length,
                    );
            }

            const parsed = persistParsedEpubBook({
              db,
              dataDir,
              bookId,
              parsed: parsedEpub,
              chapters: resolvedEpubChapters,
              nowIso: clock.toIsoString(),
            });

            if (signal.aborted) {
              return;
            }

            const finishedAt = clock.toIsoString();
            const committed = withImmediateTransaction(db, () => {
              const active = db
                .prepare(
                  'SELECT id FROM books WHERE id = ? AND deleted_at IS NULL',
                )
                .get(bookId);
              if (!active) {
                return false;
              }

              db.prepare(
                `UPDATE books
               SET import_status = 'readable',
                   page_count = ?,
                   updated_at = ?
               WHERE id = ? AND deleted_at IS NULL`,
              ).run(parsed.pageCount, finishedAt, bookId);

              db.prepare(
                `INSERT INTO parse_checkpoints (
                 job_id, book_id, stage, item_key, status, payload_json, updated_at
               )
               VALUES (?, ?, 'chapterize', 'chapters', 'completed', ?, ?)
               ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
                 job_id = excluded.job_id,
                 status = excluded.status,
                 payload_json = excluded.payload_json,
                 updated_at = excluded.updated_at`,
              ).run(
                jobId,
                bookId,
                JSON.stringify({
                  chapterCount: parsed.chapters.length,
                  imageCount: parsed.imageCount,
                  footnoteCount: parsed.footnoteCount,
                }),
                finishedAt,
              );

              db.prepare(
                `UPDATE async_jobs
               SET status = 'succeeded',
                   stage = 'chapterize',
                   processed_pages = ?,
                   total_pages = ?,
                   progress_percent = 100,
                   error_code = NULL,
                   error_message = NULL,
                   finished_at = ?,
                   updated_at = ?
               WHERE id = ?`,
              ).run(
                parsed.pageCount,
                parsed.pageCount,
                finishedAt,
                finishedAt,
                jobId,
              );
              return true;
            });

            if (!committed) {
              return;
            }

            try {
              await composedParseQueueHooks.onParseFinished?.({ bookId });
            } catch {
              // Hook errors must not suppress terminal SSE delivery.
            }
            if (parseJobQueue && sseHub) {
              sseHub.publish(parseJobQueue.getJobSnapshot(jobId).job);
            }
          },
          gateway: gatewayService,
          appRoot,
          promptsDir: options.promptsDir,
          pdfjsAssetsDir: options.pdfjsAssetsDir,
          pdftoppmPath: options.pdftoppmPath,
        });

        bookService.setHooks({
          onBookUploaded: (bookId) => parseJobQueue!.enqueueParseJob(bookId),
          onBeforeBookDelete: (bookId) => {
            noteBackground?.cancelBook(bookId);
            prepOrchestrator?.cancelJobsForBook(bookId);
            parseJobQueue!.cancelJobsForBook(bookId);
          },
          onFindLatestJob: (bookId) =>
            parseJobQueue!.getLatestJobForBook(bookId),
        });

        bookService.purgeExpiredBooks();
        noteService.purgeExpiredUndoRows();
        parseJobQueue.recoverInterruptedJobs();
        prepOrchestrator.recoverInterruptedJobs();

        const sweepIntervalMs =
          options.purgeSweepIntervalMs ?? DEFAULT_PURGE_SWEEP_INTERVAL_MS;
        if (sweepIntervalMs > 0) {
          purgeSweepTimer = setInterval(() => {
            try {
              bookService?.purgeExpiredBooks();
              noteService?.purgeExpiredUndoRows();
            } catch (sweepError) {
              logger.error(
                `[qiandu] periodic trash purge failed: ${redactor.redactError(sweepError)}`,
              );
            }
          }, sweepIntervalMs);
          purgeSweepTimer.unref();
        }

        const usageRefreshIntervalMs =
          options.acpUsageRefreshIntervalMs ??
          DEFAULT_ACP_USAGE_REFRESH_INTERVAL_MS;
        if (usageRefreshIntervalMs > 0) {
          acpUsageRefreshTimer = setInterval(() => {
            try {
              const service = acpAuthService;
              if (!service) {
                return;
              }
              void service
                .refreshActiveAccountUsageIfEligible()
                .catch((refreshError: unknown) => {
                  logger.error(
                    `[qiandu] periodic ACP usage refresh failed: ${redactor.redactError(refreshError)}`,
                  );
                });
            } catch (refreshError) {
              logger.error(
                `[qiandu] periodic ACP usage refresh failed: ${redactor.redactError(refreshError)}`,
              );
            }
          }, usageRefreshIntervalMs);
          acpUsageRefreshTimer.unref();
        }
      }

      mountRuntimeServices(database);

      if (
        options.authMode === 'password' &&
        options.ownerPassword !== undefined &&
        options.ownerPassword.length > 0
      ) {
        await authService!.seedOwnerFromEnvIfEmpty({
          password: options.ownerPassword,
          username: options.ownerUsername,
        });
      }

      if (options.authMode === 'none' && !isLoopbackHost(options.host)) {
        throw new Error(
          `[qiandu] Refusing to start with AUTH_MODE=none on non-loopback host "${options.host}". Set QIANDU_AUTH_MODE=password or bind to 127.0.0.1 / localhost.`,
        );
      }

      isStopping = false;
      const requestListener = (req: IncomingMessage, res: ServerResponse) => {
        const socket = req.socket;
        if (socket) {
          idleHttpSockets.delete(socket);
          if (!trackedHttpSockets.has(socket)) {
            trackedHttpSockets.add(socket);
            socket.once('close', () => {
              idleHttpSockets.delete(socket);
              activeSocketRequests.delete(socket);
            });
          }
          activeSocketRequests.set(
            socket,
            (activeSocketRequests.get(socket) ?? 0) + 1,
          );
          if (isStopping && !res.headersSent) {
            res.shouldKeepAlive = false;
          }
          let released = false;
          const releaseSocket = () => {
            if (released) {
              return;
            }
            released = true;
            res.off('finish', releaseSocket);
            res.off('close', releaseSocket);
            const remaining = (activeSocketRequests.get(socket) ?? 1) - 1;
            if (remaining <= 0) {
              activeSocketRequests.delete(socket);
              if (!socket.destroyed) {
                if (isStopping) {
                  socket.destroySoon();
                } else {
                  idleHttpSockets.add(socket);
                }
              }
            } else {
              activeSocketRequests.set(socket, remaining);
            }
          };
          res.once('finish', releaseSocket);
          res.once('close', releaseSocket);
        }
        void handleRequest(req, res).catch((error: unknown) => {
          logger.error(
            `[qiandu] unhandled request error: ${redactor.redactError(error)}`,
          );
          if (!res.headersSent) {
            sendError(res, 500, {
              error: {
                code: 'INTERNAL_ERROR',
                category: 'network',
                message: 'Internal server error.',
                retryable: false,
              },
            });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      };

      const plainServer = createServer(requestListener);
      const tlsServer = createHttpsServer(
        {
          key: initialTlsState.leafKeyPem,
          cert: `${initialTlsState.leafCertPem}\n${initialTlsState.rootCaPem}`,
        },
        requestListener,
      );
      tlsServer.on('tlsClientError', (tlsError, tlsSocket) => {
        logger.debug?.(
          `[qiandu] TLS client error: ${redactor.redactError(tlsError)}`,
        );
        tlsSocket.destroy();
      });
      localTlsCa.attachHttpsServer(tlsServer);

      const listener = createNetServer((socket) => {
        muxSockets.add(socket);
        const firstByteTimer = setTimeout(() => {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }, 10_000);
        firstByteTimer.unref?.();
        socket.once('close', () => {
          clearTimeout(firstByteTimer);
          muxSockets.delete(socket);
        });
        socket.on('error', () => {
          clearTimeout(firstByteTimer);
          socket.destroy();
        });
        socket.once('data', (chunk) => {
          clearTimeout(firstByteTimer);
          socket.pause();
          socket.unshift(chunk);
          if (chunk[0] === 0x16) {
            tlsServer.emit('connection', socket);
          } else {
            plainServer.emit('connection', socket);
          }
          process.nextTick(() => {
            if (!socket.destroyed) {
              socket.resume();
            }
          });
        });
      });

      httpServer = plainServer;
      httpsServer = tlsServer;
      muxServer = listener;

      await new Promise<void>((resolveListen, rejectListen) => {
        listener.once('error', rejectListen);
        listener.listen(options.port, options.host, () => {
          listener.off('error', rejectListen);
          resolveListen();
        });
      });

      const addr = listener.address() as AddressInfo;
      const displayHost =
        addr.address === '::' || addr.address === '0.0.0.0'
          ? '127.0.0.1'
          : addr.family === 'IPv6'
            ? `[${addr.address}]`
            : addr.address;
      boundAddress = {
        host: addr.address,
        port: addr.port,
        url: `http://${displayHost}:${addr.port}`,
      };
      return boundAddress;
    } catch (error) {
      await resetRuntimeState();
      throw error;
    }
  }

  async function stop(): Promise<void> {
    isStopping = true;
    stopPurgeSweepTimer();
    stopAcpUsageRefreshTimer();
    await reflectiveEntryService?.shutdown();
    reflectiveEntryService = null;
    await cognitiveArchetypeService?.shutdown();
    cognitiveArchetypeService = null;
    chatService?.shutdown();
    chatService = null;
    companionService?.shutdown();
    companionService = null;
    await noteService?.regions?.shutdown();
    await noteBackground?.stop();
    await prepOrchestrator?.shutdown();
    prepOrchestrator = null;
    await localPpocrModelManager?.shutdown();
    localPpocrModelManager = null;
    const httpServerToClose = httpServer;
    const httpsServerToClose = httpsServer;
    const muxServerToClose = muxServer;
    const queueToStop = parseJobQueue;
    const hubToClose = sseHub;
    const acpAuthToStop = acpAuthService;
    const acpProcToStop = acpProcessManager;
    httpServer = null;
    httpsServer = null;
    muxServer = null;
    boundAddress = null;
    sseHub = null;
    acpAuthService = null;
    acpProcessManager = null;
    parseJobQueue = null;

    if (hubToClose !== null) {
      hubToClose.closeAll();
    }
    httpServerToClose?.closeIdleConnections?.();
    httpsServerToClose?.closeIdleConnections?.();

    if (acpAuthToStop !== null) {
      await acpAuthToStop.shutdown();
    }

    if (acpProcToStop !== null) {
      await acpProcToStop.shutdownAll();
    }

    if (queueToStop !== null) {
      await queueToStop.shutdown();
    }

    if (muxServerToClose !== null) {
      await closeMuxServer(
        muxServerToClose,
        httpServerToClose,
        httpsServerToClose,
        muxSockets,
        idleHttpSockets,
        httpCloseGraceMs,
      );
    }

    await resetRuntimeState();
  }

  return {
    start,
    stop,
    getAddress: () => boundAddress,
    getDataDir: () => dataDir,
    getDatabase: () =>
      database && dbHolder
        ? {
            ...database,
            db: dbHolder.proxy,
            close: () => database?.close(),
          }
        : database,
    getClock: () => clock,
    getSecretCipher: () => secretCipher,
    getMasterKeyMeta: () =>
      masterKeyHandle === null
        ? null
        : {
            source: masterKeyHandle.source,
            ...(masterKeyHandle.keyRelativePath !== undefined
              ? { keyRelativePath: masterKeyHandle.keyRelativePath }
              : {}),
          },
    getRedactor: () => redactor,
    getHybridRetrievalService: () => retrieval,
    getGatewayService: () => gatewayService,
    getWebSearchService: () => webSearch,
    getBookService: () => bookService,
    getParseJobQueue: () => parseJobQueue,
    getPrepOrchestrator: () => prepOrchestrator,
    getOcrConfigService: () => ocrConfigService,
    getNoteService: () => noteService,
    getAcpProcessManager: () => acpProcessManager,
    getCapabilityCatalogService: () => capabilityCatalogService,
    getHostUpdateStore: () => hostUpdateStore,
    getHostLanStore: () => hostLanStore,
    getAuthService: () => authService,
    getBackupRestoreService: () => backupRestoreService,
    sweepIdleAcpProcesses: async () => {
      if (acpProcessManager === null) {
        return [];
      }
      return acpProcessManager.sweepIdleProcesses();
    },
    purgeExpiredBooks: () => {
      if (bookService === null) {
        throw new Error('Server is not started.');
      }
      return bookService.purgeExpiredBooks();
    },
  };
}
