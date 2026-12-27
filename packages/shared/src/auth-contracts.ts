export const AUTH_PAIRING_API_ROUTES = {
  pairToken: '/v1/auth/pair-token',
  pairConsume: '/v1/auth/pair-consume',
} as const;

export const PAIRING_TLS_MODES = [
  'external_https',
  'local_ca_https',
  'lan_http_online_only',
] as const;

export type PairingTlsMode = (typeof PAIRING_TLS_MODES)[number];

export const PAIRING_TOKEN_TTL_MS = 60_000;
export const PAIRING_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface CreatePairTokenRequest {
  targetOrigin: string;
  tlsMode: PairingTlsMode;
}

export interface CreatePairTokenResponse {
  pairingId: string;
  rawToken: string;
  pairingUrl: string;
  tlsMode: PairingTlsMode;
  expiresAtMs: number;
}

export interface ConsumePairTokenRequest {
  rawToken: string;
  deviceLabel?: string;
}
