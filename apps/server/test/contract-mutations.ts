type Replacement = readonly [
  scope: string,
  before: string,
  after: string,
  failure: string,
];

const save = 'POST /v1/chat/threads/:threadId/save-insight';
const relocation = '422 ANCHOR_RELOCATE_FAILED';
const missing = '422 VALIDATION_ERROR';
const wrong = '422 QUALITY_GATE_FAILED';
const redetectRoute = 'POST /v1/books/:bookId/chapters/redetect';
const mergeRoute = 'POST /v1/books/:bookId/chapters/merge';
const intro = '`SelectionQueryRequest` and `SendChatMessageRequest`';

const replacements: Replacement[] = [
  [
    'POST /v1/ocr/local-models/download',
    'DownloadLocalModelRequest',
    'CancelLocalModelDownloadRequest',
    'POST /v1/ocr/local-models/download request contract',
  ],
  [
    'DELETE /v1/ocr/local-models/:tier',
    '409 SUBMISSION_CONFLICT',
    '404 NOT_FOUND',
    'DELETE /v1/ocr/local-models/:param error statuses',
  ],
  [
    mergeRoute,
    'MergeChaptersRequest',
    'RedetectChaptersRequest',
    'merge request contract',
  ],
  [
    redetectRoute,
    'RedetectChaptersRequest',
    'UpdateBookMetadataRequest',
    'redetect request contract',
  ],
  [
    'GET /v1/usage/export.csv',
    'text/csv',
    'text/plain',
    'GET /v1/usage/export.csv success contract',
  ],
  [
    'GET /v1/books/:bookId/crops/:cropFile',
    'image/png',
    'image/jpeg',
    'GET /v1/books/:param/crops/:param success contract',
  ],
  [
    'GET /v1/acp/presets',
    '`presets[]` for `agy`',
    '`presets[]` for `agy`, `gemini-cli`',
    'GET /v1/acp/presets driver contract',
  ],
  [
    'DELETE /v1/books/trash',
    'ClearTrashRequest',
    'UpdateBookMetadataRequest',
    'DELETE /v1/books/trash request contract',
  ],
  [
    'GET /v1/review/summary',
    'Owner',
    'Public',
    'GET /v1/review/summary access contract',
  ],
  [
    'GET /v1/review/upcoming',
    'Owner',
    'Public',
    'GET /v1/review/upcoming access contract',
  ],
  [
    'GET /v1/review/upcoming',
    '`ReviewUpcomingResponse`',
    '`ReviewQueueSummaryResponse`',
    'GET /v1/review/upcoming success contract',
  ],
  [
    'GET /v1/review/upcoming',
    '`400 VALIDATION_ERROR`',
    '`403 FORBIDDEN`',
    'GET /v1/review/upcoming error statuses',
  ],
  [
    'GET /v1/books/:bookId/graph',
    'Owner',
    'Public',
    'GET /v1/books/:param/graph access contract',
  ],
  [
    'POST /v1/review/sessions/:sessionId/keywords',
    '422 QUALITY_GATE_FAILED',
    '422 VALIDATION_ERROR',
    'POST /v1/review/sessions/:param/keywords error contract 422 VALIDATION_ERROR',
  ],
  [
    'PATCH /v1/review/sessions/:sessionId/draft',
    'PATCH',
    'POST',
    'method/path catalogue',
  ],
  [
    'POST /v1/review/sessions/:sessionId/next',
    'NextReviewQuestionRequest',
    'StartReviewSessionRequest',
    'POST /v1/review/sessions/:param/next request contract',
  ],
  [
    'POST /v1/review/sessions',
    '409 SUBMISSION_CONFLICT',
    '422 VALIDATION_ERROR',
    'POST /v1/review/sessions error statuses',
  ],
  [
    'GET /v1/review/sessions/active',
    'ActiveReviewSessionResponse',
    'ReviewSessionResponse',
    'GET /v1/review/sessions/active success contract',
  ],
  [
    'POST /v1/review/sessions/:sessionId/submit',
    'ReviewSubmissionResponse',
    'ReviewSessionResponse',
    'POST /v1/review/sessions/:param/submit success contract',
  ],
  [
    'POST /v1/review/sessions/:sessionId/close',
    'CloseReviewResponse',
    'ReviewSessionResponse',
    'POST /v1/review/sessions/:param/close success contract',
  ],
  [
    'GET /v1/books/:bookId/graph',
    'BookGraphResponse',
    'BookPrepResponse',
    'GET /v1/books/:param/graph success contract',
  ],
  [
    'GET /v1/books/:bookId/graph',
    '404 NOT_FOUND',
    '403 FORBIDDEN',
    'GET /v1/books/:param/graph error statuses',
  ],
  [
    'GET /v1/notes/:noteId',
    '404 NOT_FOUND',
    '403 FORBIDDEN',
    'GET /v1/notes/:param',
  ],
  [save, '422', '498', 'save-insight'],
  [
    'POST /v1/books/:bookId/prep',
    'Empty or `{}`',
    'Empty or `{ bad }`',
    'POST /v1/books/:param/prep request contract',
  ],
  [
    'POST /v1/books/:bookId/prep/rerun',
    'Required `PrepRerunRequest`',
    'Required `UpdateChapterSectionKindRequest`',
    'POST /v1/books/:param/prep/rerun request contract',
  ],
  [
    'POST /v1/books/:bookId/chapters/:chapterId/prep/rerun',
    'Required `PrepRerunRequest`',
    'Required `UpdateChapterSectionKindRequest`',
    'POST /v1/books/:param/chapters/:param/prep/rerun request contract',
  ],
  [
    'PATCH /v1/books/:bookId/chapters/:chapterId/section-kind',
    'ChapterSectionKindResponse',
    'BookQaLanguageResponse',
    'PATCH /v1/books/:param/chapters/:param/section-kind success contract',
  ],
  [
    'GET /v1/chat/threads/:threadId',
    'ChatMessageRecord[]',
    'ChatMessageRecord',
    'GET /v1/chat/threads/:param success contract',
  ],
  [
    intro,
    'ChatStreamEvent',
    'GatewayStreamEvent',
    'selection-query section 3.7 shared SSE declaration',
  ],
  [
    intro,
    'ChatStreamEvent',
    'ChatStreamEvent` or `GatewayStreamEvent',
    'duplicate stream declaration',
  ],
  [intro, relocation, wrong, 'save-insight section 3.7 relocation failure'],
  [intro, missing, wrong, 'save-insight section 3.7 missing text layer'],
  [intro, relocation, missing, 'save-insight section 3.7 relocation failure'],
  [
    intro,
    missing,
    `${missing}\`. An unrelocatable quote returns \`${wrong}`,
    'duplicate anchor declaration',
  ],
  [
    intro,
    missing,
    `${missing}\`. A missing page or text layer returns \`${missing}`,
    'duplicate anchor declaration',
  ],
  [save, relocation, '422', 'save-insight named anchor errors'],
  [save, missing, '422', 'save-insight named anchor errors'],
  [save, missing, relocation, 'duplicate domain error'],
  [
    'POST /v1/books/:bookId/selection-query',
    'ChatStreamEvent',
    'GatewayStreamEvent',
    'selection-query success contract',
  ],
  [
    'POST /v1/chat/threads/:threadId/messages',
    'ChatStreamEvent',
    'GatewayStreamEvent',
    'messages success contract',
  ],
  [
    'POST /v1/books/:bookId/selection-query',
    'thought_delta',
    'reasoning_delta',
    'POST /v1/books/:param/selection-query thought_delta streaming contract',
  ],
  [
    'POST /v1/chat/threads/:threadId/messages',
    'thought_delta',
    'reasoning_delta',
    'POST /v1/chat/threads/:param/messages thought_delta streaming contract',
  ],
  [
    'POST /v1/chat/threads/:threadId/messages',
    'web_search',
    'search_status',
    'POST /v1/chat/threads/:param/messages web_search streaming contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/submit',
    'CheckpointStreamEvent',
    'GatewayStreamEvent',
    'POST /v1/books/:param/checkpoints/:param/submit success contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/submit',
    'thought_delta',
    'reasoning_delta',
    'POST /v1/books/:param/checkpoints/:param/submit streaming event contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/threads',
    'CreateCheckpointThreadRequest',
    'SubmitCheckpointRequest',
    'POST /v1/books/:param/checkpoints/:param/threads request contract',
  ],
  [
    'DELETE /v1/books/:bookId/checkpoints/:questionId/threads/:threadId',
    'DeleteCheckpointThreadResponse',
    'CreateCheckpointThreadResponse',
    'DELETE /v1/books/:param/checkpoints/:param/threads/:param success contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/threads/:threadId/backtrack',
    'BacktrackCheckpointThreadResponse',
    'DeleteCheckpointThreadResponse',
    'POST /v1/books/:param/checkpoints/:param/threads/:param/backtrack success contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/threads/:threadId/backtrack',
    '`400`, `404`, `409`',
    '`400`, `404`, `409`, `422`',
    'POST /v1/books/:param/checkpoints/:param/threads/:param/backtrack error statuses',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/followup',
    'CheckpointFollowupStreamEvent',
    'CheckpointStreamEvent',
    'POST /v1/books/:param/checkpoints/:param/followup success contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/followup',
    '`422`, `503`',
    '`422`',
    'POST /v1/books/:param/checkpoints/:param/followup error statuses',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/confirm',
    'ConfirmCheckpointRequest',
    'PreviewCheckpointAdjustRequest',
    'POST /v1/books/:param/checkpoints/:param/confirm request contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/confirm',
    'optional `threadId`',
    'required `threadId`',
    'POST /v1/books/:param/checkpoints/:param/confirm thread ownership contract',
  ],
  [
    'POST /v1/books/:bookId/checkpoints/:questionId/confirm',
    '`confirmedThreadId`',
    '`threadId`',
    'POST /v1/books/:param/checkpoints/:param/confirm confirmed ownership contract',
  ],
  [
    'PATCH /v1/settings/privacy',
    '400 VALIDATION_ERROR',
    '400 MODEL_UNAVAILABLE',
    'PATCH /v1/settings/privacy',
  ],
  [
    'POST /v1/chat/threads/:threadId/cancel',
    'POST',
    'DELETE',
    'method/path catalogue',
  ],
  [
    'POST /v1/jobs/:jobId/retry',
    '403 FORBIDDEN',
    '422 QUALITY_GATE_FAILED',
    'retry error statuses',
  ],
  [
    'POST /v1/jobs/:jobId/retry',
    '503 MODEL_UNAVAILABLE',
    '422 QUALITY_GATE_FAILED',
    'retry error statuses',
  ],
  [
    'GET /v1/models/capability-catalog',
    'CapabilityCatalogResponse',
    'ModelPresetsResponse',
    'GET /v1/models/capability-catalog success contract',
  ],
  [
    'GET /v1/acp/providers/:providerId/usage',
    'AcpUsageResponse',
    'AcpProvidersListResponse',
    'GET /v1/acp/providers/:param/usage success contract',
  ],
  [
    'GET /v1/acp/providers/:providerId/accounts/:accountId/usage',
    'AcpUsageResponse',
    'AcpAccountsListResponse',
    'GET /v1/acp/providers/:param/accounts/:param/usage success contract',
  ],
  [
    'GET /v1/acp/providers/:providerId/accounts/:accountId/usage',
    '400 VALIDATION_ERROR',
    '400 MODEL_UNAVAILABLE',
    'GET /v1/acp/providers/:param/accounts/:param/usage error contract 400 MODEL_UNAVAILABLE',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts',
    'CreateAcpAccountRequest',
    'UpdateAcpAccountRequest',
    'POST /v1/acp/providers/:param/accounts request contract',
  ],
  [
    'POST /v1/acp/providers/:providerId/accounts/:accountId/activate',
    'AcpAccountResponse',
    'AcpAccountsListResponse',
    'POST /v1/acp/providers/:param/accounts/:param/activate success contract',
  ],
  [
    'DELETE /v1/acp/providers/:providerId/accounts/:accountId',
    '400 VALIDATION_ERROR',
    '400 MODEL_UNAVAILABLE',
    'DELETE /v1/acp/providers/:param/accounts/:param error contract 400 MODEL_UNAVAILABLE',
  ],
  [
    'GET /v1/models/capability-catalog',
    '401 UNAUTHORIZED',
    '403 FORBIDDEN',
    'GET /v1/models/capability-catalog error statuses',
  ],
  [
    'POST /v1/models/capability-catalog/refresh',
    '502 UPSTREAM_ERROR',
    '422 VALIDATION_ERROR',
    'POST /v1/models/capability-catalog/refresh error statuses',
  ],
  [
    'GET /v1/system/host-lan',
    'HostLanResponse',
    'HostUpdateResponse',
    'GET /v1/system/host-lan success contract',
  ],
  [
    'POST /v1/system/host-lan/action',
    'HostLanActionRequest',
    'HostUpdateActionRequest',
    'POST /v1/system/host-lan/action request contract',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/turn',
    'CompanionStreamEvent',
    'ChatStreamEvent',
    'turn success contract',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/confirm',
    'CompanionConfirmResponse',
    'CompanionThreadResponse',
    'confirm success contract',
  ],
  [
    'POST /v1/books/:bookId/companion/threads/:threadId/backtrack',
    'CompanionBacktrackResponse',
    'CompanionThreadResponse',
    'backtrack success contract',
  ],
  [
    'GET /v1/books/:bookId/chapters/:chapterId/companion/overview',
    'CompanionOverviewResponse',
    'CompanionThreadResponse',
    'overview success contract',
  ],
];

