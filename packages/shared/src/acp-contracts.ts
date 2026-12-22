import type { ModelCatalogEntry, ReasoningLevel } from './model-contracts.ts';

export const ACP_DRIVERS = ['agy'] as const;
export type AcpDriver = (typeof ACP_DRIVERS)[number];

export type AcpAuthStatus =
  'logged_out' | 'logging_in' | 'logged_in' | 'expired';

export const DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY = 4;
export const DEFAULT_ACP_IDLE_TIMEOUT_MS = 900_000;

export const ACP_API_ROUTES = {
  presets: '/v1/acp/presets',
  providers: '/v1/acp/providers',
} as const;

export function buildAcpProviderRoute(providerId: string): string {
  return `${ACP_API_ROUTES.providers}/${encodeURIComponent(providerId)}`;
}

export function buildAcpLoginStartRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/login/start`;
}

export function buildAcpLoginCompleteRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/login/complete`;
}

export function buildAcpLoginVerifyExistingRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/login/verify-existing`;
}

export function buildAcpLogoutRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/logout`;
}

export function buildAcpTestRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/test`;
}

export function buildAcpRefreshModelsRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/refresh-models`;
}

export function buildAcpUsageRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/usage`;
}

export function buildAcpAccountsRoute(providerId: string): string {
  return `${buildAcpProviderRoute(providerId)}/accounts`;
}

export function buildAcpAccountRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountsRoute(providerId)}/${encodeURIComponent(accountId)}`;
}

export function buildAcpAccountActivateRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/activate`;
}

export function buildAcpAccountLoginStartRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/login/start`;
}

export function buildAcpAccountLoginCompleteRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/login/complete`;
}

export function buildAcpAccountLoginVerifyExistingRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/login/verify-existing`;
}

export function buildAcpAccountLogoutRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/logout`;
}

export function buildAcpAccountTestRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/test`;
}

export function buildAcpAccountUsageRoute(
  providerId: string,
  accountId: string,
): string {
  return `${buildAcpAccountRoute(providerId, accountId)}/usage`;
}

export const ACP_USAGE_WINDOWS = ['5h', 'weekly'] as const;
export type AcpUsageWindow = (typeof ACP_USAGE_WINDOWS)[number];

export const ACP_USAGE_STATUSES = [
  'ok',
  'not_fetched',
  'not_logged_in',
  'timeout',
  'invalid_response',
  'upstream_error',
] as const;
export type AcpUsageStatus = (typeof ACP_USAGE_STATUSES)[number];

export interface AcpUsageBucket {
  readonly window: AcpUsageWindow;
  readonly remainingFraction: number;
  readonly resetTime: string | null;
  readonly description: string | null;
}

export interface AcpUsageGroup {
  readonly name: string;
  readonly description: string | null;
  readonly buckets: readonly AcpUsageBucket[];
}

export interface AcpUsageResponse {
  readonly providerId: string;
  readonly accountId?: string;
  readonly status: AcpUsageStatus;
  readonly message: string;
  readonly fetchedAt: string | null;
  readonly cached: boolean;
  readonly groups: readonly AcpUsageGroup[];
}

export interface AcpAccountUsageSnapshot {
  readonly status: AcpUsageStatus;
  readonly message: string;
  readonly groups: readonly AcpUsageGroup[];
  readonly fetchedAt: string;
}

