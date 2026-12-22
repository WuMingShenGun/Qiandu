import {
  CAPABILITY_SOURCES,
  GATEWAY_TASK_TYPES,
  HTTP_PROTOCOLS,
  INPUT_MODALITIES,
  MODEL_TIERS,
  PROVIDER_KINDS,
  REASONING_LEVELS,
  type CapabilitySource,
  type ConfirmModelCapabilitiesRequest,
  type CreateModelRequest,
  type CreateProviderRequest,
  type GatewayMessage,
  type GatewayMessagePart,
  type GatewayTaskType,
  type HttpProtocol,
  type InputModality,
  type ModelInvokeRequest,
  type ModelTier,
  type ModelUnitPrice,
  type ProtocolBaseUrls,
  type ProtocolProbeRequest,
  type ProviderKind,
  type ProviderTestRequest,
  type ReasoningLevel,
  type ReorderModelsRequest,
  type UpdateModelRequest,
  type UpdateProviderRequest,
  type UpdateTierRoutingDefaultsRequest,
} from '@qiandu/shared';
import { validateProtocolBaseUrls } from '../models/catalog-service.ts';
import { ModelServiceError } from '../models/errors.ts';

function validationError(
  message: string,
  extra?: {
    readonly category?: 'network' | 'model_unavailable';
    readonly canSwitchModel?: boolean;
    readonly requestId?: string;
  },
): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: extra?.category ?? 'network',
    message,
    retryable: false,
    canSwitchModel: extra?.canSwitchModel,
    requestId: extra?.requestId,
  });
}

function readRequiredString(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(`Field "${field}" must be a non-empty string.`);
  }
  return value;
}

function readOptionalString(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw validationError(`Field "${field}" must be a string.`);
  }
  return value;
}

function readOptionalNullableString(
  body: Record<string, unknown>,
  field: string,
): string | null | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== 'string') {
    throw validationError(`Field "${field}" must be a string or null.`);
  }
  return value;
}

function readOptionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw validationError(`Field "${field}" must be a boolean.`);
  }
  return value;
}

function readOptionalNumber(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw validationError(`Field "${field}" must be a finite number.`);
  }
  return value;
}

function readEnumValue<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
  extra?: {
    readonly category?: 'network' | 'model_unavailable';
    readonly canSwitchModel?: boolean;
    readonly requestId?: string;
  },
): T {
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    throw validationError(
      `Field "${field}" must be one of: ${allowed.join(', ')}.`,
      extra,
    );
  }
  return raw as T;
}

function readOptionalEnum<T extends string>(
  body: Record<string, unknown>,
  allowed: readonly T[],
  field: string,
  extra?: {
    readonly category?: 'network' | 'model_unavailable';
    readonly canSwitchModel?: boolean;
    readonly requestId?: string;
  },
): T | undefined {
  const raw = body[field];
  if (raw === undefined) {
    return undefined;
  }
  return readEnumValue(raw, allowed, field, extra);
}

function readOptionalNullableProtocol(
  body: Record<string, unknown>,
  field: string,
): HttpProtocol | null | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null) {
    return raw;
  }
  return readEnumValue(raw, HTTP_PROTOCOLS, field);
}

function readOptionalProtocolBaseUrls(
  body: Record<string, unknown>,
): ProtocolBaseUrls | undefined {
  if (body.protocolBaseUrls === undefined) {
    return undefined;
  }
  return validateProtocolBaseUrls(body.protocolBaseUrls);
}

function readOptionalModalities(
  body: Record<string, unknown>,
): readonly InputModality[] | undefined {
  const raw = body.inputModalities;
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw validationError('Field "inputModalities" must be an array.');
  }
  return raw.map((item) =>
    readEnumValue(item, INPUT_MODALITIES, 'inputModalities[]'),
  );
}

function readOptionalReasoningLevels(
  body: Record<string, unknown>,
): readonly ReasoningLevel[] | undefined {
  const raw = body.reasoningLevels;
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw validationError('Field "reasoningLevels" must be an array.');
  }
  return raw.map((item) =>
    readEnumValue(item, REASONING_LEVELS, 'reasoningLevels[]'),
  );
}

function readOptionalUnitPrice(
  body: Record<string, unknown>,
): ModelUnitPrice | null | undefined {
  const raw = body.unitPrice;
  if (raw === undefined || raw === null) {
    return raw;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw validationError('Field "unitPrice" must be an object or null.');
  }
  const src = raw as Record<string, unknown>;
  return {
    inputPerMillion: readOptionalNumber(src, 'inputPerMillion'),
    outputPerMillion: readOptionalNumber(src, 'outputPerMillion'),
    cacheReadPerMillion: readOptionalNumber(src, 'cacheReadPerMillion'),
    cacheWritePerMillion: readOptionalNumber(src, 'cacheWritePerMillion'),
    currency: readOptionalString(src, 'currency'),
  };
}

