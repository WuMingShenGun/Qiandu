type CapabilityCatalogErrorReason =
  | 'network_error'
  | 'http_error'
  | 'invalid_manifest'
  | 'invalid_version'
  | 'corrupt_tarball'
  | 'empty_catalog'
  | 'invalid_cache'
  | 'timeout'
  | 'canceled';

export class CapabilityCatalogUpdateError extends Error {
  readonly reason: CapabilityCatalogErrorReason;
  readonly httpStatus?: number;

  constructor(
    reason: CapabilityCatalogErrorReason,
    message: string,
    options?: { readonly httpStatus?: number; readonly cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'CapabilityCatalogUpdateError';
    this.reason = reason;
    this.httpStatus = options?.httpStatus;
  }
}