export interface AcpAccountSummary {
  readonly id: string;
  readonly providerId: string;
  readonly nickname: string | null;
  readonly accountLabel: string | null;
  readonly authHome: string;
  readonly isManagedAuthHome: boolean;
  readonly authStatus: AcpAuthStatus;
  readonly isActive: boolean;
  readonly usageSnapshot: AcpAccountUsageSnapshot | null;
  readonly usageUpdatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AcpAccountsListResponse {
  readonly providerId: string;
  readonly accounts: readonly AcpAccountSummary[];
}

export interface AcpAccountResponse {
  readonly account: AcpAccountSummary;
}

export interface CreateAcpAccountRequest {
  readonly nickname?: string | null;
  readonly authHome?: string | null;
}

export interface UpdateAcpAccountRequest {
  readonly nickname?: string | null;
  readonly authHome?: string | null;
}

export interface AcpAccountDeleteResponse {
  readonly ok: true;
  readonly id: string;
  readonly providerId: string;
  readonly accountId: string;
  readonly credentialsCleared: boolean;
  readonly activeAccountId: string | null;
  readonly providerAuthStatus: AcpAuthStatus;
  readonly message: string;
}

export interface AcpDriverPreset {
  readonly id: AcpDriver;
  readonly driver: AcpDriver;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly loginCommand: string;
  readonly loginArgs: readonly string[];
  readonly pureChat: boolean;
  readonly defaultMaxConcurrency: number;
  readonly defaultIdleTimeoutMs: number;
  readonly description: string;
}

export interface AcpPresetsResponse {
  readonly presets: readonly AcpDriverPreset[];
}

export interface AcpProviderSummary {
  readonly id: string;
  readonly kind: 'acp';
  readonly displayName: string;
  readonly driver: AcpDriver;
  readonly command: string;
  readonly args: readonly string[];
  readonly authHome: string;
  readonly authHomeExternal: boolean;
  readonly authStatus: AcpAuthStatus;
  readonly accountLabel: string | null;
  readonly envKeys: readonly string[];
  readonly envHash: string;
  readonly pureChat: boolean;
  readonly idleTimeoutMs: number;
  readonly allowFallback: boolean;
  readonly maxConcurrency: number;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly running: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AcpProvidersListResponse {
  readonly providers: readonly AcpProviderSummary[];
}

export interface AcpProviderResponse {
  readonly provider: AcpProviderSummary;
}

export interface CreateAcpProviderRequest {
  readonly id?: string;
  readonly driver: AcpDriver;
  readonly displayName?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly authHome?: string;
  readonly envRaw?: string;
  readonly pureChat?: boolean;
  readonly idleTimeoutMs?: number;
  readonly allowFallback?: boolean;
  readonly maxConcurrency?: number;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface UpdateAcpProviderRequest {
  readonly displayName?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly authHome?: string | null;
  readonly accountLabel?: string | null;
  readonly envRaw?: string | null;
  readonly pureChat?: boolean;
  readonly idleTimeoutMs?: number;
  readonly allowFallback?: boolean;
  readonly maxConcurrency?: number;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface AcpLoginStartRequest {
  readonly timeoutMs?: number;
}

export interface AcpLoginStartResponse {
  readonly sessionId: string;
  readonly providerId: string;
  readonly accountId?: string;
  readonly authUrl: string | null;
  readonly status: AcpAuthStatus;
  readonly accountLabel?: string | null;
  readonly message: string;
}

export interface AcpLoginCompleteRequest {
  readonly sessionId?: string;
  readonly callbackUrl?: string;
  readonly code?: string;
  readonly timeoutMs?: number;
}

export interface AcpLoginCompleteResponse {
  readonly ok: boolean;
  readonly providerId: string;
  readonly accountId?: string;
  readonly authStatus: AcpAuthStatus;
  readonly accountLabel: string | null;
  readonly message: string;
}

export interface AcpVerifyExistingRequest {
  readonly authHome?: string;
  readonly timeoutMs?: number;
}

export interface AcpVerifyExistingResponse {
  readonly ok: boolean;
  readonly providerId: string;
  readonly accountId?: string;
  readonly authHome: string;
  readonly authStatus: AcpAuthStatus;
  readonly accountLabel: string | null;
  readonly latencyMs: number;
  readonly message: string;
}

export interface AcpLogoutResponse {
  readonly ok: true;
  readonly providerId: string;
  readonly accountId?: string;
  readonly authStatus: 'logged_out';
  readonly credentialsCleared: boolean;
  readonly activeAccountId?: string | null;
  readonly providerAuthStatus?: AcpAuthStatus;
  readonly message: string;
}

export interface AcpTestRequest {
  readonly modelId?: string;
  readonly timeoutMs?: number;
}

export interface AcpTestResponse {
  readonly ok: boolean;
  readonly providerId: string;
  readonly accountId?: string;
  readonly latencyMs: number;
  readonly authStatus: AcpAuthStatus;
  readonly protocolVersion?: number | string;
  readonly agentName?: string;
  readonly pingReply?: string;
  readonly toolCallCount: number;
  readonly permissionRequestCount: number;
  readonly blockedMethodCount: number;
  readonly message: string;
}

export interface AcpDiscoveredModel {
  readonly modelId: string;
  readonly displayName: string;
  readonly reasoningLevels: readonly ReasoningLevel[];
  readonly configOptionSupported: boolean;
  readonly variantMapping?: Readonly<Partial<Record<ReasoningLevel, string>>>;
}

export interface AcpRefreshModelsResponse {
  readonly providerId: string;
  readonly models: readonly AcpDiscoveredModel[];
  readonly syncedCatalogModels: readonly ModelCatalogEntry[];
  readonly configOptionsSupported: boolean;
  readonly modelOptionId: string | null;
  readonly thoughtLevelOptionId: string | null;
}