function readMessageParts(
  raw: unknown,
  requestId: string,
): GatewayMessagePart[] {
  if (!Array.isArray(raw)) {
    throw validationError(
      'Each message content must be a string or an array of content parts.',
      { requestId },
    );
  }
  const parts: GatewayMessagePart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('Each message content part must be an object.', {
        requestId,
      });
    }
    const rec = item as Record<string, unknown>;
    if (rec.type === 'text') {
      if (typeof rec.text !== 'string') {
        throw validationError('Text message part must include string "text".', {
          requestId,
        });
      }
      parts.push({ type: 'text', text: rec.text });
    } else if (rec.type === 'image') {
      if (
        typeof rec.mimeType !== 'string' ||
        rec.mimeType.trim().length === 0
      ) {
        throw validationError(
          'Image message part must include non-empty string "mimeType".',
          { requestId },
        );
      }
      if (rec.dataBase64 !== undefined && typeof rec.dataBase64 !== 'string') {
        throw validationError(
          'Image message part "dataBase64" must be a string.',
          { requestId },
        );
      }
      if (rec.url !== undefined && typeof rec.url !== 'string') {
        throw validationError('Image message part "url" must be a string.', {
          requestId,
        });
      }
      parts.push({
        type: 'image',
        mimeType: rec.mimeType,
        ...(rec.dataBase64 !== undefined ? { dataBase64: rec.dataBase64 } : {}),
        ...(rec.url !== undefined ? { url: rec.url } : {}),
      });
    } else {
      throw validationError(
        'Message content part "type" must be "text" or "image".',
        { requestId },
      );
    }
  }
  return parts;
}

export function parseCreateProviderBody(
  body: Record<string, unknown>,
): CreateProviderRequest {
  return {
    id: readOptionalString(body, 'id'),
    kind: readOptionalEnum<ProviderKind>(body, PROVIDER_KINDS, 'kind'),
    displayName: readRequiredString(body, 'displayName'),
    defaultProtocol: readEnumValue<HttpProtocol>(
      body.defaultProtocol,
      HTTP_PROTOCOLS,
      'defaultProtocol',
    ),
    baseUrl: readRequiredString(body, 'baseUrl'),
    protocolBaseUrls: readOptionalProtocolBaseUrls(body),
    apiKey: readOptionalString(body, 'apiKey'),
    preset: readOptionalNullableString(body, 'preset'),
    allowFallback: readOptionalBoolean(body, 'allowFallback'),
    maxConcurrency: readOptionalNumber(body, 'maxConcurrency'),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

export function parseUpdateProviderBody(
  body: Record<string, unknown>,
): UpdateProviderRequest {
  return {
    displayName: readOptionalString(body, 'displayName'),
    defaultProtocol: readOptionalEnum<HttpProtocol>(
      body,
      HTTP_PROTOCOLS,
      'defaultProtocol',
    ),
    baseUrl: readOptionalString(body, 'baseUrl'),
    protocolBaseUrls: readOptionalProtocolBaseUrls(body),
    apiKey: readOptionalNullableString(body, 'apiKey'),
    preset: readOptionalNullableString(body, 'preset'),
    allowFallback: readOptionalBoolean(body, 'allowFallback'),
    maxConcurrency: readOptionalNumber(body, 'maxConcurrency'),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

export function parseProviderTestBody(
  body: Record<string, unknown>,
): ProviderTestRequest {
  return {
    modelId: readOptionalString(body, 'modelId'),
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

export function parseReorderIdsBody(
  body: Record<string, unknown>,
): ReorderModelsRequest {
  const raw = body.orderedIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw validationError('Field "orderedIds" must be a non-empty array.');
  }
  const orderedIds: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw validationError(
        'Each entry in "orderedIds" must be a non-empty string.',
      );
    }
    orderedIds.push(item);
  }
  return { orderedIds };
}

export function parseProtocolProbeBody(
  body: Record<string, unknown>,
): ProtocolProbeRequest {
  return {
    providerId: readOptionalString(body, 'providerId'),
    modelId: readRequiredString(body, 'modelId'),
    baseUrl: readOptionalString(body, 'baseUrl'),
    protocolBaseUrls: readOptionalProtocolBaseUrls(body),
    apiKey: readOptionalString(body, 'apiKey'),
    timeoutMs: readOptionalNumber(body, 'timeoutMs'),
  };
}

export function parseTierRoutingDefaults(
  body: Record<string, unknown>,
): UpdateTierRoutingDefaultsRequest {
  if (
    Object.keys(body).length !== 1 ||
    !Array.isArray(body.slots) ||
    !body.slots.length ||
    body.slots.length > MODEL_TIERS.length
  )
    throw validationError('Expected one to four routing slots.');
  const slots = body.slots.map((item: unknown) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      !('tier' in item) ||
      !('catalogModelId' in item) ||
      Object.keys(item).some(
        (key) => !['tier', 'catalogModelId', 'reasoningLevel'].includes(key),
      )
    )
      throw validationError('Invalid routing slot.');
    const tier = readEnumValue(item.tier, MODEL_TIERS, 'tier');
    const catalogModelId = item.catalogModelId;
    if (
      catalogModelId !== null &&
      (typeof catalogModelId !== 'string' || !catalogModelId.trim())
    )
      throw validationError('Expected a catalog model id or null.');
    const reasoningLevel =
      'reasoningLevel' in item && item.reasoningLevel !== null
        ? readEnumValue(item.reasoningLevel, REASONING_LEVELS, 'reasoningLevel')
        : null;
    return { tier, catalogModelId, reasoningLevel };
  });
  return { slots };
}

export function parseModelInvokeBody(
  body: Record<string, unknown>,
): ModelInvokeRequest {
  const requestId = readRequiredString(body, 'requestId').trim();
  const model =
    body.model === undefined ? undefined : readRequiredString(body, 'model');
  const taskType = readEnumValue<GatewayTaskType>(
    body.taskType,
    GATEWAY_TASK_TYPES,
    'taskType',
    { requestId },
  );

  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw validationError('Field "messages" must be a non-empty array.', {
      requestId,
    });
  }
  const messages: GatewayMessage[] = rawMessages.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw validationError('Each message must be an object.', { requestId });
    }
    const rec = item as Record<string, unknown>;
    const role = readEnumValue<'system' | 'user' | 'assistant'>(
      rec.role,
      ['system', 'user', 'assistant'] as const,
      'messages[].role',
      { requestId },
    );
    const content =
      typeof rec.content === 'string'
        ? rec.content
        : readMessageParts(rec.content, requestId);
    return { role, content };
  });

  return {
    requestId,
    model,
    bookId:
      body.bookId === undefined
        ? undefined
        : readRequiredString(body, 'bookId'),
    providerId: readOptionalString(body, 'providerId'),
    reasoningLevel: readOptionalEnum<ReasoningLevel>(
      body,
      REASONING_LEVELS,
      'reasoningLevel',
      { requestId, category: 'model_unavailable', canSwitchModel: true },
    ),
    taskType,
    messages,
    requiresVision: readOptionalBoolean(body, 'requiresVision'),
    stream: readOptionalBoolean(body, 'stream'),
    maxOutputTokens: readOptionalNumber(body, 'maxOutputTokens'),
    temperature: readOptionalNumber(body, 'temperature'),
  };
}