const swaps = [
  ['ReflectiveDialogueRequest', 'SaveInsightRequest', 'reflective/dialogue'],
  ['ReflectiveDialogueResponse', 'SaveInsightResponse', 'reflective/dialogue'],
  [
    'UpdatePrivacyReadingSettingsRequest',
    'UpdateEmbeddingSettingsRequest',
    'settings/privacy',
  ],
  ['EmbeddingTestResponse', 'WebSearchTestResponse', 'settings/embedding/test'],
] as const;

export const contractMutations = [
  ...replacements.map(([scope, before, after, failure]) => ({
    name: `${scope} changes ${before} to ${after}`,
    failure,
    mutate(markdown: string) {
      const prefix = scope === intro ? intro : `| \`${scope}\``;
      return markdown
        .split('\n')
        .map((line) =>
          line.startsWith(prefix) ? line.replace(before, after) : line,
        )
        .join('\n');
    },
  })),
  ...swaps.map(([first, second, failure]) => ({
    name: `swap ${first} and ${second}`,
    failure,
    mutate(markdown: string) {
      if (!markdown.includes(first) || !markdown.includes(second))
        throw new Error('Missing mutation target');
      return markdown
        .replaceAll(first, '__SWAP__')
        .replaceAll(second, first)
        .replaceAll('__SWAP__', second);
    },
  })),
];

export const plannedContractMutations: readonly [] = [];
