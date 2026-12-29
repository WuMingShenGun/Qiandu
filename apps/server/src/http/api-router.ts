import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import {
  API_ROUTES,
  APP_CODENAME,
  AUTH_PAIRING_API_ROUTES,
  BACKUP_API_ROUTES,
  type ApiErrorBody,
  type AuthActionResponse,
  type AuthMode,
  type AuthSessionsResponse,
  type Clock,
  type HealthResponse,
} from '@qiandu/shared';
import type {
  AuthService,
  AuthenticatedSession,
} from '../auth/auth-service.ts';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import { handleSettingsRequest } from './settings-router.ts';
import { handleHostUpdateRequest } from './host-update-router.ts';
import type { HostUpdateStore } from '../system/host-update-store.ts';
import { handleHostLanRequest } from './host-lan-router.ts';
import type { HostLanStore } from '../system/host-lan-store.ts';
import { handleBackupRequest } from './backup-router.ts';
import type { BackupRestoreService } from '../backup/backup-restore-service.ts';
import {
  handleProtectedSystemTlsRequest,
  handlePublicSystemTlsRequest,
} from './system-tls-router.ts';
import type { LocalTlsCa } from '../secrets/local-tls-ca.ts';
import type { ParseJobQueue } from '../jobs/parse-job-queue.ts';
import type { PrepOrchestrator } from '../cognitive/prep-orchestrator.ts';
import { handlePrepRequest } from './cognitive-prep-router.ts';
import { handleReflectivePrepRequest } from './reflective-prep-router.ts';
import type { ReflectiveEntryService } from '../cognitive/reflective-entry-service.ts';
import { handleCognitiveSessionRequest } from './cognitive-session-router.ts';
import { handleReviewRequest } from './review-router.ts';
import { handleCheckpointRequest } from './cognitive-checkpoint-router.ts';
import { handlePostReadingRequest } from './cognitive-post-router.ts';
import { handleBookSynthesisRequest } from './book-synthesis-router.ts';
import { handleQuizRequest } from './quiz-router.ts';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import type { SessionContext } from '../cognitive/reading-progress-service.ts';
import type { SseHub } from '../jobs/sse-hub.ts';
import type { BookService } from '../library/book-service.ts';
import type { OcrConfigService } from '../ocr/ocr-config-service.ts';
import type { NoteService } from '../notes/note-service.ts';
import {
  extractClientIp,
  isSecureRequest,
  readSessionTokenFromRequest,
  resolveExpectedRequestOrigin,
  serializeClearSessionCookie,
  serializeSessionCookie,
} from './cookies.ts';
import { readJsonBody } from './json-body.ts';
import { isLoopbackHost } from './host-safety.ts';
import { createLibraryRouter } from './library-router.ts';
import { createNotesRouter } from './notes-router.ts';
import type { LocalPpocrModelManager } from '../ocr/local-ppocr-model-manager.ts';
import { createOcrRouter } from './ocr-router.ts';
import { createOfflineRouter } from './offline-router.ts';
import type { OfflineSyncService } from '../offline/offline-sync-service.ts';
import { createExportRouter } from './export-router.ts';
import type { ExportContext } from '../export/export-service.ts';
import { handleChatRequest } from './chat-router.ts';
import type { ChatService } from '../chat/chat-service.ts';
import { handleCompanionRequest } from './companion-router.ts';
import type { CompanionService } from '../cognitive/companion-service.ts';

export interface ApiResponseHelpers {
  sendJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    options?: {
      readonly headOnly?: boolean;
      readonly extraHeaders?: OutgoingHttpHeaders;
      readonly redactMode?: 'full' | 'known-only';
    },
  ): void;
  sendError(
    res: ServerResponse,
    statusCode: number,
    body: ApiErrorBody,
    options?: {
      readonly headOnly?: boolean;
      readonly extraHeaders?: OutgoingHttpHeaders;
    },
  ): void;
  redactSse?: (text: string) => string;
}