export function parseCreateModelBody(
  body: Record<string, unknown>,
): CreateModelRequest {
  return {
    id: readOptionalString(body, 'id'),
    providerId: readRequiredString(body, 'providerId'),
    modelId: readRequiredString(body, 'modelId'),
    displayName: readOptionalString(body, 'displayName'),
    protocol: readOptionalNullableProtocol(body, 'protocol'),
    tier: readOptionalEnum<ModelTier>(body, MODEL_TIERS, 'tier'),
    contextWindow: readOptionalNumber(body, 'contextWindow'),
    maxOutput: readOptionalNumber(body, 'maxOutput'),
    inputModalities: readOptionalModalities(body),
    reasoningLevels: readOptionalReasoningLevels(body),
    capabilitySource: readOptionalEnum<CapabilitySource>(
      body,
      CAPABILITY_SOURCES,
      'capabilitySource',
    ),
    unitPrice: readOptionalUnitPrice(body),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

export function parseUpdateModelBody(
  body: Record<string, unknown>,
): UpdateModelRequest {
  return {
    displayName: readOptionalString(body, 'displayName'),
    protocol: readOptionalNullableProtocol(body, 'protocol'),
    tier: readOptionalEnum<ModelTier>(body, MODEL_TIERS, 'tier'),
    contextWindow: readOptionalNumber(body, 'contextWindow'),
    maxOutput: readOptionalNumber(body, 'maxOutput'),
    inputModalities: readOptionalModalities(body),
    reasoningLevels: readOptionalReasoningLevels(body),
    capabilitySource: readOptionalEnum<CapabilitySource>(
      body,
      CAPABILITY_SOURCES,
      'capabilitySource',
    ),
    unitPrice: readOptionalUnitPrice(body),
    enabled: readOptionalBoolean(body, 'enabled'),
    sortOrder: readOptionalNumber(body, 'sortOrder'),
  };
}

export function parseConfirmCapabilitiesBody(
  body: Record<string, unknown>,
): ConfirmModelCapabilitiesRequest {
  return {
    contextWindow: readOptionalNumber(body, 'contextWindow'),
    maxOutput: readOptionalNumber(body, 'maxOutput'),
    inputModalities: readOptionalModalities(body),
    reasoningLevels: readOptionalReasoningLevels(body),
    enable: readOptionalBoolean(body, 'enable'),
  };
}
