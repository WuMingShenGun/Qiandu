import type { ApiErrorCode } from '@qiandu/shared';

export interface EndpointContract {
  readonly method: string;
  readonly path: string;
  readonly request: string;
  readonly success: string;
  readonly errors: string;
  readonly source: string;
}

export const GLOBAL_ERRORS = new Set([
  '405 VALIDATION_ERROR',
  '413 VALIDATION_ERROR',
  '415 VALIDATION_ERROR',
  '500 INTERNAL_ERROR',
]);

export const STATUS_CODES: Readonly<Record<string, ApiErrorCode>> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'VALIDATION_ERROR',
  409: 'SUBMISSION_CONFLICT',
  410: 'NOT_FOUND',
  413: 'VALIDATION_ERROR',
  415: 'VALIDATION_ERROR',
  416: 'VALIDATION_ERROR',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  499: 'TASK_FAILED',
  500: 'INTERNAL_ERROR',
  502: 'UPSTREAM_ERROR',
  503: 'MODEL_UNAVAILABLE',
};

const contracts: EndpointContract[] = [];
type ContractRow = readonly [
  route: `${'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'} /v1/${string}`,
  request: string,
  success: string,
  errors: string,
];
function group(source: string, rows: readonly ContractRow[]) {
  for (const [route, request, success, errors] of rows) {
    const [method, path] = route.split(' ');
    contracts.push({
      method: method!,
      path: path!,
      request,
      success,
      errors,
      source,
    });
  }
}

