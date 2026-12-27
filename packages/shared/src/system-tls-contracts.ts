export const SYSTEM_TLS_API_ROUTES = {
  tlsStatus: '/v1/system/tls-status',
  localCaCrt: '/v1/system/local-ca.crt',
  localCaMobileconfig: '/v1/system/local-ca.mobileconfig',
} as const;

export interface SystemTlsStatusResponse {
  readonly externalHttpsOrigin: string | null;
  readonly localCaHttpsOrigins: readonly string[];
  readonly lanHttpOrigins: readonly string[];
  readonly rootCaFingerprintSha256: string;
  readonly leafNotAfter: string;
  readonly sanIps: readonly string[];
  readonly sanDns: readonly string[];
}