interface ApiRouterDeps {
  readonly appVersion: string;
  readonly authMode: AuthMode;
  readonly clock: Clock;
  readonly getSchemaVersion: () => number;
  readonly getAuthService: () => AuthService | null;
  readonly getCapabilitiesService: () => CapabilitiesService | null;
  readonly getBookService?: () => BookService | null;
  readonly getParseJobQueue?: () => ParseJobQueue | null;
  readonly getPrepOrchestrator?: () => PrepOrchestrator | null;
  readonly getSessionContext?: () => SessionContext | null;
  readonly getLearningRuntime?: () => PrepRuntime | null;
  readonly getSseHub?: () => SseHub | null;
  readonly getOcrConfigService?: () => OcrConfigService | null;
  readonly getLocalPpocrModelManager?: () => LocalPpocrModelManager | null;
  readonly getNoteService?: () => NoteService | null;
  readonly getOfflineSyncService?: () => OfflineSyncService | null;
  readonly getExportContext?: () => ExportContext | null;
  readonly getHostUpdateStore?: () => HostUpdateStore | null;
  readonly getHostLanStore?: () => HostLanStore | null;
  readonly logInfo?: (message: string) => void;
  readonly getBackupRestoreService?: () => BackupRestoreService | null;
  readonly maxBackupUploadBytes?: number;
  readonly getLocalTlsCa?: () => LocalTlsCa | null;
  readonly getTlsStatusContext?: () => {
    readonly port: number;
    readonly externalHttpsOrigin: string | null;
  };
  readonly maxUploadBytes?: number;
  readonly getReflectiveEntryService?: () => ReflectiveEntryService | null;
  readonly getChatService?: () => ChatService | null;
  readonly getCompanionService?: () => CompanionService | null;
  readonly handleRetrievalRoute?: ApiRouterDeps['handleModelsRoute'];
  readonly handleModelsRoute?: (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ) => Promise<boolean>;
  readonly handleAcpRoute?: (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ) => Promise<boolean>;
  readonly respond: ApiResponseHelpers;
}

const SESSION_DELETE_PREFIX = `${API_ROUTES.authSessions}/`;
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isLoopbackRemoteAddress(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress;
  return typeof remote === 'string' && isLoopbackHost(remote);
}

function getHeaderString(req: IncomingMessage, name: string): string | null {
  const val = req.headers[name];
  if (typeof val === 'string') {
    return val;
  }
  if (Array.isArray(val) && typeof val[0] === 'string') {
    return val[0];
  }
  return null;
}

function isCrossSiteMutatingRequest(req: IncomingMessage): boolean {
  const secFetchSite = getHeaderString(req, 'sec-fetch-site')
    ?.trim()
    .toLowerCase();
  if (secFetchSite === 'cross-site') {
    return true;
  }

  const originHeader = getHeaderString(req, 'origin')?.trim();
  if (originHeader !== undefined && originHeader.length > 0) {
    if (originHeader.toLowerCase() === 'null') {
      return true;
    }
    let parsedOrigin: string;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      return true;
    }
    const expectedOrigin = resolveExpectedRequestOrigin(req);
    if (expectedOrigin === null || parsedOrigin !== expectedOrigin) {
      return true;
    }
    return false;
  }

  // Fallback to Referer when Origin is absent on mutating requests.
  const refererHeader = getHeaderString(req, 'referer')?.trim();
  if (refererHeader !== undefined && refererHeader.length > 0) {
    let parsedRefererOrigin: string;
    try {
      parsedRefererOrigin = new URL(refererHeader).origin;
    } catch {
      return true;
    }
    if (parsedRefererOrigin === 'null') {
      return true;
    }
    const expectedOrigin = resolveExpectedRequestOrigin(req);
    if (expectedOrigin === null || parsedRefererOrigin !== expectedOrigin) {
      return true;
    }
  }

  return false;
}