group('api-router.ts', [
  ['GET /v1/health', 'none', '200 HealthResponse', '405'],
  [
    'GET /v1/capabilities',
    'none; query:bookId',
    '200 CapabilitiesResponse',
    '404',
  ],
  ['GET /v1/auth/status', 'none', '200 AuthStatusResponse', '405'],
  [
    'POST /v1/auth/setup',
    'AuthSetupRequest',
    '201 AuthActionResponse',
    '400 403',
  ],
  [
    'POST /v1/auth/login',
    'AuthLoginRequest',
    '200 AuthActionResponse',
    '400 401 403 429',
  ],
  [
    'POST /v1/auth/reset-password',
    'AuthResetPasswordRequest',
    '200 AuthActionResponse',
    '400 401 403',
  ],
  ['POST /v1/auth/logout', 'none', '200 AuthActionResponse', '401 403'],
  ['GET /v1/auth/sessions', 'none', '200 AuthSessionsResponse', '401'],
  [
    'DELETE /v1/auth/sessions/:sessionId',
    'none',
    '200 AuthActionResponse',
    '400 401 404',
  ],
  [
    'POST /v1/auth/change-password',
    'AuthChangePasswordRequest',
    '200 AuthActionResponse',
    '400 401 403',
  ],
  [
    'POST /v1/auth/pair-token',
    'CreatePairTokenRequest',
    '200 CreatePairTokenResponse',
    '400 401 403',
  ],
  [
    'POST /v1/auth/pair-consume',
    'ConsumePairTokenRequest',
    '200 AuthActionResponse',
    '400 401 403 429',
  ],
]);
group('settings-router.ts', [
  [
    'PATCH /v1/settings/ai-enabled',
    'AiEnabledSettingRequest',
    '200 AiEnabledSettingResponse',
    '400 401',
  ],
  ['GET /v1/settings/cognitive', 'none', '200 CognitiveRuntimeSettings', '401'],
  [
    'PATCH /v1/settings/cognitive',
    'UpdateCognitiveSettingsRequest',
    '200 CognitiveRuntimeSettings',
    '400 401',
  ],
  ['GET /v1/settings/privacy', 'none', '200 PrivacyReadingSettings', '401'],
  [
    'PATCH /v1/settings/privacy',
    'UpdatePrivacyReadingSettingsRequest',
    '200 PrivacyReadingSettings',
    '400 401',
  ],
]);
group('host-update-router.ts', [
  ['GET /v1/system/host-update', 'none', '200 HostUpdateResponse', '401'],
  [
    'POST /v1/system/host-update/action',
    'HostUpdateActionRequest',
    '200/202 HostUpdateActionResponse',
    '400 401',
  ],
]);
group('host-lan-router.ts', [
  ['GET /v1/system/host-lan', 'none', '200 HostLanResponse', '401'],
  [
    'POST /v1/system/host-lan/action',
    'HostLanActionRequest',
    '200/202 HostLanActionResponse',
    '400 401',
  ],
]);
group('system-tls-router.ts', [
  ['GET /v1/system/tls-status', 'none', '200 SystemTlsStatusResponse', '401'],
  [
    'GET /v1/system/local-ca.crt',
    'none',
    '200 application/x-x509-ca-cert',
    '405',
  ],
  [
    'GET /v1/system/local-ca.mobileconfig',
    'none',
    '200 application/x-apple-aspen-config',
    '405',
  ],
]);
group('embedding-router.ts', [
  ['GET /v1/settings/embedding', 'none', '200 EmbeddingSettingsRecord', '401'],
  [
    'PATCH /v1/settings/embedding',
    'UpdateEmbeddingSettingsRequest',
    '200 EmbeddingSettingsRecord',
    '400 401',
  ],
  [
    'POST /v1/settings/embedding/test',
    'UpdateEmbeddingSettingsRequest',
    '200 EmbeddingTestResponse',
    '400 401 502',
  ],
  [
    'POST /v1/settings/embedding/reindex',
    '{}',
    '200/202 EmbeddingIndexStatusRecord',
    '400 401',
  ],
  [
    'GET /v1/settings/embedding/status',
    'none',
    '200 EmbeddingIndexStatusRecord',
    '401',
  ],
]);
group('web-search-router.ts', [
  ['GET /v1/settings/web-search', 'none', '200 WebSearchListResponse', '401'],
  [
    'POST /v1/settings/web-search',
    'CreateWebSearchRequest',
    '201 WebSearchProviderRecord',
    '400 401',
  ],
  [
    'GET /v1/settings/web-search/:providerId',
    'none',
    '200 WebSearchProviderRecord',
    '400 401 404',
  ],
  [
    'PATCH /v1/settings/web-search/:providerId',
    'UpdateWebSearchRequest',
    '200 WebSearchProviderRecord',
    '400 401 404',
  ],
  [
    'DELETE /v1/settings/web-search/:providerId',
    'none',
    '200 {deletedId}',
    '400 401 404',
  ],
  [
    'POST /v1/settings/web-search/:providerId/test',
    '{}',
    '200 WebSearchTestResponse',
    '400 401 404 409 502',
  ],
]);
group('models-router.ts', [
  ['GET /v1/models/presets', 'none', '200 ModelPresetsResponse', '401'],
  [
    'GET /v1/models/routing-defaults',
    'none',
    '200 TierRoutingDefaultsResponse',
    '401',
  ],
  [
    'PUT /v1/models/routing-defaults',
    'UpdateTierRoutingDefaultsRequest',
    '200 TierRoutingDefaultsResponse',
    '400 401',
  ],
  ['GET /v1/providers', 'none', '200 ProvidersListResponse', '401'],
  [
    'POST /v1/providers',
    'CreateProviderRequest',
    '201 ProviderResponse',
    '400 409',
  ],
  [
    'POST /v1/providers/reorder',
    'ReorderProvidersRequest',
    '200 ProvidersListResponse',
    '400',
  ],
  ['GET /v1/providers/:providerId', 'none', '200 ProviderResponse', '400 404'],
  [
    'PATCH /v1/providers/:providerId',
    'UpdateProviderRequest',
    '200 ProviderResponse',
    '400 404',
  ],
  ['DELETE /v1/providers/:providerId', 'none', '200 {ok:true,id}', '404'],
  [
    'POST /v1/providers/:providerId/test',
    'ProviderTestRequest',
    '200 ProviderTestResponse',
    '400 404',
  ],
  [
    'GET /v1/providers/:providerId/upstream-models',
    'none',
    '200 UpstreamModelsResponse',
    '400 404',
  ],
  [
    'POST /v1/providers/:providerId/sync-capabilities',
    'none',
    '200 SyncProviderCapabilitiesResponse',
    '400 404',
  ],
  ['GET /v1/models', 'none; query:providerId', '200 ModelsListResponse', '401'],
  ['POST /v1/models', 'CreateModelRequest', '201 ModelResponse', '400 404 409'],
  [
    'POST /v1/models/reorder',
    'ReorderModelsRequest',
    '200 ModelsListResponse',
    '400',
  ],
  [
    'POST /v1/models/probe',
    'ProtocolProbeRequest',
    '200 ProtocolProbeResponse',
    '400 404',
  ],
  [
    'POST /v1/models/invoke',
    'ModelInvokeRequest',
    '200 ModelInvokeResponse + sse:GatewayStreamEvent',
    '400 403 404 409 499 503',
  ],
  [
    'GET /v1/models/capability-catalog',
    'none',
    '200 CapabilityCatalogResponse',
    '401',
  ],
  [
    'POST /v1/models/capability-catalog/refresh',
    '{}',
    '200 CapabilityCatalogRefreshResponse',
    '400 401 502',
  ],
  ['GET /v1/models/:id', 'none', '200 ModelResponse', '404'],
  [
    'PATCH /v1/models/:id',
    'UpdateModelRequest',
    '200 ModelResponse',
    '400 404',
  ],
  ['DELETE /v1/models/:id', 'none', '200 {ok:true,id}', '404'],
  [
    'POST /v1/models/:id/confirm-capabilities',
    'ConfirmModelCapabilitiesRequest',
    '200 ModelResponse',
    '400 404',
  ],
  [
    'GET /v1/usage/logs',
    'none; query:bookId,limit,modelId,providerId,status,taskType',
    '200 UsageLogsResponse',
    '400',
  ],
  [
    'GET /v1/usage/analytics',
    'none; query:bookId,dimension,from,providerId,taskType,to,tzOffsetMinutes',
    '200 UsageAnalyticsResponse',
    '400',
  ],
  [
    'GET /v1/usage/export.csv',
    'none; query:bookId,from,providerId,taskType,to,tzOffsetMinutes',
    '200 text/csv',
    '400',
  ],
]);
group('acp-router.ts', [
  ['GET /v1/acp/presets', 'none', '200 AcpPresetsResponse', '401'],
  ['GET /v1/acp/providers', 'none', '200 AcpProvidersListResponse', '401'],
  [
    'POST /v1/acp/providers',
    'CreateAcpProviderRequest',
    '201 AcpProviderResponse',
    '400 409',
  ],
  [
    'GET /v1/acp/providers/:providerId',
    'none',
    '200 AcpProviderResponse',
    '404',
  ],
  [
    'PATCH /v1/acp/providers/:providerId',
    'UpdateAcpProviderRequest',
    '200 AcpProviderResponse',
    '400 404',
  ],
  ['DELETE /v1/acp/providers/:providerId', 'none', '200 {ok:true,id}', '404'],
  [
    'POST /v1/acp/providers/:providerId/login/start',
    'AcpLoginStartRequest',
    '200 AcpLoginStartResponse',
    '400 404 502',
  ],
  [
    'POST /v1/acp/providers/:providerId/login/complete',
    'AcpLoginCompleteRequest',
    '200 AcpLoginCompleteResponse',
    '400 404 502',
  ],
  [
    'POST /v1/acp/providers/:providerId/login/verify-existing',
    'AcpVerifyExistingRequest',
    '200 AcpVerifyExistingResponse',
    '400 404 409',
  ],
  [
    'POST /v1/acp/providers/:providerId/logout',
    'none',
    '200 AcpLogoutResponse',
    '404',
  ],
  [
    'POST /v1/acp/providers/:providerId/test',
    'AcpTestRequest',
    '200 AcpTestResponse',
    '400 404',
  ],
  [
    'POST /v1/acp/providers/:providerId/refresh-models',
    'none',
    '200 AcpRefreshModelsResponse',
    '401 404 502',
  ],
  [
    'GET /v1/acp/providers/:providerId/usage',
    'none; query:refresh',
    '200 AcpUsageResponse',
    '400 401 404',
  ],
  [
    'GET /v1/acp/providers/:providerId/accounts',
    'none',
    '200 AcpAccountsListResponse',
    '400 404',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts',
    'CreateAcpAccountRequest',
    '201 AcpAccountResponse',
    '400 404 409',
  ],
  [
    'PATCH /v1/acp/providers/:providerId/accounts/:accountId',
    'UpdateAcpAccountRequest',
    '200 AcpAccountResponse',
    '400 404 409',
  ],
  [
    'DELETE /v1/acp/providers/:providerId/accounts/:accountId',
    'none',
    '200 AcpAccountDeleteResponse',
    '400 404',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/activate',
    'none',
    '200 AcpAccountResponse',
    '400 404 409',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/login/start',
    'AcpLoginStartRequest',
    '200 AcpLoginStartResponse',
    '400 404 502',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/login/complete',
    'AcpLoginCompleteRequest',
    '200 AcpLoginCompleteResponse',
    '400 404 502',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/login/verify-existing',
    'AcpVerifyExistingRequest',
    '200 AcpVerifyExistingResponse',
    '400 404 409',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/logout',
    'none',
    '200 AcpLogoutResponse',
    '400 404',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/test',
    'AcpTestRequest',
    '200 AcpTestResponse',
    '400 404',
  ],
  [
    'GET /v1/acp/providers/:providerId/accounts/:accountId/usage',
    'none; query:refresh',
    '200 AcpUsageResponse',
    '400 401 404 409',
  ],
]);
group('library-router.ts', [
  [
    'GET /v1/books',
    'none; query:includeDeleted',
    '200 BooksListResponse',
    '401',
  ],
  ['POST /v1/books', 'pdf-upload', '200/201 UploadBookResponse', '400 413'],
  [
    'POST /v1/books/upload',
    'pdf-upload',
    '200/201 UploadBookResponse',
    '400 413',
  ],
  ['GET /v1/books/trash', 'none', '200 BooksListResponse', '401'],
  [
    'DELETE /v1/books/trash',
    'ClearTrashRequest',
    '200 ClearTrashResponse',
    '400 401 413 415 500',
  ],
  [
    'DELETE /v1/books/trash/:bookId',
    'none',
    '200 PurgeExpiredBooksResponse',
    '401 404 409 500',
  ],
  [
    'POST /v1/books/purge-expired',
    'none',
    '200 PurgeExpiredBooksResponse',
    '401 500',
  ],
  ['GET /v1/books/:bookId', 'none', '200 BookDetailResponse', '404'],
  [
    'PATCH /v1/books/:bookId',
    'UpdateBookMetadataRequest',
    '200 {book:BookSummary}',
    '400 404',
  ],
  ['DELETE /v1/books/:bookId', 'none', '200 SoftDeleteBookResponse', '404'],
  [
    'GET /v1/books/:bookId/pdf',
    'none; header:Range',
    '200/206 pdf',
    '401 404 416',
  ],
  [
    'POST /v1/books/:bookId/restore',
    'none',
    '200 RestoreBookResponse',
    '404 410',
  ],
  [
    'GET /v1/books/:bookId/pages',
    'none; query:layer',
    '200 BookPagesResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/page-blocks',
    'none; query:from,layer,to',
    '200 GetBookPageBlocksResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/media-assets',
    'none; query:from,to',
    '200 BookMediaAssetsResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/media-assets/:assetId/file',
    'none',
    '200 binary',
    '401 404',
  ],
  [
    'POST /v1/books/:bookId/epub/reparse-spine',
    'ReparseEpubSpineRequest',
    '200 ReparseEpubSpineResponse',
    '400 404 422',
  ],
  ['GET /v1/books/:bookId/chapters', 'none', '200 BookChaptersResponse', '404'],
  [
    'POST /v1/books/:bookId/chapters/redetect',
    'RedetectChaptersRequest',
    '200 RedetectChaptersResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/chapters/merge',
    'MergeChaptersRequest',
    '200 MergeChaptersResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/chapters/reclassify',
    'optional-empty',
    '200 ReclassifyChaptersResponse',
    '400 404 409 499',
  ],
  [
    'POST /v1/books/:bookId/crop-margins/recompute',
    'optional-empty',
    '200 RecomputeBookCropMarginsResponse',
    '400 404',
  ],
  ['GET /v1/jobs/:jobId', 'none', '200 JobResponse', '404'],
  [
    'GET /v1/jobs/:jobId/events',
    'none',
    '200 sse:ParseJobSsePayload',
    '404 429',
  ],
  [
    'POST /v1/jobs/:jobId/retry',
    'RetryJobRequest',
    '200 JobResponse',
    '400 403 404 409 503',
  ],
  ['POST /v1/jobs/:jobId/cancel', 'none', '200 JobResponse', '404 409'],
]);
group('cognitive-prep-router.ts', [
  ['GET /v1/books/:bookId/prep', 'none', '200 BookPrepResponse', '404'],
  [
    'POST /v1/books/:bookId/prep',
    'optional-empty',
    '202 TriggerBookPrepResponse',
    '400 403 404 409 503',
  ],
  [
    'POST /v1/books/:bookId/prep/rerun',
    'PrepRerunRequest',
    '202 TriggerBookPrepResponse',
    '400 403 404 409 503',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/prep/rerun',
    'PrepRerunRequest',
    '202 TriggerBookPrepResponse',
    '400 403 404 409 503',
  ],
  [
    'PATCH /v1/books/:bookId/qa-language',
    '{qaLanguage}',
    '200 BookQaLanguageResponse',
    '400 404',
  ],
  [
    'PATCH /v1/books/:bookId/chapters/:chapterId/section-kind',
    'UpdateChapterSectionKindRequest',
    '200 ChapterSectionKindResponse',
    '400 404',
  ],
  [
    'PATCH /v1/books/:bookId/chapters/:chapterId/prep-enabled',
    'UpdateChapterPrepEnabledRequest',
    '200 ChapterPrepEnabledResponse',
    '400 404 409',
  ],
  [
    'GET /v1/books/:bookId/learning-records',
    'none',
    '200 BookLearningRecordsResponse',
    '404',
  ],
  [
    'POST /v1/books/:bookId/prep/structure',
    'none',
    '202 TriggerBookPrepResponse',
    '400 403 404 409 503',
  ],
]);
group('reflective-prep-router.ts', [
  [
    'POST /v1/books/:bookId/infer-sub-genre',
    'none',
    '200 InferSubGenreResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/reflective/entry-card',
    'none',
    '200 EntryCardResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/reflective/entry-card/dismiss',
    'DismissEntryCardRequest',
    '200 EntryCardResponse',
    '400 404 409',
  ],
]);
group('book-synthesis-router.ts', [
  [
    'GET /v1/books/:bookId/syntheses',
    'none',
    '200 BookSynthesesListResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/syntheses',
    'CreateBookSynthesisRequest',
    '201 BookSynthesisResponse',
    '400 404 409 422 503',
  ],
  [
    'POST /v1/books/:bookId/syntheses/:synthesisId/grade',
    'GradeBookSynthesisRequest',
    '200 sse:BookSynthesisStreamEvent',
    '400 404 409 422 503',
  ],
  [
    'POST /v1/books/:bookId/syntheses/:synthesisId/complete',
    'CompleteBookSynthesisRequest',
    '200 CompleteBookSynthesisResponse',
    '400 404',
  ],
]);
group('cognitive-session-router.ts', [
  ['GET /v1/books/:bookId/graph', 'none', '200 BookGraphResponse', '400 404'],
  [
    'GET /v1/books/:bookId/takeaways',
    'none',
    '200 BookTakeawaysResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/graph/corrections',
    'ApplyGraphCorrectionRequest',
    '200 ApplyGraphCorrectionResponse',
    '400 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/graph/corrections/:correctionId/resolve',
    'ResolveMergeCorrectionRequest',
    '200 ResolveMergeCorrectionResponse',
    '400 404 409',
  ],
  [
    'GET /v1/books/:bookId/graph/hidden',
    'none',
    '200 HiddenGraphItemsResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/progress',
    'none',
    '200 ReadingProgressResponse',
    '400 404',
  ],
  [
    'PUT /v1/books/:bookId/progress',
    'UpdateReadingProgressRequest',
    '200 ReadingProgressResponse',
    '400 404 422',
  ],
  [
    'POST /v1/books/:bookId/sessions',
    'StartLearningSessionRequest',
    '200 LearningSessionResponse',
    '400 404 422',
  ],
  [
    'GET /v1/books/:bookId/sessions/active',
    'none',
    '200 LearningSessionResponse',
    '400 404',
  ],
  [
    'PATCH /v1/sessions/:sessionId',
    'UpdateLearningSessionRequest',
    '200 LearningSessionResponse',
    '400 404 409 422',
  ],
  [
    'GET /v1/books/:bookId/chapters/:chapterId/pre-reading',
    'none',
    '200 PreReadingStateResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/pre-reading',
    'SubmitPreReadingRequest',
    '200 PreReadingStateResponse',
    '400 404 409 422',
  ],
]);
group('cognitive-checkpoint-router.ts', [
  [
    'GET /v1/books/:bookId/chapters/:chapterId/checkpoints',
    'none',
    '200 ChapterCheckpointsResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/draft',
    'CheckpointDraftRequest',
    '200 CheckpointDraftResponse',
    '400 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/hint',
    'CheckpointHintRequest',
    '200 CheckpointHintResponse',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/rescue',
    'CheckpointRescueRequest',
    '200 CheckpointRescueResponse',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/submit',
    'SubmitCheckpointRequest',
    '200 sse:CheckpointStreamEvent',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/preview-adjust',
    'PreviewCheckpointAdjustRequest',
    '200 PreviewCheckpointAdjustResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/confirm',
    'ConfirmCheckpointRequest',
    '200 ConfirmCheckpointResponse',
    '400 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/threads',
    'CreateCheckpointThreadRequest',
    '200 CreateCheckpointThreadResponse',
    '400 404 409',
  ],
  [
    'DELETE /v1/books/:bookId/checkpoints/:questionId/threads/:threadId',
    'none',
    '200 DeleteCheckpointThreadResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/threads/:threadId/backtrack',
    'BacktrackCheckpointThreadRequest',
    '200 BacktrackCheckpointThreadResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/followup',
    'FollowupCheckpointRequest',
    '200 sse:CheckpointFollowupStreamEvent',
    '400 403 404 409 422 503',
  ],
]);
group('companion-router.ts', [
  [
    'GET /v1/books/:bookId/companion/threads',
    'none',
    '200 CompanionThreadsResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/companion/threads',
    'CompanionCreateThreadRequest',
    '201 CompanionThreadResponse',
    '400 404 422',
  ],
  [
    'GET /v1/books/:bookId/companion/threads/:threadId',
    'none',
    '200 CompanionThreadResponse',
    '400 404',
  ],
  [
    'PATCH /v1/books/:bookId/companion/threads/:threadId',
    'CompanionUpdateThreadRequest',
    '200 CompanionThreadResponse',
    '400 404 409 422',
  ],
  [
    'DELETE /v1/books/:bookId/companion/threads/:threadId',
    'none',
    '200 CompanionDeleteThreadResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/turn',
    'CompanionTurnRequest',
    '200 sse:CompanionStreamEvent',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/cancel',
    'CompanionCancelRequest',
    '200 CompanionCancelResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/confirm',
    'CompanionConfirmRequest',
    '200 CompanionConfirmResponse',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/backtrack',
    'CompanionBacktrackRequest',
    '201 CompanionBacktrackResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/chapters/:chapterId/companion/overview',
    'none',
    '200 CompanionOverviewResponse',
    '400 404 409',
  ],
]);
group('cognitive-post-router.ts', [
  [
    'GET /v1/books/:bookId/chapters/:chapterId/post-reading',
    'none',
    '200 PostReadingStateResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/post-reading/mode',
    'PostReadingModeRequest',
    '200 PostReadingStateResponse',
    '400 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/post-reading/free-recall/submit',
    'SubmitFreeRecallRequest',
    '200 PendingRecallVerdict',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/post-reading/free-recall/preview-adjust',
    'PreviewFreeRecallAdjustRequest',
    '200 PreviewFreeRecallAdjustResponse',
    '400 404 409',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/post-reading/free-recall/confirm',
    'ConfirmFreeRecallRequest',
    '200 ConfirmFreeRecallResponse',
    '400 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/post-reading/step',
    'PostReadingStepRequest',
    '200 PostReadingStateResponse',
    '400 403 404 409 422 422:QUALITY_GATE_FAILED 503',
  ],
]);
group('ocr-router.ts', [
  ['GET /v1/ocr/settings', 'none', '200 OcrSettingsResponse', '401'],
  [
    'PUT /v1/ocr/settings',
    'UpdateOcrSettingsRequest',
    '200 OcrSettingsResponse',
    '400',
  ],
  [
    'POST /v1/ocr/test',
    'TestOcrConnectionRequest',
    '200 TestOcrConnectionResponse',
    '400',
  ],
  ['GET /v1/ocr/local-models', 'none', '200 LocalModelsStatusResponse', '401'],
  [
    'POST /v1/ocr/local-models/download',
    'DownloadLocalModelRequest',
    '202 LocalModelDownloadResponse',
    '400 409',
  ],
  [
    'POST /v1/ocr/local-models/cancel',
    'CancelLocalModelDownloadRequest',
    '200 LocalModelsStatusResponse',
    '400',
  ],
  [
    'DELETE /v1/ocr/local-models/:tier',
    'none',
    '200 LocalModelsStatusResponse',
    '400 409',
  ],
  [
    'POST /v1/books/:bookId/ocr',
    'TriggerBookOcrRequest',
    '202 TriggerBookOcrResponse',
    '400 403 404 409',
  ],
]);
group('notes-router.ts', [
  [
    'POST /v1/books/:bookId/pages/:physicalPage/region-crop',
    'RegionCropRequest',
    '200 RegionCropResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/crops/:cropFile',
    'none',
    '200 image/png',
    '400 401 404',
  ],
  [
    'POST /v1/books/:bookId/region-visual-query',
    'RegionVisualQueryRequest',
    '200 sse:GatewayStreamEvent',
    '400 403 404 422 503',
  ],
  [
    'GET /v1/notes',
    'none; query:anchorStatus,bookId,category,hasBody,noteKind,q',
    '200 NotesListResponse',
    '400 404',
  ],
  [
    'GET /v1/books/:bookId/notes',
    'none',
    '200 BookNotesListResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/notes',
    'CreateNoteRequest + CreateNotesBatchRequest',
    '201 CreateNotesResponse',
    '400 404 422 422:ANCHOR_RELOCATE_FAILED',
  ],
  ['GET /v1/notes/:noteId', 'none', '200 {note:NoteRecord}', '400 404'],
  [
    'PATCH /v1/notes/:noteId',
    'UpdateNoteRequest',
    '200 {note:NoteRecord}',
    '400 404',
  ],
  ['DELETE /v1/notes/:noteId', 'none', '200 DeleteNoteResponse', '400 404'],
  [
    'POST /v1/notes/:noteId/reanchor',
    'ReanchorNoteRequest',
    '200 {note:NoteRecord}',
    '400 404 422 422:ANCHOR_RELOCATE_FAILED',
  ],
  [
    'POST /v1/notes/:noteId/undo-delete',
    'UndoDeleteNoteRequest',
    '200 UndoDeleteNoteResponse',
    '400 403 404 409',
  ],
]);
group('chat-router.ts', [
  [
    'POST /v1/books/:bookId/reflective/dialogue',
    'ReflectiveDialogueRequest',
    '200 ReflectiveDialogueResponse',
    '400 404',
  ],
  [
    'POST /v1/books/:bookId/selection-query',
    'SelectionQueryRequest',
    '200 sse:ChatStreamEvent',
    '400 403 404 409 503',
  ],
  [
    'POST /v1/chat/threads/:threadId/fork-free-chat',
    '{}',
    '201 {thread:ChatThreadRecord}',
    '400 403 404 503',
  ],
  [
    'GET /v1/chat/threads',
    'none; query:bookId',
    '200 {threads:ChatThreadRecord[]}',
    '400',
  ],
  [
    'POST /v1/chat/threads',
    'CreateChatThreadRequest',
    '201 {thread:ChatThreadRecord}',
    '400 404',
  ],
  [
    'GET /v1/chat/threads/:threadId',
    'none',
    '200 {thread:ChatThreadRecord,messages:ChatMessageRecord[]}',
    '400 404',
  ],
  [
    'DELETE /v1/chat/threads/:threadId',
    'none',
    '200 {deletedThreadId}',
    '400 404',
  ],
  [
    'POST /v1/chat/threads/:threadId/messages',
    'SendChatMessageRequest',
    '200 sse:ChatStreamEvent',
    '400 403 404 409 502 503',
  ],
  [
    'POST /v1/chat/threads/:threadId/cancel',
    '{requestId?}',
    '200 {canceled,requestId}',
    '400 404',
  ],
  [
    'POST /v1/chat/threads/:threadId/save-insight',
    'SaveInsightRequest',
    '201 SaveInsightResponse',
    '400 404 422 422:ANCHOR_RELOCATE_FAILED',
  ],
]);

