import type { ModelTier } from './model-contracts.ts';

export const APP_CODENAME = 'qiandu' as const;
export const ACP_CHAT_AGENT_NAME = 'qiandu-chat' as const;

export const DATA_ZONES = [
  'db',
  'books',
  'derived',
  'secrets',
  'logs',
] as const;

export type DataZoneName = (typeof DATA_ZONES)[number];

export const AUTH_MODES = ['password', 'none'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const CAPABILITY_REASON_CODES = [
  'ai_off',
  'auth_missing',
  'book_not_authorized',
  'provider_not_configured',
  'acp_auth_required',
  'feature_disabled',
  'model_unavailable',
] as const;

export type CapabilityReasonCode = (typeof CAPABILITY_REASON_CODES)[number];

export const ERROR_CATEGORIES = [
  'network',
  'auth',
  'model_unavailable',
  'upstream',
  'task_failed',
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export const API_ERROR_CODES = [
  'INTERNAL_ERROR',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'RATE_LIMITED',
  'MODEL_UNAVAILABLE',
  'UPSTREAM_ERROR',
  'TASK_FAILED',
  'ANCHOR_RELOCATE_FAILED',
  'QUALITY_GATE_FAILED',
  'SUBMISSION_CONFLICT',
  'BACKUP_NEWER_THAN_APP',
  'MAINTENANCE_RESTORING',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export type ChapterConflictReason =
  | 'book_not_readable'
  | 'pages_not_extracted'
  | 'active_job'
  | 'needs_clear_prep'
  | 'needs_clear_learning_history'
  | 'chapter_operation_in_progress';

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    category: ErrorCategory;
    message: string;
    retryable: boolean;
    requestId?: string;
    retryAfterSeconds?: number;
    lockedUntil?: string;
    canSwitchModel?: boolean;
    reason?: CapabilityReasonCode | 'vision_required' | ChapterConflictReason;
  };
}

export const API_ROUTES = {
  health: '/v1/health',
  capabilities: '/v1/capabilities',
  authStatus: '/v1/auth/status',
  authSetup: '/v1/auth/setup',
  authLogin: '/v1/auth/login',
  authLogout: '/v1/auth/logout',
  authResetPassword: '/v1/auth/reset-password',
  authSessions: '/v1/auth/sessions',
  authChangePassword: '/v1/auth/change-password',
  settingsAiEnabled: '/v1/settings/ai-enabled',
  systemHostUpdate: '/v1/system/host-update',
  systemHostUpdateAction: '/v1/system/host-update/action',
  systemHostLan: '/v1/system/host-lan',
  systemHostLanAction: '/v1/system/host-lan/action',
} as const;

export interface HealthResponse {
  status: 'ok';
  service: typeof APP_CODENAME;
  version: string;
  schemaVersion: number;
  timestamp: string;
  authMode: AuthMode;
  restoring?: boolean;
  step?: string | null;
}

export interface AuthStatusResponse {
  authMode: AuthMode;
  initialized: boolean;
  authenticated: boolean;
  username?: string;
}

export interface AuthSetupRequest {
  password: string;
  username?: string;
  deviceLabel?: string;
}

export interface AuthLoginRequest {
  password: string;
  username?: string;
  deviceLabel?: string;
}

export interface AuthResetPasswordRequest {
  token: string;
  newPassword: string;
}

export interface AuthChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
  revokeOtherSessions?: boolean;
}

export interface AuthSessionSummary {
  id: string;
  deviceLabel: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface AuthSessionsResponse {
  sessions: AuthSessionSummary[];
}

export interface AuthActionResponse {
  ok: true;
  authenticated: boolean;
  username?: string;
  revokedSessionCount?: number;
}

export interface AiEnabledSettingRequest {
  aiEnabled: boolean;
}

export interface AiEnabledSettingResponse {
  aiEnabled: boolean;
  updatedAt: string;
}

export interface FeatureCapability {
  available: boolean;
  reason: CapabilityReasonCode | null;
}

interface FreeChatSubCapabilities {
  webSearch: FeatureCapability;
  noteSearch: FeatureCapability;
  semanticSearch: FeatureCapability;
  pageControl: FeatureCapability;
}

interface FreeChatCapability extends FeatureCapability {
  sub: FreeChatSubCapabilities;
}

export interface CapabilitiesFeatures {
  ocr: FeatureCapability;
  prep: FeatureCapability;
  checkpoint: FeatureCapability;
  annotateClassify: FeatureCapability;
  review: FeatureCapability;
  freeChat: FreeChatCapability;
}

type CapabilityProviderKind = 'http' | 'acp';

export interface CapabilityModelSummary {
  id: string;
  providerId: string;
  providerKind: CapabilityProviderKind;
  tier?: ModelTier;
  displayName: string;
  available: boolean;
  reason: CapabilityReasonCode | null;
}

export interface CapabilitiesLimits {
  dailyNew: number;
  dailyTotal: number;
  perBookRatio: number;
  prepMaxParallel: number;
}

export const DEFAULT_CAPABILITY_LIMITS: Readonly<CapabilitiesLimits> = {
  dailyNew: 15,
  dailyTotal: 30,
  perBookRatio: 0.75,
  prepMaxParallel: 3,
} as const;

export interface CapabilitiesResponse {
  generatedAt: string;
  authMode: AuthMode;
  aiEnabled: boolean;
  features: CapabilitiesFeatures;
  models: CapabilityModelSummary[];
  limits: CapabilitiesLimits;
}