export function createApiRouter(deps: ApiRouterDeps) {
  const { respond } = deps;
  const handleOcrRequest = createOcrRouter({
    getOcrConfigService: () => deps.getOcrConfigService?.() ?? null,
    getLocalPpocrModelManager: () => deps.getLocalPpocrModelManager?.() ?? null,
    getParseJobQueue: () => deps.getParseJobQueue?.() ?? null,
    respond,
  });

  const handleNotesRequest = createNotesRouter({
    clock: deps.clock,
    getNoteService: () => deps.getNoteService?.() ?? null,
    respond,
  });

  const handleOfflineRequest = createOfflineRouter({
    getOfflineSyncService: () => deps.getOfflineSyncService?.() ?? null,
    respond,
  });

  const handleExportRequest = createExportRouter({
    getExportContext: () => deps.getExportContext?.() ?? null,
    respond,
  });

  const handleLibraryRequest = createLibraryRouter({
    getPrepOrchestrator: deps.getPrepOrchestrator,
    getBookService: () => deps.getBookService?.() ?? null,
    getParseJobQueue: () => deps.getParseJobQueue?.() ?? null,
    getSseHub: () => deps.getSseHub?.() ?? null,
    maxUploadBytes: deps.maxUploadBytes,
    respond,
  });

  function sendMethodNotAllowed(
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ): void {
    respond.sendError(
      res,
      405,
      {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: `Method ${method} is not allowed on ${pathname}.`,
          retryable: false,
        },
      },
      { headOnly },
    );
  }

  return async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean,
  ): Promise<void> {
    if (!SAFE_HTTP_METHODS.has(method) && isCrossSiteMutatingRequest(req)) {
      respond.sendError(
        res,
        403,
        {
          error: {
            code: 'FORBIDDEN',
            category: 'auth',
            message: 'Cross-site request rejected.',
            retryable: false,
          },
        },
        { headOnly },
      );
      return;
    }

    if (pathname === API_ROUTES.health) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }

      const backupStatus = deps.getBackupRestoreService?.()?.getStatus();
      const health: HealthResponse = {
        status: 'ok',
        service: APP_CODENAME,
        version: deps.appVersion,
        schemaVersion: deps.getSchemaVersion(),
        timestamp: deps.clock.toIsoString(),
        authMode: deps.authMode,
        ...(backupStatus?.isRestoring
          ? { restoring: true, step: backupStatus.currentStep }
          : {}),
      };
      respond.sendJson(res, 200, health, { headOnly });
      return;
    }

    const backupService = deps.getBackupRestoreService?.();
    if (backupService && backupService.getStatus().isRestoring) {
      if (pathname === BACKUP_API_ROUTES.restoreStatus) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendMethodNotAllowed(res, method, pathname, headOnly);
          return;
        }
        if (deps.authMode === 'password' && !readSessionTokenFromRequest(req)) {
          respond.sendError(
            res,
            401,
            {
              error: {
                code: 'UNAUTHORIZED',
                category: 'auth',
                message: 'Authentication required.',
                retryable: false,
              },
            },
            { headOnly },
          );
          return;
        }
        const status = backupService.getStatus();
        respond.sendJson(
          res,
          200,
          {
            isRestoring: status.isRestoring,
            currentStep: status.currentStep,
            lastResult: null,
          },
          { headOnly },
        );
        return;
      }
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'MAINTENANCE_RESTORING',
            category: 'network',
            message: '正在执行数据备份热恢复，请稍候几秒再试',
            retryable: true,
          },
        },
        { headOnly, extraHeaders: { 'retry-after': '2' } },
      );
      return;
    }

    const auth = deps.getAuthService();
    const capabilities = deps.getCapabilitiesService();
    if (auth === null || capabilities === null) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Server is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return;
    }

    const sessionToken = readSessionTokenFromRequest(req);
    const secureCookie = isSecureRequest(req);

    // D86: while owner password is not yet initialized under password mode,
    // only local loopback sockets may access API endpoints (including /v1/auth/setup).
    const setupRequired =
      deps.authMode === 'password' && !auth.getStatus(undefined).initialized;
    if (setupRequired && !isLoopbackRemoteAddress(req)) {
      respond.sendError(
        res,
        403,
        {
          error: {
            code: 'FORBIDDEN',
            category: 'auth',
            message:
              'Owner password must be configured from local loopback before remote access is allowed.',
            retryable: false,
          },
        },
        { headOnly },
      );
      return;
    }

    // Public auth & capabilities routes.
    if (pathname === API_ROUTES.authStatus) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      respond.sendJson(res, 200, auth.getStatus(sessionToken), { headOnly });
      return;
    }

    if (pathname === API_ROUTES.authSetup) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      const created = await auth.setupOwner({
        password: body.password,
        username: body.username,
        deviceLabel:
          typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        userAgent: getHeaderString(req, 'user-agent'),
        ip: extractClientIp(req),
      });
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: true,
        username: created.username,
      };
      respond.sendJson(res, 201, payload, {
        extraHeaders: {
          'set-cookie': serializeSessionCookie(created.sessionToken, {
            maxAgeSeconds: created.maxAgeSeconds,
            secure: secureCookie,
          }),
        },
      });
      return;
    }

    if (pathname === API_ROUTES.authLogin) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      const created = await auth.login({
        password: body.password,
        username: body.username,
        deviceLabel:
          typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        userAgent: getHeaderString(req, 'user-agent'),
        ip: extractClientIp(req),
      });
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: true,
        username: created.username,
      };
      respond.sendJson(res, 200, payload, {
        extraHeaders: {
          'set-cookie': serializeSessionCookie(created.sessionToken, {
            maxAgeSeconds: created.maxAgeSeconds,
            secure: secureCookie,
          }),
        },
      });
      return;
    }

    if (pathname === AUTH_PAIRING_API_ROUTES.pairConsume) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      const created = auth.consumePairingToken({
        rawToken: body.rawToken,
        deviceLabel:
          typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        userAgent: getHeaderString(req, 'user-agent'),
        ip: req.socket.remoteAddress ?? null,
        isLoopback: isLoopbackRemoteAddress(req),
      });
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: true,
        username: created.username,
      };
      respond.sendJson(res, 200, payload, {
        extraHeaders: {
          'set-cookie': serializeSessionCookie(created.sessionToken, {
            maxAgeSeconds: created.maxAgeSeconds,
            secure: secureCookie,
          }),
        },
      });
      return;
    }

    if (pathname === API_ROUTES.authResetPassword) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      const result = await auth.resetPasswordWithToken({
        token: body.token,
        newPassword: body.newPassword,
      });
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: false,
        revokedSessionCount: result.revokedSessionCount,
      };
      respond.sendJson(res, 200, payload, {
        extraHeaders: {
          'set-cookie': serializeClearSessionCookie(secureCookie),
        },
      });
      return;
    }

    if (pathname === API_ROUTES.capabilities) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const authenticated =
        deps.authMode === 'none' ||
        auth.authenticateSession(sessionToken, { touchLastSeen: false }) !==
          null;
      const bookId = searchParams.get('bookId') ?? undefined;
      respond.sendJson(
        res,
        200,
        capabilities.getCapabilities({ authenticated, bookId }),
        { headOnly },
      );
      return;
    }

    const localTlsCa = deps.getLocalTlsCa?.();
    if (
      localTlsCa &&
      (await handlePublicSystemTlsRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        localTlsCa,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
      ))
    )
      return;

    // Fail-closed auth gate for all remaining /v1/* routes under AUTH_MODE=password.
    let currentSession: AuthenticatedSession | null = null;
    if (deps.authMode === 'password') {
      currentSession = auth.authenticateSession(sessionToken);
      if (currentSession === null) {
        respond.sendError(
          res,
          401,
          {
            error: {
              code: 'UNAUTHORIZED',
              category: 'auth',
              message: 'Authentication required.',
              retryable: false,
            },
          },
          { headOnly },
        );
        return;
      }
    } else if (sessionToken) {
      currentSession = auth.authenticateSession(sessionToken);
    }

    if (pathname === AUTH_PAIRING_API_ROUTES.pairToken) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      auth.validatePairingTokenInput({
        targetOrigin: body.targetOrigin,
        tlsMode: body.tlsMode,
      });
      const activeLocalTlsCa = deps.getLocalTlsCa?.();
      if (activeLocalTlsCa) {
        await activeLocalTlsCa.ensureFreshLeafCertificate();
      }
      const result = auth.createPairingToken({
        targetOrigin: body.targetOrigin,
        tlsMode: body.tlsMode,
      });
      respond.sendJson(res, 200, result);
      return;
    }

    if (pathname === API_ROUTES.authLogout) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      auth.logout(sessionToken);
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: deps.authMode === 'none',
      };
      respond.sendJson(res, 200, payload, {
        extraHeaders: {
          'set-cookie': serializeClearSessionCookie(secureCookie),
        },
      });
      return;
    }

    if (pathname === API_ROUTES.authSessions) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const payload: AuthSessionsResponse = {
        sessions: auth.listSessions(currentSession?.sessionId ?? null),
      };
      respond.sendJson(res, 200, payload, { headOnly });
      return;
    }

    if (pathname.startsWith(SESSION_DELETE_PREFIX)) {
      if (method !== 'DELETE') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const rawId = pathname.slice(SESSION_DELETE_PREFIX.length);
      if (rawId.length === 0 || rawId.includes('/')) {
        respond.sendError(
          res,
          400,
          {
            error: {
              code: 'VALIDATION_ERROR',
              category: 'auth',
              message: 'Invalid session ID.',
              retryable: false,
            },
          },
          { headOnly },
        );
        return;
      }
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(rawId);
      } catch {
        respond.sendError(
          res,
          400,
          {
            error: {
              code: 'VALIDATION_ERROR',
              category: 'auth',
              message: 'Invalid session ID encoding.',
              retryable: false,
            },
          },
          { headOnly },
        );
        return;
      }

      const revoked = auth.revokeSession(sessionId);
      if (!revoked) {
        respond.sendError(
          res,
          404,
          {
            error: {
              code: 'NOT_FOUND',
              category: 'auth',
              message: `Active session not found: ${sessionId}`,
              retryable: false,
            },
          },
          { headOnly },
        );
        return;
      }

      const revokedSelf =
        currentSession !== null && currentSession.sessionId === sessionId;
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: deps.authMode === 'none' || !revokedSelf,
        revokedSessionCount: 1,
      };
      respond.sendJson(res, 200, payload, {
        extraHeaders: revokedSelf
          ? { 'set-cookie': serializeClearSessionCookie(secureCookie) }
          : undefined,
      });
      return;
    }

    if (pathname === API_ROUTES.authChangePassword) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return;
      }
      const body = await readJsonBody(req);
      const result = await auth.changePassword({
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        currentSessionId: currentSession?.sessionId ?? null,
        revokeOtherSessions: body.revokeOtherSessions === true,
      });
      const payload: AuthActionResponse = {
        ok: true,
        authenticated: true,
        revokedSessionCount: result.revokedSessionCount,
      };
      respond.sendJson(res, 200, payload);
      return;
    }

    if (
      await handleSettingsRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        capabilities,
        respond,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
        () => deps.getPrepOrchestrator?.()?.settingsChanged(),
      )
    )
      return;

    const hostUpdateStore = deps.getHostUpdateStore?.();
    if (
      hostUpdateStore &&
      (await handleHostUpdateRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        hostUpdateStore,
        respond,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
      ))
    )
      return;

    const hostLanStore = deps.getHostLanStore?.();
    if (
      hostLanStore &&
      (await handleHostLanRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        hostLanStore,
        () => auth.hasOwnerCredential(),
        respond,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
        deps.logInfo,
      ))
    )
      return;

    if (
      backupService &&
      (await handleBackupRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        backupService,
        respond,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
        deps.maxBackupUploadBytes,
      ))
    )
      return;

    if (
      localTlsCa &&
      deps.getTlsStatusContext &&
      (await handleProtectedSystemTlsRequest(
        req,
        res,
        method,
        pathname,
        headOnly,
        localTlsCa,
        deps.getTlsStatusContext,
        respond,
        () => sendMethodNotAllowed(res, method, pathname, headOnly),
      ))
    )
      return;

    if (await deps.handleRetrievalRoute?.(req, res, method, pathname, headOnly))
      return;
    const handledByOcr = await handleOcrRequest(
      req,
      res,
      method,
      pathname,
      headOnly,
    );
    if (handledByOcr) {
      return;
    }

    const handledByNotes = await handleNotesRequest(
      req,
      res,
      method,
      pathname,
      searchParams,
      headOnly,
    );
    if (handledByNotes) {
      return;
    }

    const handledByOffline = await handleOfflineRequest(
      req,
      res,
      method,
      pathname,
      searchParams,
      headOnly,
    );
    if (handledByOffline) {
      return;
    }

    const handledByExport = await handleExportRequest(
      req,
      res,
      method,
      pathname,
      searchParams,
      headOnly,
    );
    if (handledByExport) {
      return;
    }

    const checkpoints = deps.getLearningRuntime?.();
    if (
      checkpoints &&
      (await handleReviewRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        checkpoints,
        capabilities,
        respond,
      ))
    )
      return;
    if (
      checkpoints &&
      (await handleQuizRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        checkpoints,
        deps.getNoteService?.() ?? null,
        respond,
      ))
    )
      return;
    if (
      checkpoints &&
      (await handlePostReadingRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        checkpoints,
        respond,
      ))
    )
      return;
    if (
      checkpoints &&
      (await handleBookSynthesisRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        checkpoints,
        respond,
      ))
    )
      return;
    if (
      checkpoints &&
      (await handleCheckpointRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        checkpoints,
        respond,
      ))
    )
      return;
    const sessions = deps.getSessionContext?.();
    if (
      sessions &&
      (await handleCognitiveSessionRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        sessions,
        respond,
        {
          onProgressUpserted: (bookId, chapterId) => {
            deps.getPrepOrchestrator?.()?.onChapterEntered(bookId, chapterId);
          },
        },
      ))
    )
      return;
    const companion = deps.getCompanionService?.();
    if (
      companion &&
      (await handleCompanionRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        companion,
        respond,
      ))
    )
      return;
    const chat = deps.getChatService?.();
    if (
      chat &&
      (await handleChatRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        chat,
        respond,
      ))
    )
      return;
    const prep = deps.getPrepOrchestrator?.();
    const reflective = deps.getReflectiveEntryService?.();
    if (
      reflective &&
      (await handleReflectivePrepRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        reflective,
        respond,
      ))
    )
      return;
    if (
      prep &&
      (await handlePrepRequest(
        req,
        res,
        method,
        pathname,
        searchParams,
        prep,
        respond,
      ))
    )
      return;
    const handledByLibrary = await handleLibraryRequest(
      req,
      res,
      method,
      pathname,
      searchParams,
      headOnly,
    );
    if (handledByLibrary) {
      return;
    }

    if (
      deps.handleModelsRoute &&
      (await deps.handleModelsRoute(req, res, method, pathname, headOnly))
    ) {
      if (method !== 'GET' && !headOnly) prep?.resumeQueued();
      return;
    }

    if (
      deps.handleAcpRoute &&
      (await deps.handleAcpRoute(req, res, method, pathname, headOnly))
    ) {
      if (method !== 'GET' && !headOnly) prep?.resumeQueued();
      return;
    }

    respond.sendError(
      res,
      404,
      {
        error: {
          code: 'NOT_FOUND',
          category: 'network',
          message: `Unknown API route: ${pathname}`,
          retryable: false,
        },
      },
      { headOnly },
    );
  };
}