group('review-router.ts', [
  [
    'GET /v1/review/summary',
    'none',
    '200 ReviewQueueSummaryResponse',
    '400 401',
  ],
  [
    'GET /v1/review/upcoming',
    'none; query:limit,tzOffset',
    '200 ReviewUpcomingResponse',
    '400 401',
  ],
  [
    'POST /v1/review/vacation/pause',
    'PauseVacationRequest',
    '200 PauseVacationResponse',
    '400 401 409',
  ],
  [
    'POST /v1/review/vacation/resume',
    'ResumeVacationRequest',
    '200 ResumeVacationResponse',
    '400 401 409',
  ],
  [
    'POST /v1/review/vacation/clear-soft-landing',
    'none',
    '200 ClearSoftLandingResponse',
    '400 401',
  ],
  [
    'POST /v1/review/postpone',
    'PostponeReviewDueRequest',
    '200 PostponeReviewDueResponse',
    '400 401 404',
  ],
  [
    'GET /v1/review/sessions/active',
    'none',
    '200 ActiveReviewSessionResponse',
    '400 401 503',
  ],
  [
    'POST /v1/review/sessions',
    'StartReviewSessionRequest',
    '200 ReviewSessionResponse',
    '400 401 409',
  ],
  [
    'GET /v1/review/sessions/:sessionId',
    'none',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/next',
    'NextReviewQuestionRequest',
    '200 NextReviewQuestionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'PATCH /v1/review/sessions/:sessionId/draft',
    'SaveReviewDraftRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/submit',
    'SubmitReviewRequest',
    '200 ReviewSubmissionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/grade',
    'GradeReviewRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/mental-reveal',
    'ReviewStageRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/keywords',
    'GradeReviewRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/evidence',
    'ReviewStageRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/variant',
    'GradeReviewRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/rating',
    'SaveReviewRatingRequest',
    '200 ReviewSessionResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/defer',
    'DeferReviewRequest',
    '200 DeferReviewResponse',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/review/sessions/:sessionId/close',
    'CloseReviewSessionRequest',
    '200 CloseReviewResponse',
    '400 401 403 404 409 503',
  ],
]);

