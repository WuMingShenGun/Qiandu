export {
  AuthServiceError,
  createAuthService,
  type AuthService,
  type AuthenticatedSession,
} from './auth/auth-service.ts';

export {
  hashPassword,
  validatePasswordPolicy,
  verifyPassword,
} from './auth/password.ts';

export {
  CapabilitiesBookNotFoundError,
  DEFAULT_CAPABILITY_LIMITS,
  createCapabilitiesService,
  type CapabilitiesService,
} from './capabilities/capabilities-service.ts';

export {
  createParseJobQueue,
  type ParseJobQueue,
  type ParseQueueHooks,
} from './jobs/parse-job-queue.ts';

export { createSseHub, type SseHub } from './jobs/sse-hub.ts';

export {
  LibraryServiceError,
  createBookService,
  type BookService,
  type UploadBookInput,
} from './library/book-service.ts';

export {
  detectBookChapters,
  type DetectedChapter,
} from './library/chapter-detector.ts';

export {
  extractNativePdfPage,
  openPdfDocument,
  readPdfDocumentOverview,
  type PDFDocumentProxy,
} from './library/pdf-parser.ts';

export { streamPdfWithRange } from './library/range-stream.ts';

export { runResetPasswordTokenCli } from './cli/reset-password.ts';

export {
  loadServerConfig,
  resolveAppRoot,
  type LogLevel,
  type ServerConfig,
} from './config.ts';

export {
  DatabaseDowngradeError,
  openDatabase,
  type DatabaseMigration,
  type QianduDatabase,
} from './db/database.ts';

export { DEFAULT_MIGRATIONS, LATEST_SCHEMA_VERSION } from './db/migrations.ts';
export { createTaskModelResolver } from './models/task-model-resolver.ts';
export { createCognitiveAiGate } from './cognitive/cognitive-ai-gate.ts';
export { createCognitiveSettingsService } from './cognitive/cognitive-settings.ts';

export { isLoopbackHost } from './http/host-safety.ts';

export {
  createQianduServer,
  type MasterKeyMeta,
  type QianduServer,
  type QianduServerOptions,
  type ServerAddress,
  type ServerLogger,
} from './http/server.ts';

export {
  SecretDecryptionError,
  createSecretCipher,
  decryptSecret,
  encryptSecret,
  type SecretCipher,
} from './secrets/crypto.ts';

export {
  MASTER_KEY_BYTES,
  loadOrCreateMasterKey,
  parseMasterKey,
  type MasterKeyHandle,
} from './secrets/master-key.ts';

export {
  REDACTED_PLACEHOLDER,
  createSecretRedactor,
  maskSecretTail4,
  redactSecrets,
  type SecretRedactor,
} from './secrets/redaction.ts';

export {
  initializeDataDir,
  type DataDirLayout,
  type ResolvedDataPath,
} from './storage/data-dir.ts';

export {
  createModelCatalogService,
  resolveEffectiveBaseUrl,
  type ModelCatalogService,
  type ResolvedModelCandidate,
} from './models/catalog-service.ts';

export {
  createTwoLevelConcurrencyQueue,
  type ConcurrencyQueueSnapshot,
} from './models/concurrency-queue.ts';

export { ModelServiceError } from './models/errors.ts';

export {
  createModelGatewayService,
  type InvokeOptions,
  type ModelGatewayService,
  type SleepFn,
} from './models/gateway-service.ts';

export {
  UpstreamHttpError,
  executeHttpProtocolCall,
  fetchUpstreamModels,
} from './models/http-adapters.ts';

export {
  BUILTIN_HTTP_PROVIDER_PRESETS,
  getHttpProviderPreset,
} from './models/presets.ts';

export {
  createProtocolProbeService,
  type ProtocolProbeService,
} from './models/probe-service.ts';

export {
  estimateMessagesTokens,
  estimateTextTokens,
  finalizeTokenUsage,
  type PartialObservedUsage,
} from './models/token-estimator.ts';

export {
  DEFAULT_PADDLEOCR_BASE_URL,
  OcrServiceError,
  createOcrConfigService,
  type OcrConfigService,
} from './ocr/ocr-config-service.ts';

export {
  OcrEngineError,
  type OcrEngine,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
  type OcrRuntimeConfig,
  type OcrTestConnectionResult,
} from './ocr/ocr-engine.ts';

export {
  createPaddleOcrAdapter,
  validateOcrBaseUrl,
  validateResultJsonUrl,
} from './ocr/paddleocr-adapter.ts';

export { rasterizePdfPage, readPngDimensions } from './ocr/pdf-rasterizer.ts';

export { parsePaddleOcrResultPayload } from './ocr/wordbox-layout.ts';