group('quiz-router.ts', [
  [
    'GET /v1/books/:bookId/quizzes',
    'none',
    '200 QuizSessionListResponse',
    '400 401 404 409',
  ],
  [
    'POST /v1/books/:bookId/quizzes',
    'CreateQuizSessionRequest',
    '201 QuizSessionDetailResponse',
    '400 401 403 404 409 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'GET /v1/books/:bookId/quizzes/:sessionId',
    'none',
    '200 QuizSessionDetailResponse',
    '400 401 404 409',
  ],
  [
    'POST /v1/books/:bookId/quizzes/:sessionId/items/:itemId/grade',
    'GradeQuizItemRequest',
    '200 sse:QuizGradeStreamEvent',
    '400 401 403 404 409 422:QUALITY_GATE_FAILED 503',
  ],
  [
    'POST /v1/books/:bookId/quizzes/:sessionId/items/:itemId/followup',
    'FollowupQuizItemRequest',
    '200 sse:QuizFollowupStreamEvent',
    '400 401 403 404 409 503',
  ],
  [
    'POST /v1/books/:bookId/quizzes/:sessionId/items/:itemId/sync-fsrs',
    'SyncQuizItemFsrsRequest',
    '200 SyncQuizItemFsrsResponse',
    '400 401 404 409 422',
  ],
  [
    'POST /v1/books/:bookId/quizzes/:sessionId/items/:itemId/save-note',
    '{}',
    '200 SaveQuizItemNoteResponse',
    '400 401 404 409',
  ],
]);

group('offline-router.ts', [
  [
    'GET /v1/books/:bookId/offline-pack',
    'none',
    '200 BookOfflinePackResponse',
    '400 401 404 409 503',
  ],
  [
    'GET /v1/review/offline-snapshot',
    'none; query:limit',
    '200 ReviewOfflineSnapshotResponse',
    '400 401 503',
  ],
  [
    'POST /v1/offline/replay',
    'OfflineReplayRequest',
    '200 OfflineReplayResponse',
    '400 401 503',
  ],
]);

group('backup-router.ts', [
  [
    'POST /v1/backup/create',
    'CreateBackupRequest',
    '200 application/zip',
    '400 401 503:MAINTENANCE_RESTORING',
  ],
  [
    'POST /v1/backup/restore',
    'application/zip',
    '200 RestoreBackupResponse',
    '400 401 413 422 422:BACKUP_NEWER_THAN_APP 503:MAINTENANCE_RESTORING',
  ],
  ['GET /v1/backup/restore/status', 'none', '200 RestoreStatusResponse', '401'],
]);

group('export-router.ts', [
  [
    'GET /v1/books/:bookId/export/markdown',
    'none; query:bundle',
    '200 application/zip',
    '400 401 404 405 503:INTERNAL_ERROR',
  ],
  [
    'GET /v1/books/:bookId/export/json',
    'none',
    '200 BookExportJsonResponse',
    '400 401 404 405 503:INTERNAL_ERROR',
  ],
  [
    'GET /v1/export/library.zip',
    'none',
    '200 application/zip',
    '400 401 405 503:INTERNAL_ERROR',
  ],
]);

export const ENDPOINT_CONTRACTS: readonly EndpointContract[] = contracts;

// P3 graph and review endpoints are live.
export const PLANNED_ENDPOINT_CONTRACTS: readonly EndpointContract[] = [];
